import { parseArgs } from 'node:util';
import { message } from './client.js';
import { UsageError, type Command, type Context } from './cli/command.js';
import { localWorkerCommand } from './cli/work.js';
import { init } from './cli/init.js';
import { list } from './cli/list.js';
import { run } from './cli/run.js';
import { status } from './cli/status.js';

export type { Command, Context, Output } from './cli/command.js';

const COMMANDS: Record<string, Command> = { init, list, run, status, work: localWorkerCommand };

export const USAGE = `Usage: bored-ci <command> [options]

Distributes tests across GitHub Actions jobs.

Commands:
${Object.entries(COMMANDS)
  .map(([name, command]) => `  ${name.padEnd(8)} ${command.summary}`)
  .join('\n')}

Options:
  -h, --help     Print this help, or a command's help after the command.
  -v, --version  Print the version.

See https://github.com/dblock/bored-ci/blob/main/docs/cli.md.
`;

function isHelp(arg: string | undefined): boolean {
  return arg === '--help' || arg === '-h';
}

// The first line of what a command prints for people, which names the version.
function header(context: Context): string {
  return `bored-ci ${context.version}`;
}

// Runs the bored-ci command with its arguments, returning the exit code.
// Runs the command named by the first argument, from the given commands, such as stand-ins in tests.
export async function cli(args: readonly string[], context: Context, commands = COMMANDS): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || (isHelp(name) && rest.length === 0)) {
    context.out(`${header(context)}\n${USAGE}`);
    return 0;
  }
  if ((name === '--version' || name === '-v') && rest.length === 0) {
    context.out(`${context.version}\n`);
    return 0;
  }
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    context.err(`Unknown arguments: ${args.join(' ')}.\n\n${USAGE}`);
    return 1;
  }
  if (rest.length === 1 && isHelp(rest[0])) {
    context.out(`${header(context)}\n${command.usage}`);
    return 0;
  }
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      options: command.options,
      strict: true,
      allowPositionals: (command.arguments ?? 0) > 0,
    });
    if (positionals.length > (command.arguments ?? 0)) {
      throw new UsageError(`Unexpected argument: ${positionals.at(-1)}.`);
    }
    // On stderr, and not when the command prints data for another program, such as the tasks of list.
    if (!command.pipes?.(values)) context.err(`${header(context)}\n`);
    return await command.run(values, context, positionals);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const usage = error instanceof UsageError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS'));
    context.err(`${message(error)}\n${usage ? `\n${command.usage}` : ''}`);
    return 1;
  }
}
