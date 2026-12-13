import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { audience, canRequestToken, fromFork, gated, requestToken, runClaims, verifier } from '../src/oidc.js';

const ISSUER = 'https://token.actions.githubusercontent.com';
const RUN = { repository_id: '100', run_id: '200', run_attempt: '1' };

let github: CryptoKey;
let stranger: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  github = pair.privateKey;
  stranger = (await generateKeyPair('RS256')).privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'github', alg: 'RS256' }] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Signs a token as GitHub does for a job, with the given audience and changes to its claims.
function token(
  forAudience: string,
  claims: Record<string, string> = {},
  key = github,
  issuer = ISSUER,
  expires = '5m',
) {
  return new SignJWT({ ...RUN, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'github' })
    .setIssuer(issuer)
    .setAudience(forAudience)
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(key);
}

describe('runClaims', () => {
  it('reads the issuer and run from a token', async () => {
    expect(runClaims(await token('bored-ci'))).toEqual({ iss: ISSUER, ...RUN });
  });

  it('rejects a token without them', async () => {
    const without = await new SignJWT({ repository_id: '100' })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(ISSUER)
      .sign(github);
    expect(() => runClaims(without)).toThrow('The OIDC token has no run_id claim.');
  });
});

describe('verifier', () => {
  const own = { iss: ISSUER, ...RUN };

  it('accepts a token for the challenge from the same run', async () => {
    await expect(verifier(own, keys)(await token(audience('abc')), 'abc')).resolves.toBeUndefined();
  });

  it('rejects a token for another challenge, so that a token seen once cannot be used again', async () => {
    await expect(verifier(own, keys)(await token(audience('abc')), 'def')).rejects.toThrow(
      /^The token is not valid: .*"aud".*\.$/,
    );
  });

  it('rejects a token for another repository, run or attempt', async () => {
    const verify = verifier(own, keys);
    await expect(verify(await token(audience('a'), { repository_id: '101' }), 'a')).rejects.toThrow(
      'The token is for another repository.',
    );
    await expect(verify(await token(audience('a'), { run_id: '201' }), 'a')).rejects.toThrow(
      'The token is for another run.',
    );
    await expect(verify(await token(audience('a'), { run_attempt: '2' }), 'a')).rejects.toThrow(
      'The token is for another attempt of the run.',
    );
  });

  it('rejects a token that GitHub did not sign, from another issuer, expired, or not a token at all', async () => {
    const verify = verifier(own, keys);
    for (const answer of [
      await token(audience('a'), {}, stranger),
      await token(audience('a'), {}, github, 'https://example.com'),
      await token(audience('a'), {}, github, ISSUER, '-1m'),
      'hello',
    ]) {
      await expect(verify(answer, 'a')).rejects.toThrow(/^The token is not valid: .+\.$/);
    }
  });

  it("fetches the issuer's keys when given none", () => {
    expect(typeof verifier(own)).toBe('function');
  });
});

