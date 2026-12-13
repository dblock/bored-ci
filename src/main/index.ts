import * as core from '@actions/core';
import { message } from '../client.js';
import { parseRole } from '../inputs.js';

// The action at the root of the repository, which GitHub Marketplace lists: it is the coordinator when the list input
// is set and a worker when run or serve is, and runs the same code as the action of that name.
async function main(): Promise<void> {
  const role = parseRole(core.getInput('list'), core.getInput('run'), core.getInput('serve'));
  await (role === 'coordinator' ? import('./coordinator.js') : import('./worker.js'));
}

// Settles once the role is chosen and its code has started.
export const finished: Promise<void> = main().catch((error: unknown) => core.setFailed(message(error)));
