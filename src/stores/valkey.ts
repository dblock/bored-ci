import { randomUUID } from 'node:crypto';
import { Valkey } from 'iovalkey';
import type { Endpoint } from '../util.js';
import { message, sleep } from '../util.js';
import { estimates, type BatchTime, type Timings } from '../timings.js';
import {
  batchLimit,
  type Batching,
  type Completion,
  type Progress,
  type Joined,
  type Queue,
  type QueueOptions,
  type QueueSettings,
  type Registry,
  type Summary,
  type TaskResult,
  type Worker,
  type WorkerInfo,
  type WorkerStatus,
} from '../queue.js';
import type { BatchRun } from '../reproduce.js';

// Connects to Valkey, retrying for a while when the connection drops, such as when the tunnel reconnects.
export function connect(endpoint: Endpoint): Valkey {
  const client = new Valkey({
    host: endpoint.host,
    port: endpoint.port,
    connectTimeout: 10_000,
    maxRetriesPerRequest: 20,
    retryStrategy: (times) => (times > 30 ? null : Math.min(times * 500, 2_000)),
  });
  // Errors are reported by the commands that fail; without a listener, each reconnection attempt is logged.
  client.on('error', () => {});
  return client;
}

// Waits until Valkey answers, so that a store that is still starting is not mistaken for a broken one.
export async function waitForPing(client: Valkey, timeoutMs: number, intervalMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    try {
      // A ping can wait for the client's own reconnection attempts, so it gets no more than the time left.
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('No answer.')), Math.max(deadline - Date.now(), 0));
      });
      if ((await Promise.race([client.ping(), timeout])) === 'PONG') return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`Valkey did not answer within ${Math.round(timeoutMs / 1000)}s: ${message(error)}`, {
          cause: error,
        });
      }
    } finally {
      clearTimeout(timer);
    }
    await sleep(intervalMs);
  }
}

// Connects to Valkey at an endpoint and waits until it answers.
async function connectAndWait(endpoint: Endpoint, timeoutMs: number): Promise<Valkey> {
  const client = connect(endpoint);
  try {
    await waitForPing(client, timeoutMs);
  } catch (error) {
    client.disconnect();
    throw error;
  }
  return client;
}

// Connects to the queue with the given name in Valkey at an endpoint, once it answers.
export async function connectValkey(endpoint: Endpoint, name: string, timeoutMs: number): Promise<Queue> {
  return new ValkeyQueue(await connectAndWait(endpoint, timeoutMs), name);
}

// Connects to the registry of the coordinator with an id in Valkey at an endpoint, once it answers.
export async function connectValkeyRegistry(endpoint: Endpoint, id: string, timeoutMs: number): Promise<Registry> {
  return new ValkeyRegistry(await connectAndWait(endpoint, timeoutMs), id);
}

// The server's time in milliseconds, for the scripts that time batches and standing by, so that the clocks of the
// workers do not matter.
const NOW = `
local function now()
  local time = redis.call('TIME')
  return tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
end
`;

// Adds a queue to those that joined, in one step with the checks that it may: a queue that joined before always may,
// and a new one may not once the coordinator finished or has as many queues as it expects. A new queue keeps the
// settings of the worker that asks, and every worker hears the settings that its queue kept.
const JOIN = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then
  return {'joined', redis.call('HGET', KEYS[4], ARGV[1]) or '{}'}
end
local reason
if redis.call('EXISTS', KEYS[2]) == 1 then
  reason = 'finished'
else
  local limit = redis.call('GET', KEYS[3])
  if limit and redis.call('SCARD', KEYS[1]) >= tonumber(limit) then
    reason = 'full'
  end
end
if reason then
  local queues = redis.call('SMEMBERS', KEYS[1])
  table.insert(queues, 1, reason)
  return queues
end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('HSET', KEYS[4], ARGV[1], ARGV[2])
return {'joined', ARGV[2]}
`;

// Stops more queues from joining, in one step with the check that no more have than the coordinator knows of.
const FINISH = `
if redis.call('SCARD', KEYS[1]) > tonumber(ARGV[1]) then
  return 0