describe('requestToken', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it('needs the id-token: write permission', async () => {
    vi.stubEnv('ACTIONS_ID_TOKEN_REQUEST_URL', '');
    vi.stubEnv('ACTIONS_ID_TOKEN_REQUEST_TOKEN', '');
    expect(canRequestToken()).toBe(false);
    await expect(requestToken('bored-ci')).rejects.toThrow(
      'This job cannot get an OIDC token to prove that it belongs to the run; give it the id-token: write permission.',
    );
  });

  it('asks GitHub for a token with the audience', async () => {
    const requests: string[] = [];
    server = createServer((request, response) => {
      requests.push(`${request.headers.authorization} ${request.url}`);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ value: 'signed' }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    vi.stubEnv(
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/token?api-version=2.0`,
    );
    vi.stubEnv('ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'runtime');
    expect(canRequestToken()).toBe(true);
    expect(await requestToken(audience('abc'))).toBe('signed');
    expect(requests).toEqual(['Bearer runtime /token?api-version=2.0&audience=bored-ci%3Aabc']);
  });
});

describe('fromFork', () => {
  const event = (payload: unknown) => {
    const path = join(mkdtempSync(join(tmpdir(), 'bored-ci-event-')), 'event.json');
    writeFileSync(path, JSON.stringify(payload));
    return { GITHUB_EVENT_PATH: path, GITHUB_REPOSITORY: 'owner/repo' };
  };

  it('tells a pull request from a fork from one of the repository and from other events', () => {
    expect(fromFork(event({ pull_request: { head: { repo: { full_name: 'someone/repo' } } } }))).toBe(true);
    // The head repository of a pull request from a fork that was deleted is null.
    expect(fromFork(event({ pull_request: { head: { repo: null } } }))).toBe(true);
    expect(fromFork(event({ pull_request: { head: { repo: { full_name: 'owner/repo' } } } }))).toBe(false);
    expect(fromFork(event({ ref: 'refs/heads/main' }))).toBe(false);
  });

  it('takes an event that it cannot read as from no fork', () => {
    expect(fromFork({ GITHUB_REPOSITORY: 'owner/repo' })).toBe(false);
    expect(fromFork({ GITHUB_EVENT_PATH: join(tmpdir(), 'bored-ci-missing-event.json') })).toBe(false);
  });
});

describe('gated', () => {
  const token = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.com', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret' };
  const event = (repo: string) => {
    const path = join(mkdtempSync(join(tmpdir(), 'bored-ci-event-')), 'event.json');
    writeFileSync(path, JSON.stringify({ pull_request: { head: { repo: { full_name: repo } } } }));
    return { GITHUB_EVENT_PATH: path, GITHUB_REPOSITORY: 'owner/repo' };
  };
  const fork = event('someone/repo');
  const own = event('owner/repo');

  it('gates the queue with every oidc input when the coordinator can get a token', () => {
    const warn = vi.fn();
    for (const auth of ['oidc', 'oidc:required', 'oidc:optional'] as const) {
      expect(gated(auth, warn, { ...token, ...fork })).toBe('oidc');
      expect(gated(auth, warn, { ...token, ...fork }, true)).toBe('oidc');
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails for oidc without a token, except in a pull request from a fork', () => {
    const warn = vi.fn();
    const error =
      'The coordinator cannot get an OIDC token, so it runs nothing rather than leave the queue open; give the coordinator and worker jobs the id-token: write permission, or set auth to oidc:optional or none.';
    expect(() => gated('oidc', warn, {})).toThrow(error);
    expect(() => gated('oidc', warn, own)).toThrow(error);
    expect(() => gated('oidc', warn, own, true)).toThrow(error);
    expect(warn).not.toHaveBeenCalled();
    expect(gated('oidc', warn, fork)).toBe('none');
    expect(warn).toHaveBeenCalledWith(
      "The coordinator cannot get an OIDC token in a pull request from a fork, and this runner has no Actions cache to keep a key in, so workers connect without proving that they belong to this run, and anyone who learns the queue's address can use it; set auth to oidc:required to run nothing instead.",
    );
  });

  it('fails for oidc:required without a token, in a pull request from a fork too', () => {
    const warn = vi.fn();
    for (const env of [{}, fork]) {
      expect(() => gated('oidc:required', warn, env, true)).toThrow(
        'The coordinator cannot get an OIDC token, and auth is oidc:required, so it runs nothing rather than leave the queue open; give the coordinator and worker jobs the id-token: write permission.',
      );
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the queue open with a warning for oidc:optional without a token or a cache', () => {
    const warn = vi.fn();
    expect(gated('oidc:optional', warn, own)).toBe('none');
    expect(warn).toHaveBeenCalledWith(
      "The coordinator cannot get an OIDC token, and this runner has no Actions cache to keep a key in, so workers connect without proving that they belong to this run, and anyone who learns the queue's address can use it; give the coordinator and worker jobs the id-token: write permission, or set auth to none.",
    );
    expect(gated('oidc:optional', warn, fork)).toBe('none');
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/^The coordinator cannot get an OIDC token in a pull/));
  });

  it('has workers prove themselves with a key in the cache in a pull request from a fork, without a warning', () => {
    const warn = vi.fn();
    expect(gated('oidc', warn, fork, true)).toBe('key');
    expect(gated('oidc:optional', warn, fork, true)).toBe('key');
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns that other runs may restore the key for oidc:optional outside a pull request from a fork', () => {
    const warn = vi.fn();
    expect(gated('oidc:optional', warn, own, true)).toBe('key');
    expect(warn).toHaveBeenCalledWith(
      'The coordinator cannot get an OIDC token, so workers prove that they belong to this run with a key that it saves in the Actions cache, which other runs of this repository may restore; give the coordinator and worker jobs the id-token: write permission, or set auth to none.',
    );
  });

  it('leaves the queue open without a warning for none', () => {
    const warn = vi.fn();
    expect(gated('none', warn, token)).toBe('none');
    expect(gated('none', warn, fork, true)).toBe('none');
    expect(warn).not.toHaveBeenCalled();
  });
});
