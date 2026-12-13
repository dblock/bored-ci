import * as core from '@actions/core';
import { readFileSync } from 'node:fs';
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { message } from './client.js';
import type { Auth } from './endpoint.js';
import type { Verify } from './gate.js';
import type { AuthInput } from './inputs.js';

// Jobs prove that they belong to a run with OIDC tokens that GitHub signs for them. Each answer to the gate's challenge
// is a token issued for that challenge alone, so a token seen on its way through the tunnel cannot be used again.

// The audience of a token that answers a challenge.
export function audience(challenge: string): string {
  return `bored-ci:${challenge}`;
}

// Whether this job can request OIDC tokens, which takes the id-token: write permission.
export function canRequestToken(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
}

// Whether the run is for a pull request from a fork, whose head is in another repository, as the event that started
// the run says. An event that cannot be read is from no fork.
export function fromFork(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8')) as {
      pull_request?: { head?: { repo?: { full_name?: string } | null } };
    };
    if (event.pull_request === undefined) return false;
    return event.pull_request.head?.repo?.full_name !== env.GITHUB_REPOSITORY;
  } catch {
    return false;
  }
}

// How jobs prove that they belong to the run for the coordinator's auth input. Jobs get OIDC tokens only with the
// id-token: write permission, which pull requests from forks never get. Without a token, oidc:required fails, so that a
// workflow runs nothing without OIDC tokens, and oidc:optional has workers prove themselves with a key in the Actions
// cache, with a warning, since other runs may restore it; oidc does as oidc:optional in a pull request from a fork,
// where only runs of that pull request can restore the key, so without a warning, and else as oidc:required. A runner
// without the cache can keep no key, which leaves the queue open with a warning.
export function gated(
  auth: AuthInput,
  warn: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  cache = false,
): Auth {
  if (auth === 'none') return 'none';
  if (canRequestToken(env)) return 'oidc';
  if (auth === 'oidc:required') {
    throw new Error(
      'The coordinator cannot get an OIDC token, and auth is oidc:required, so it runs nothing rather than leave the queue open; give the coordinator and worker jobs the id-token: write permission.',
    );
  }
  const fork = fromFork(env);
  if (auth === 'oidc' && !fork) {
    throw new Error(
      'The coordinator cannot get an OIDC token, so it runs nothing rather than leave the queue open; give the coordinator and worker jobs the id-token: write permission, or set auth to oidc:optional or none.',
    );
  }
  if (cache) {
    if (!fork) {
      warn(
        'The coordinator cannot get an OIDC token, so workers prove that they belong to this run with a key that it saves in the Actions cache, which other runs of this repository may restore; give the coordinator and worker jobs the id-token: write permission, or set auth to none.',
      );
    }
    return 'key';
  }
  warn(
    `The coordinator cannot get an OIDC token${fork ? ' in a pull request from a fork' : ''}, and this runner has no Actions cache to keep a key in, so workers connect without proving that they belong to this run, and anyone who learns the queue's address can use it; ${fork ? 'set auth to oidc:required to run nothing instead.' : 'give the coordinator and worker jobs the id-token: write permission, or set auth to none.'}`,
  );
  return 'none';
}

export async function requestToken(forAudience: string): Promise<string> {
  if (!canRequestToken()) {
    throw new Error(
      'This job cannot get an OIDC token to prove that it belongs to the run; give it the id-token: write permission.',
    );
  }
  return core.getIDToken(forAudience);
}

// What identifies a job's run in its token, and who issued it.
export interface RunClaims {
  iss: string;
  repository_id: string;
  run_id: string;
  run_attempt: string;
}

const CLAIMS = { repository_id: 'repository', run_id: 'run', run_attempt: 'attempt of the run' } as const;

// Reads the run from a token that this job got from GitHub itself, so that it needs no verifying.
export function runClaims(token: string): RunClaims {
  const payload = decodeJwt(token);
  const claims = {
    iss: payload.iss,
    ...Object.fromEntries(Object.keys(CLAIMS).map((claim) => [claim, payload[claim]])),
  };
  for (const [claim, value] of Object.entries(claims)) {
    if (typeof value !== 'string') throw new Error(`The OIDC token has no ${claim} claim.`);
  }
  return claims as RunClaims;
}

// Accepts a token that the same issuer signed for the challenge, for a job in the same attempt of the same run.
export function verifier(
  own: RunClaims,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${own.iss}/.well-known/jwks`)),
): Verify {
  return async (token, challenge) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer: own.iss,
      audience: audience(challenge),
      algorithms: ['RS256'],
    }).catch((error: unknown) => {
      throw new Error(`The token is not valid: ${message(error)}.`);
    });
    for (const [claim, name] of Object.entries(CLAIMS)) {
      if (payload[claim] !== own[claim as keyof typeof CLAIMS]) throw new Error(`The token is for another ${name}.`);
    }
  };
}