end
redis.call('SET', KEYS[2], 1)
return 1
`;

// The registry in Valkey, under a key prefix that no queue has, since names hold no slash.
export class ValkeyRegistry implements Registry {
  constructor(
    private readonly client: Valkey,
    private readonly id: string,
  ) {}

  close(): void {
    this.client.disconnect();
  }

  // Under two slashes, where no queue's keys are, since the name of a queue starts with a letter or digit: a queue
  // named registry has keys of its own, and filling it deletes none of these.
  private key(part: string): string {
    return `${this.id}//registry:${part}`;
  }

  async limit(queues: number): Promise<void> {
    await this.client.set(this.key('limit'), queues);
  }

  async join(queue: string, settings: QueueSettings = {}): Promise<Joined> {
    const [reason, ...rest] = (await this.client.eval(
      JOIN,
      4,
      this.key('joined'),
      this.key('finished'),
      this.key('limit'),
      this.key('settings'),
      queue,
      JSON.stringify(settings),
    )) as string[];
    return reason === 'joined'
      ? { joined: true, settings: JSON.parse(rest[0]!) as QueueSettings }
      : { joined: false, reason: reason as 'full' | 'finished', queues: rest.sort() };
  }

  async settings(queue: string): Promise<QueueSettings> {
    return JSON.parse((await this.client.hget(this.key('settings'), queue)) ?? '{}') as QueueSettings;
  }

  async joined(): Promise<string[]> {
    return (await this.client.smembers(this.key('joined'))).sort();
  }

  async ready(queue: string): Promise<void> {
    await this.client.sadd(this.key('ready'), queue);
  }

  async isReady(queue: string): Promise<boolean> {
    return (await this.client.sismember(this.key('ready'), queue)) === 1;
  }

  async finish(queues: number): Promise<boolean> {
    return (await this.client.eval(FINISH, 2, this.key('joined'), this.key('finished'), queues)) === 1;
  }
}

// Takes the next batch for a worker, moving it into the worker's in-flight list in one step, so that a batch is never
// lost between taking it and recording it, and nothing once the queue stopped after bail failures. Retried tasks come
// first, one at a time. An auto batch takes a share of the queue that leaves each worker still running, or expected and
// not yet finished, about two more batches, so that batches shrink to one task as the queue empties, and no worker is
// left with a large batch while the others have nothing to do. A worker counts as many times as it runs processes, and
// one that is expected as many times as the worker that takes the batch. When the tasks have estimates, it also stops once its
// tasks reach the same share of the estimated time left, so that the slowest tasks do not share a batch. A time batch
// takes that share of the estimated time left, but never less than the overhead of a batch, taking tasks from the front
// of the queue while they fit in it, at least one and at most the largest batch; without estimates it is an auto batch.
// It records when the worker's process took the batch, in the server's time, so that reporting it can time it.
// Each request carries a new token, and the script stores the batch with it. If the connection drops before the reply
// arrives, the client sends the same request again. The script then returns the stored batch instead of taking a
// second one. Without this, the first batch would stay in flight and never run.
const TAKE = `${NOW}
local function took(tasks)
  redis.call('HSET', KEYS[8], ARGV[4], string.format('%d', now()))
  redis.call('HSET', KEYS[11], ARGV[4], cjson.encode({token = ARGV[5], tasks = tasks}))
end
local last = redis.call('HGET', KEYS[11], ARGV[4])
if last then
  last = cjson.decode(last)
  if last.token == ARGV[5] then
    return last.tasks
  end
end
if redis.call('EXISTS', KEYS[10]) == 1 then
  return {}
end
local task = redis.call('LPOP', KEYS[1])
if task then
  redis.call('RPUSH', KEYS[3], task)
  took({task})
  return {task}
end
local size = tonumber(ARGV[2])
if ARGV[1] ~= 'fixed' then
  local done = redis.call('SCARD', KEYS[5])
  for _, id in ipairs(redis.call('SMEMBERS', KEYS[12])) do
    if redis.call('SISMEMBER', KEYS[5], id) == 1 then
      done = done - 1
    end
  end
  local expected = tonumber(redis.call('HGET', KEYS[9], 'workers') or redis.call('HGET', KEYS[9], 'jobs') or '0')
  local running = 0
  for _, processes in ipairs(redis.call('HVALS', KEYS[4])) do
    running = running + tonumber(processes)
  end
  local own = tonumber(redis.call('HGET', KEYS[4], ARGV[3]) or '1')
  local active = math.max(running, (expected - done) * own, 1)
  local share = math.max(math.min(size, math.ceil(redis.call('LLEN', KEYS[2]) / (2 * active))), 1)
  local overhead = redis.call('HGET', KEYS[9], 'overhead')
  if overhead then
    local timed = ARGV[1] == 'time'
    local budget = tonumber(redis.call('GET', KEYS[7]) or '0') / (2 * active)
    local ceiling = tonumber(ARGV[6])
    if ceiling then
      budget = math.min(budget, ceiling)
    end
    if timed then
      budget = math.max(tonumber(overhead), budget)
    else
      size = share
    end
    local count, sum = 0, 0
    for _, t in ipairs(redis.call('LRANGE', KEYS[2], 0, size - 1)) do
      local estimate = tonumber(redis.call('HGET', KEYS[6], t) or '0')
      if timed and count > 0 and sum + estimate > budget then
        break
      end
      if not timed and sum > 0 and sum >= budget then
        break
      end
      count = count + 1
      sum = sum + estimate
    end
    size = math.max(count, 1)
  else
    size = share
  end
end
local tasks = redis.call('LPOP', KEYS[2], size)
if not tasks then
  return {}
end
for _, t in ipairs(tasks) do
  redis.call('RPUSH', KEYS[3], t)
  local estimate = redis.call('HGET', KEYS[6], t)
  if estimate then
    redis.call('DECRBY', KEYS[7], estimate)
  end
end
took(tasks)
return tasks
`;

