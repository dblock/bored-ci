// Reads the test runners in the runners directory for the build and the tests, which compile them into the code as
// the JSON in BORED_CI_RUNNERS, so that the actions read no files when they run. The steps of a runner's setup become
// the YAML that a recipe holds, written as in the runner's file.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isMap, parseDocument, stringify } from 'yaml';

export function loadRunners(directory = 'runners'): Record<string, unknown> {
  const runners: Record<string, unknown> = {};
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith('.yml')) continue;
    const document = parseDocument(readFileSync(join(directory, file), 'utf8'));
    if (document.errors.length > 0) throw new Error(`${join(directory, file)}: ${document.errors[0]!.message}`);
    const runner: unknown = document.toJS();
    const setup = document.get('setup');
    if (isMap(setup) && runner !== null && typeof runner === 'object') {
      const steps = Object.fromEntries(setup.items.map(({ key, value }) => [String(key), stringify(value)]));
      Object.assign(runner, { setup: steps });
    }
    runners[basename(file, '.yml')] = runner;
  }
  return runners;
}

// What a build defines BORED_CI_RUNNERS as: a string literal, which a bundler puts in place where an object would
// become a module of its own that every other module loads.
export function defineRunners(directory?: string): Record<string, string> {
  return { BORED_CI_RUNNERS: JSON.stringify(JSON.stringify(loadRunners(directory))) };
}
