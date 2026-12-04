import type { Valkey } from 'iovalkey';

// Takes the next batch for a worker, moving it into the worker's in-flight list in one step, so that a batch is never
// lost between taking it and recording it. Retried tasks come first, one at a time.
const TAKE = `
local task = redis.call('LPOP', KEYS[1])
if task then
  redis.call('RPUSH', KEYS[3], task)
  return {task}
end
local tasks = redis.call('LPOP', KEYS[2], tonumber(ARGV[1]))
if not tasks then
  return {}
end
for _, t in ipairs(tasks) do
  redis.call('RPUSH', KEYS[3], t)
end
return tasks
`;

// Records the result of a batch. A task counts only if it is still in the worker's in-flight list: a lost worker's
// tasks have already been put back on the queue, so a late result from it is ignored. A failed task goes on the retry
// list while it has retries left, and is complete when it passes or runs out of retries.
const COMPLETE = `
local passed = ARGV[1] == '1'
local retries = tonumber(ARGV[2])
for i = 3, #ARGV do
  local t = ARGV[i]
  if redis.call('LREM', KEYS[1], 1, t) == 1 then
    redis.call('RPUSH', KEYS[6], t)
    if passed then
      local attempts = tonumber(redis.call('HGET', KEYS[3], t) or '0')
      redis.call('HSET', KEYS[2], t, attempts > 0 and 'flaky' or 'passed')
      redis.call('INCR', KEYS[5])
    else
      local attempts = redis.call('HINCRBY', KEYS[3], t, 1)
      if attempts <= retries then
        redis.call('RPUSH', KEYS[4], t)
        redis.call('HSET', KEYS[2], t, 'retrying')
      else
        redis.call('HSET', KEYS[2], t, 'failed')
        redis.call('INCR', KEYS[5])
      end
    end
  end
end
return 1
`;

// Puts a lost worker's in-flight tasks back at the front of the queue, in order, and marks the worker lost and done.
const REQUEUE = `
local count = 0
while true do
  local t = redis.call('RPOP', KEYS[1])
  if not t then
    break
  end
  redis.call('LPUSH', KEYS[2], t)
  count = count + 1
end
redis.call('HSET', KEYS[3], 'status', 'lost')
redis.call('SADD', KEYS[4], ARGV[1])
redis.call('RPUSH', KEYS[5], ARGV[1])
return count
`;

export type TaskResult = 'passed' | 'failed' | 'flaky' | 'retrying';
export type WorkerStatus = 'running' | 'passed' | 'failed' | 'lost';

export interface QueueOptions {
  batchSize: number;
  retries: number;
}

export interface WorkerInfo {
  job: string;
  runner: string;
}

export interface Worker extends WorkerInfo {
  id: string;
  status: WorkerStatus;
  started: number;
  finished?: number;
  tasks: string[];
}

export interface Progress {
  total: number;
  completed: number;
  done: number;
}

export interface Summary {
  workers: Worker[];
  results: Record<string, TaskResult>;
}

// The task queue and worker registry that the coordinator hosts and the workers share, all under one key prefix.
export class Queue {
  constructor(
    private readonly client: Valkey,
    private readonly prefix = 'bored-ci',
  ) {}

  private key(...parts: (string | number)[]): string {
    return [this.prefix, ...parts].join(':');
  }

  // Replaces any previous queue with the given tasks.
  async fill(tasks: string[], options: QueueOptions): Promise<void> {
    const existing = await this.client.keys(`${this.prefix}:*`);
    const multi = this.client.multi();
    if (existing.length > 0) multi.del(...existing);
    if (tasks.length > 0) multi.rpush(this.key('queue'), ...tasks);
    multi.set(this.key('total'), tasks.length);
    multi.set(this.key('completed'), 0);
    multi.hset(this.key('options'), 'batch-size', options.batchSize, 'retries', options.retries);
    await multi.exec();
  }

  async options(): Promise<QueueOptions> {
    const [batchSize, retries] = await this.client.hmget(this.key('options'), 'batch-size', 'retries');
    if (batchSize === null || retries === null) throw new Error('The queue has not been filled.');
    return { batchSize: Number(batchSize), retries: Number(retries) };
  }

