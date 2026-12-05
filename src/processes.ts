import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

// The environment of one of a worker's processes, counted from 1: which one it is, in BORED_CI_PROCESS, and how many
// there are, in BORED_CI_PROCESSES, so that tests which would otherwise share a port, a directory or a database can
// tell themselves apart. With several processes it also gets TEST_ENV_NUMBER as parallel_tests sets it, empty for the
// first process and then 2, 3 and so on, unless the job set that itself.
export function processEnv(env: NodeJS.ProcessEnv, process: number, processes: number): NodeJS.ProcessEnv {
  return {
    ...env,
    BORED_CI_PROCESS: String(process),
    BORED_CI_PROCESSES: String(processes),
    ...(processes > 1 &&
      env.TEST_ENV_NUMBER === undefined && { TEST_ENV_NUMBER: process === 1 ? '' : String(process) }),
  };
}

// A line of what one of several processes prints, with the process in front, such as [2]. A workflow command, which
// the runner reads only at the start of a line, such as ::error::, stays as it is.
export function tagged(process: number, line: string): string {
  return line.startsWith('::') ? line : `[${process}] ${line}`;
}

// Gives each line that the streams print to a function, and resolves once they have all ended.
export function eachLine(streams: (Readable | null | undefined)[], output: (line: string) => void): Promise<void> {
  return Promise.all(
    streams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          if (!stream) return resolve();
          createInterface({ input: stream, crlfDelay: Infinity }).on('line', output).on('close', resolve);
        }),
    ),
  ).then(() => undefined);
}