// Records the result of a batch, given its failed tasks and then all of its tasks. A task counts only if it is still
// in the worker's in-flight list: a lost worker's tasks have already been put back on the queue, so a late result from
// it is ignored. A failed task goes on the retry list while it has retries left, and is complete when it passes or runs
// out of retries. The tasks that count, and the milliseconds since the worker's process took them, or that the worker
// says the batch ran when it took it before it started it, go on the list of timed batches, with the seconds that the runner measured for each of them, when it did. Once bail tasks have finally failed, the queue stops: it empties the queue and the retry list and records how
// many tasks failed, so that workers take no more.
const COMPLETE = `${NOW}
local retries = tonumber(ARGV[1])
local count = tonumber(ARGV[3])
local failed = {}
for i = 7, 6 + count do
  failed[ARGV[i]] = true
end
local counted = {}
for i = 7 + count, #ARGV do
  local t = ARGV[i]
  if redis.call('LREM', KEYS[1], 1, t) == 1 then
    table.insert(counted, t)
    redis.call('RPUSH', KEYS[6], t)
    if not failed[t] then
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
        local failures = redis.call('INCR', KEYS[10])
        local bail = tonumber(redis.call('HGET', KEYS[9], 'bail') or '0')
        if bail > 0 and failures >= bail and redis.call('EXISTS', KEYS[12]) == 0 then
          redis.call('SET', KEYS[12], failures)
          redis.call('DEL', KEYS[11], KEYS[4])
        end
      end
    end
  end
end
local started = redis.call('HGET', KEYS[7], ARGV[4])
if started and #counted > 0 then
  local ms = ARGV[6] ~= '' and tonumber(ARGV[6]) or now() - tonumber(started)
  local batch = {ms = ms, tasks = counted, worker = ARGV[2]}
  if ARGV[5] ~= '' then
    local measured = cjson.decode(ARGV[5])
    local seconds, any = {}, false
    for _, t in ipairs(counted) do
      if measured[t] then
        seconds[t] = measured[t]
        any = true
      end
    end
    if any then
      batch.seconds = seconds
    end
  end
  redis.call('RPUSH', KEYS[8], cjson.encode(batch))
end
redis.call('HDEL', KEYS[7], ARGV[4])
return 1
`;

// Lets as many workers as the standby option says, one without it, stand by for tasks that come back from lost workers,
// which each does until it stops asking, and keeps every worker whose own tasks are being retried, since it runs them
// again or its job fails with them.
const STANDBY = `${NOW}
for _, t in ipairs(redis.call('LRANGE', KEYS[2], 0, -1)) do
  if redis.call('HGET', KEYS[3], t) == 'retrying' then return 1 end
end
local time = now()
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', time)
local limit = tonumber(redis.call('HGET', KEYS[4], 'standby') or '1')
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) and redis.call('ZCARD', KEYS[1]) >= limit then return 0 end
redis.call('ZADD', KEYS[1], time + tonumber(ARGV[2]) * 1000, ARGV[1])
return 1
`;

