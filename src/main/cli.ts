import metadata from '../../package.json' with { type: 'json' };
import { cli } from '../cli.js';

process.exitCode = cli(process.argv.slice(2), metadata.version, {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
