import metadata from '../../package.json' with { type: 'json' };
import { cli } from '../cli.js';

process.exitCode = await cli(process.argv.slice(2), {
  version: metadata.version,
  cwd: process.cwd(),
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