// Puts a lost worker's in-flight tasks back at the front of the queue, in order, adding their estimates back to the
// time left, and marks the worker lost and done. Its batches are never timed, since a late report finds no tasks to
// count. The script also forgets the batches that the worker's processes took, so a repeated request takes a new batch.
const REQUEUE = `
local count = 0
while true do
  local t = redis.call('RPOP', KEYS[1])
  if not t then
    break
  end
  redis.call('LPUSH', KEYS[2], t)
  local estimate = redis.call('HGET', KEYS[6], t)
  if estimate then
    redis.call('INCRBY', KEYS[7], estimate)
  end
  count = count + 1
end
for process = 1, tonumber(redis.call('HGET', KEYS[9], ARGV[1]) or '1') do
  local batch = process == 1 and ARGV[1] or ARGV[1] .. ':' .. process
  redis.call('HDEL', KEYS[8], batch, batch .. '~1')
  redis.call('HDEL', KEYS[10], batch, batch .. '~1')
end
redis.call('HDEL', KEYS[9], ARGV[1])
redis.call('HSET', KEYS[3], 'status', 'lost')
redis.call('SADD', KEYS[4], ARGV[1])
redis.call('RPUSH', KEYS[5], ARGV[1])
return count
`;

// Puts back the batch that a process of a worker took in a slot but did not run, such as one that it took early before
// the worker finished or the queue stopped: each task that is still in the worker's in-flight list goes back on the
// retry list when it is being retried, and otherwise at the front of the queue, in order, with its estimate added back
// to the time left, unless the queue stopped after bail failures, which emptied the queue. It forgets the batch, so a
// repeated request takes a new one.
const RELEASE = `
local last = redis.call('HGET', KEYS[6], ARGV[1])
redis.call('HDEL', KEYS[5], ARGV[1])
redis.call('HDEL', KEYS[6], ARGV[1])
if not last then
  return 0
end
local tasks = cjson.decode(last).tasks
local stopped = redis.call('EXISTS', KEYS[7]) == 1
local count = 0
for i = #tasks, 1, -1 do
  local t = tasks[i]
  if redis.call('LREM', KEYS[1], 1, t) == 1 and not stopped then
    if redis.call('HGET', KEYS[9], t) == 'retrying' then
      redis.call('LPUSH', KEYS[8], t)
    else
      redis.call('LPUSH', KEYS[2], t)
      local estimate = redis.call('HGET', KEYS[3], t)
      if estimate then
        redis.call('INCRBY', KEYS[4], estimate)
      end
    end
    count = count + 1
  end
end
return count
`;

// The field in the started and taken hashes for a process of a worker: the worker's id for its first process, and the
// id and the process number for the others, with ~1 for the second slot of a process, which holds the batch that it
// takes while it runs another.
function batchOf(id: string, process: number, slot = 0): string {
  const batch = process === 1 ? id : `${id}:${process}`;
  return slot === 0 ? batch : `${batch}~1`;
}

// The queue in Valkey, all under one key prefix, kept atomic with Lua scripts.
export class ValkeyQueue implements Queue {
  // Waiting for a signal blocks a connection, so it gets one of its own.
  private blocking?: Valkey;

  constructor(
    private readonly client: Valkey,
    private readonly prefix = 'bored-ci',
  ) {}

  close(): void {
    this.blocking?.disconnect();
    this.client.disconnect();
  }

  private key(...parts: (string | number)[]): string {
    return [this.prefix, ...parts].join(':');
  }

  // Replaces any previous queue with the given tasks, with their estimates in milliseconds when there are timings.
  async fill(tasks: string[], options: QueueOptions, timings?: Timings): Promise<void> {
    const existing = await this.client.keys(`${this.prefix}:*`);
    const multi = this.client.multi();
    if (existing.length > 0) multi.del(...existing);
    if (tasks.length > 0) multi.rpush(this.key('queue'), ...tasks);
    multi.set(this.key('total'), tasks.length);
    multi.set(this.key('completed'), 0);
    const { batching, retries, workers, bail, standby } = options;
    multi.hset(this.key('options'), 'batching', batching.kind, 'batch', batchLimit(batching), 'retries', retries);
    if (batching.kind !== 'fixed' && batching.seconds !== undefined) {
      multi.hset(this.key('options'), 'seconds', batching.seconds);
    }
    if (workers !== undefined) multi.hset(this.key('options'), 'workers', workers);
    if (bail !== undefined && bail > 0) multi.hset(this.key('options'), 'bail', bail);
    if (standby !== undefined) multi.hset(this.key('options'), 'standby', standby);
    const estimated = timings && estimates(tasks, timings);
    if (timings && estimated) {
      const ms = Object.fromEntries(
        Object.entries(estimated).map(([task, seconds]) => [task, Math.round(seconds * 1000)]),
      );
      multi.hset(this.key('estimates'), ms);
      multi.set(
        this.key('estimated'),
        Object.values(ms).reduce((total, value) => total + value, 0),
      );
      multi.hset(this.key('options'), 'overhead', Math.round(timings.overhead * 1000));
    }
    await multi.exec();
  }

