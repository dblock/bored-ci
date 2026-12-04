import { parseArgs } from 'node:util';
import { message } from './client.js';
import { UsageError, type Command, type Context } from './cli/command.js';
import { init } from './cli/init.js';
import { list } from './cli/list.js';
import { run } from './cli/run.js';

export type { Command, Context, Output } from './cli/command.js';

const COMMANDS: Record<string, Command> = { init, list, run };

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

// Runs the bored-ci command with its arguments, returning the exit code.
export async function cli(args: readonly string[], context: Context): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || (isHelp(name) && rest.length === 0)) {
    context.out(USAGE);
    return 0;
  }
  if ((name === '--version' || name === '-v') && rest.length === 0) {
    context.out(`${context.version}\n`);
    return 0;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    context.err(`Unknown arguments: ${args.join(' ')}.\n\n${USAGE}`);
    return 1;
  }
  if (rest.length === 1 && isHelp(rest[0])) {
    context.out(command.usage);
    return 0;
  }
  try {
    const { values } = parseArgs({ args: [...rest], options: command.options, strict: true, allowPositionals: false });
    return await command.run(values, context);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const usage = error instanceof UsageError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS'));
    context.err(`${message(error)}\n${usage ? `\n${command.usage}` : ''}`);
    return 1;
  }
}
