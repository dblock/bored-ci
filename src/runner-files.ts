// Reads test runners, a file each. The build and the tests read the ones in the runners directory and compile them into
// the code as the JSON in BORED_CI_RUNNERS, so that the actions read no files of their own when they run, and
// src/runners.ts reads the custom runner that a workflow names. The steps of a runner's setup become the YAML that a
// recipe holds, written as in the runner's file. This module imports nothing of the project, since the build loads it
// as it is.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isMap, parseDocument, stringify } from 'yaml';

// Reads one runner file, as the data that src/runners.ts makes a runner of.
export function readRunner(path: string): unknown {
  const document = parseDocument(readFileSync(path, 'utf8'));
  if (document.errors.length > 0) throw new Error(`${path}: ${document.errors[0]!.message}`);
  const runner: unknown = document.toJS();
  const setup = document.get('setup');
  if (isMap(setup) && runner !== null && typeof runner === 'object') {
    const steps = Object.fromEntries(setup.items.map(({ key, value }) => [String(key), stringify(value)]));
    Object.assign(runner, { setup: steps });
  }
  return runner;
}

// Reads the runner files in a directory, by the id that each file names.
export function loadRunners(directory = 'runners'): Record<string, unknown> {
  const runners: Record<string, unknown> = {};
  for (const file of readdirSync(directory).sort()) {
    if (file.endsWith('.yml')) runners[basename(file, '.yml')] = readRunner(join(directory, file));
  }
  return runners;
}

// What a build defines BORED_CI_RUNNERS as: a string literal, which a bundler puts in place where an object would
// become a module of its own that every other module loads.
export function defineRunners(directory?: string): Record<string, string> {
  return { BORED_CI_RUNNERS: JSON.stringify(JSON.stringify(loadRunners(directory))) };
}