  async options(): Promise<QueueOptions> {
    const [kind, size, retries, workers, bail, seconds] = await this.client.hmget(
      this.key('options'),
      'batching',
      'batch',
      'retries',
      'workers',
      'bail',
      'seconds',
    );
    if (kind === null || size === null || retries === null) throw new Error('The queue has not been filled.');
    const batching: Batching =
      kind === 'fixed'
        ? { kind: 'fixed', size: Number(size) }
        : {
            kind: kind as 'auto' | 'time',
            max: Number(size),
            ...(seconds === null ? {} : { seconds: Number(seconds) }),
          };
    return {
      batching,
      retries: Number(retries),
      ...(workers === null ? {} : { workers: Number(workers) }),
      ...(bail === null ? {} : { bail: Number(bail) }),
    };
  }

  // Registers a worker and starts its heartbeat, returning its id.
  async register(info: WorkerInfo, heartbeatSeconds: number): Promise<string> {
    const id = String(await this.client.incr(this.key('sequence')));
    const processes = info.processes ?? 1;
    const multi = this.client.multi();
    if (info.jobs !== undefined) multi.hset(this.key('options'), 'jobs', info.jobs);
    if (processes > 1) multi.hset(this.key('worker', id), 'processes', processes);
    if (info.os !== undefined) multi.hset(this.key('worker', id), 'os', info.os);
    if (info.optional) multi.hset(this.key('worker', id), 'optional', 1).sadd(this.key('optional'), id);
    const { run, reproduce } = info.reproduction ?? {};
    if (run !== undefined) multi.hset(this.key('worker', id), 'run', run);
    if (reproduce !== undefined) multi.hset(this.key('worker', id), 'reproduce', reproduce);
    await multi
      .hset(this.key('worker', id), 'job', info.job, 'runner', info.runner, 'status', 'running', 'started', Date.now())
      .sadd(this.key('workers'), id)
      .hset(this.key('processes'), id, processes)
      .set(this.key('heartbeat', id), 1, 'EX', heartbeatSeconds)
      .exec();
    return id;
  }

  async heartbeat(id: string, heartbeatSeconds: number): Promise<void> {
    await this.client.set(this.key('heartbeat', id), 1, 'EX', heartbeatSeconds);
  }

  async take(id: string, batching: Batching, process = 1, slot = 0): Promise<string[]> {
    return (await this.client.eval(
      TAKE,
      12,
      this.key('retry'),
      this.key('queue'),
      this.key('inflight', id),
      this.key('processes'),
      this.key('done'),
      this.key('estimates'),
      this.key('estimated'),
      this.key('started'),
      this.key('options'),
      this.key('stopped'),
      this.key('taken'),
      this.key('optional'),
      batching.kind,
      batchLimit(batching),
      id,
      batchOf(id, process, slot),
      // A new token for each request. The client repeats the request with the same token after a lost reply.
      randomUUID(),
      // Estimates are in milliseconds.
      batching.kind !== 'fixed' && batching.seconds !== undefined ? batching.seconds * 1000 : '',
    )) as string[];
  }

  async complete(id: string, tasks: string[], failed: string[], retries: number, ran: Completion = {}): Promise<void> {
    if (tasks.length === 0) return;
    const { process = 1, seconds, seed, slot = 0, elapsedMs } = ran;
    // The batch, as the process ran it, whether or not its tasks are still the worker's.
    const batch: BatchRun = { process, tasks, failed, ...(seed !== undefined && { seed }) };
    await this.client.rpush(this.key('worker', id, 'batches'), JSON.stringify(batch));
    await this.client.eval(
      COMPLETE,
      12,
      this.key('inflight', id),
      this.key('results'),
      this.key('attempts'),
      this.key('retry'),
      this.key('completed'),
      this.key('worker', id, 'tasks'),
      this.key('started'),
      this.key('batches'),
      this.key('options'),
      this.key('failures'),
      this.key('queue'),
      this.key('stopped'),
      retries,
      id,
      failed.length,
      batchOf(id, process, slot),
      seconds ? JSON.stringify(seconds) : '',
      elapsedMs === undefined ? '' : Math.round(elapsedMs),
      ...failed,
      ...tasks,
    );
  }

