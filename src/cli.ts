/** Where the command line writes its output. */
export interface Output {
  out(text: string): void;
  err(text: string): void;
}

export const USAGE = `Usage: bored-ci [--version] [--help]

Distributes tests across GitHub Actions jobs. Add the coordinator and worker actions to a workflow:
https://github.com/dblock/bored-ci#usage
`;

/** Runs the command line with its arguments and returns the exit status. */
export function cli(args: readonly string[], version: string, output: Output): number {
  const [command, ...rest] = args;
  if (rest.length === 0) {
    if (command === '--version' || command === '-v') {
      output.out(`${version}\n`);
      return 0;
    }
    if (command === undefined || command === '--help' || command === '-h') {
      output.out(USAGE);
      return 0;
    }
  }
  output.err(`Unknown arguments: ${args.join(' ')}.\n\n${USAGE}`);
  return 1;
}
