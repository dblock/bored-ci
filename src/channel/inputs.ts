import type { Auth } from './endpoint.js';

// How workers prove that they belong to the run before they reach the queue: one of the ways that the endpoint names,
// or auto, which takes the strongest that the run has.
export type AuthInput = Auth | 'auto';

const AUTH_INPUTS: AuthInput[] = ['auto', 'oidc', 'key', 'none'];

// Parses how workers prove that they belong to the run before they reach the queue.
export function parseAuth(value: string): AuthInput {
  const trimmed = value.trim();
  if (!(AUTH_INPUTS as string[]).includes(trimmed)) {
    throw new Error(`Input auth must be auto, oidc, key or none, not "${value}".`);
  }
  return trimmed as AuthInput;
}

// Parses whether the queue's traffic is encrypted. An empty input is true, which is the default.
export function parseEncrypt(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new Error(`Input encrypt must be true or false, not "${value}".`);
}