  async release(id: string, process: number, slot: number): Promise<void> {
    await this.client.eval(
      RELEASE,
      9,
      this.key('inflight', id),
      this.key('queue'),
      this.key('estimates'),
      this.key('estimated'),
      this.key('started'),
      this.key('taken'),
      this.key('stopped'),
      this.key('retry'),
      this.key('results'),
      batchOf(id, process, slot),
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
      .hdel(this.key('processes'), id)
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
    // Reading the sets in one transaction keeps done from exceeding registered, so that a coordinator that waits for done to
    // reach registered never stops before a worker finishes. Optional workers are left out of both.
    const replies = await this.client
      .multi()
      .get(this.key('total'))
      .get(this.key('completed'))
      .scard(this.key('done'))
      .scard(this.key('workers'))
      .scard(this.key('optional'))
      .sinter(this.key('done'), this.key('optional'))
      .get(this.key('stopped'))
      .exec();
    // A transaction that Valkey ran has a reply for each command, which holds a value or an error.
    const [total, completed, done, registered, optional, optionalDone, stopped] = replies!.map(
      ([, value]) => value,
    ) as [string | null, string | null, number, number, number, string[], string | null];
    return {
      total: Number(total ?? 0),
      completed: Number(completed ?? 0),
      done: done - optionalDone.length,
      registered: registered - optional,
      ...(optional > 0 && { optional }),
      ...(stopped === null ? {} : { stopped: Number(stopped) }),
    };
  }

  // Whether every task has a final result, or the queue stopped after bail failures.
  async drained(): Promise<boolean> {
    const { total, completed, stopped } = await this.progress();
    return completed >= total || stopped !== undefined;
  }

  async standby(id: string, seconds: number): Promise<boolean> {
    const waits = await this.client.eval(
      STANDBY,
      4,
      this.key('standby'),
      this.key('worker', id, 'tasks'),
      this.key('results'),
      this.key('options'),
      id,
      seconds,
    );
    return waits === 1;
  }

  async waitForSignal(seconds: number): Promise<string | undefined> {
    this.blocking ??= this.client.duplicate();
    const reply = await this.blocking.blpop(this.key('signals'), seconds);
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
        10,
        this.key('inflight', id),
        this.key('queue'),
        this.key('worker', id),
        this.key('done'),
        this.key('signals'),
        this.key('estimates'),
        this.key('estimated'),
        this.key('started'),
        this.key('processes'),
        this.key('taken'),
        id,
      );
      lost.push(id);
    }
    return lost;
  }

  async batches(): Promise<BatchTime[]> {
    return (await this.client.lrange(this.key('batches'), 0, -1)).map((entry) => {
      const { ms, tasks, worker, seconds } = JSON.parse(entry) as {
        ms: number;
        tasks: string[];
        worker: string;
        seconds?: Record<string, number>;
      };
      return { tasks, seconds: ms / 1000, worker, ...(seconds && { measured: seconds }) };
    });
  }

  async summary(): Promise<Summary> {
    const ids = (await this.client.smembers(this.key('workers'))).sort((a, b) => Number(a) - Number(b));
    const workers = await Promise.all(
      ids.map(async (id): Promise<Worker> => {
        const [hash, tasks, batches] = await Promise.all([
          this.client.hgetall(this.key('worker', id)),
          this.client.lrange(this.key('worker', id, 'tasks'), 0, -1),
          this.client.lrange(this.key('worker', id, 'batches'), 0, -1),
        ]);
        const reproduction = {
          ...(hash.run === undefined ? {} : { run: hash.run }),
          ...(hash.reproduce === undefined ? {} : { reproduce: hash.reproduce }),
        };
        return {
          id,
          job: hash.job ?? '',
          runner: hash.runner ?? '',
          ...(hash.processes === undefined ? {} : { processes: Number(hash.processes) }),
          ...(hash.os === undefined ? {} : { os: hash.os }),
          ...(hash.optional === undefined ? {} : { optional: true }),
          ...(Object.keys(reproduction).length > 0 && { reproduction }),
          status: (hash.status ?? 'running') as WorkerStatus,
          started: Number(hash.started ?? 0),
          finished: hash.finished === undefined ? undefined : Number(hash.finished),
          tasks: [...new Set(tasks)],
          batches: batches.map((batch) => JSON.parse(batch) as BatchRun),
        };
      }),
    );
    const results = (await this.client.hgetall(this.key('results'))) as Record<string, TaskResult>;
    return { workers, results };
  }
}
