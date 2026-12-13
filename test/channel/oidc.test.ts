import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  audience,
  canRequestToken,
  fromFork,
  gated,
  requestToken,
  runClaims,
  verifier,
} from '../../src/channel/oidc.js';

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

describe('audience', () => {
  it('takes the scope of the channel', () => {
    expect(audience('abc')).toBe('bored-ci:abc');
    expect(audience('abc', 'cache')).toBe('cache:abc');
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

  it('takes OIDC tokens for auto and oidc when the coordinator can get one', () => {
    const warn = vi.fn();
    for (const auth of ['auto', 'oidc'] as const) {
      for (const env of [token, { ...token, ...fork }, { ...token, ...own }]) {
        expect(gated(auth, warn, env)).toBe('oidc');
        expect(gated(auth, warn, env, true)).toBe('oidc');
      }
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('takes the key for auto in a pull request from a fork, which gets no token', () => {
    const warn = vi.fn();
    expect(gated('auto', warn, fork, true)).toBe('key');
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails for auto without a token elsewhere, where the permission is missing', () => {
    const warn = vi.fn();
    const error =
      'The coordinator cannot get an OIDC token, so it runs nothing rather than leave the queue open; give the coordinator and worker jobs the id-token: write permission, or set auth to key or none.';
    for (const cache of [false, true]) {
      expect(() => gated('auto', warn, {}, cache)).toThrow(error);
      expect(() => gated('auto', warn, own, cache)).toThrow(error);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the queue open with a warning for auto in a pull request from a fork without the cache', () => {
    const warn = vi.fn();
    expect(gated('auto', warn, fork)).toBe('none');
    expect(warn).toHaveBeenCalledWith(
      "The coordinator cannot get an OIDC token in a pull request from a fork, and this runner has no Actions cache to keep a key in, so workers connect without proving that they belong to this run, and anyone who learns the queue's address can use it; set auth to oidc to run nothing instead.",
    );
  });

  it('fails for oidc without a token, in a pull request from a fork too', () => {
    const warn = vi.fn();
    for (const env of [{}, own, fork]) {
      expect(() => gated('oidc', warn, env, true)).toThrow(
        'The coordinator cannot get an OIDC token, and auth is oidc, so it runs nothing rather than leave the queue open; give the coordinator and worker jobs the id-token: write permission.',
      );
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('takes the key for key in every run, with or without a token', () => {
    const warn = vi.fn();
    for (const env of [{}, own, fork, token, { ...token, ...fork }]) {
      expect(gated('key', warn, env, true)).toBe('key');
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails for key on a runner without the cache', () => {
    const warn = vi.fn();
    for (const env of [{}, fork, token]) {
      expect(() => gated('key', warn, env)).toThrow(
        'This runner has no Actions cache to keep a key in, and auth is key, so the coordinator runs nothing rather than leave the queue open; set auth to auto, oidc or none.',
      );
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the queue open without a warning for none', () => {
    const warn = vi.fn();
    expect(gated('none', warn, token)).toBe('none');
    expect(gated('none', warn, fork, true)).toBe('none');
    expect(warn).not.toHaveBeenCalled();
  });
});