  // Registers a worker and starts its heartbeat, returning its id.
  async register(info: WorkerInfo, heartbeatSeconds: number): Promise<string> {
    const id = String(await this.client.incr(this.key('sequence')));
    await this.client
      .multi()
      .hset(this.key('worker', id), 'job', info.job, 'runner', info.runner, 'status', 'running', 'started', Date.now())
      .sadd(this.key('workers'), id)
      .set(this.key('heartbeat', id), 1, 'EX', heartbeatSeconds)
      .exec();
    return id;
  }

  async heartbeat(id: string, heartbeatSeconds: number): Promise<void> {
    await this.client.set(this.key('heartbeat', id), 1, 'EX', heartbeatSeconds);
  }

  async take(id: string, batchSize: number): Promise<string[]> {
    return (await this.client.eval(
      TAKE,
      3,
      this.key('retry'),
      this.key('queue'),
      this.key('inflight', id),
      batchSize,
    )) as string[];
  }

  async complete(id: string, tasks: string[], passed: boolean, retries: number): Promise<void> {
    if (tasks.length === 0) return;
    await this.client.eval(
      COMPLETE,
      6,
      this.key('inflight', id),
      this.key('results'),
      this.key('attempts'),
      this.key('retry'),
      this.key('completed'),
      this.key('worker', id, 'tasks'),
      passed ? 1 : 0,
      retries,
      ...tasks,
    );
  }

  // Marks a worker finished, with a status from the final results of the tasks it ran, and signals the coordinator.
  // Returns the tasks it ran that finally failed.
  async finish(id: string): Promise<string[]> {
    const failed = await this.failedTasks(id);
    await this.client
      .multi()
      .hset(this.key('worker', id), 'status', failed.length > 0 ? 'failed' : 'passed', 'finished', Date.now())
      .sadd(this.key('done'), id)
      .rpush(this.key('signals'), id)
      .exec();
    return failed;
  }

  async failedTasks(id: string): Promise<string[]> {
    const tasks = [...new Set(await this.client.lrange(this.key('worker', id, 'tasks'), 0, -1))];
    if (tasks.length === 0) return [];
    const results = await this.client.hmget(this.key('results'), ...tasks);
    return tasks.filter((_, i) => results[i] === 'failed');
  }

  async progress(): Promise<Progress> {
    const [total, completed, done] = await Promise.all([
      this.client.get(this.key('total')),
      this.client.get(this.key('completed')),
      this.client.scard(this.key('done')),
    ]);
    return { total: Number(total ?? 0), completed: Number(completed ?? 0), done };
  }

  // Whether every task has a final result.
  async drained(): Promise<boolean> {
    const { total, completed } = await this.progress();
    return completed >= total;
  }

  // Waits up to the given number of seconds for a worker to finish, on a connection of its own, because waiting blocks
  // the connection. Returns the id of the worker that finished, if any.
  async waitForSignal(blocking: Valkey, seconds: number): Promise<string | undefined> {
    const reply = await blocking.blpop(this.key('signals'), seconds);
    return reply?.[1];
  }

  // Puts the tasks of workers whose heartbeat has expired back on the queue, returning the ids of those workers.
  async requeueLost(): Promise<string[]> {
    const [workers, done] = await Promise.all([
      this.client.smembers(this.key('workers')),
      this.client.smembers(this.key('done')),
    ]);
    const lost: string[] = [];
    for (const id of workers.filter((worker) => !done.includes(worker))) {
      if ((await this.client.exists(this.key('heartbeat', id))) === 1) continue;
      await this.client.eval(
        REQUEUE,
        5,
        this.key('inflight', id),
        this.key('queue'),
        this.key('worker', id),
        this.key('done'),
        this.key('signals'),
        id,
      );
      lost.push(id);
    }
    return lost;
  }

  async summary(): Promise<Summary> {
    const ids = (await this.client.smembers(this.key('workers'))).sort((a, b) => Number(a) - Number(b));
    const workers = await Promise.all(
      ids.map(async (id): Promise<Worker> => {
        const [hash, tasks] = await Promise.all([
          this.client.hgetall(this.key('worker', id)),
          this.client.lrange(this.key('worker', id, 'tasks'), 0, -1),
        ]);
        return {
          id,
          job: hash.job ?? '',
          runner: hash.runner ?? '',
          status: (hash.status ?? 'running') as WorkerStatus,
          started: Number(hash.started ?? 0),
          finished: hash.finished === undefined ? undefined : Number(hash.finished),
          tasks: [...new Set(tasks)],
        };
      }),
    );
    const results = (await this.client.hgetall(this.key('results'))) as Record<string, TaskResult>;
    return { workers, results };
  }
}
