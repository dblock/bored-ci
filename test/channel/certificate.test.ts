import { once } from 'node:events';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { connect, createServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { makeCertificate } from '../../src/channel/certificate.js';

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

describe('makeCertificate', () => {
  it('makes a certificate that its own key signed, with a key that matches it', async () => {
    const { cert, key } = await makeCertificate();
    expect(cert).toMatch(/^-----BEGIN CERTIFICATE-----\n([A-Za-z0-9+/=]{1,64}\n)+-----END CERTIFICATE-----\n$/);
    expect(key).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);

    const parsed = new X509Certificate(cert);
    expect(parsed.subject).toBe('CN=bored-ci');
    expect(parsed.issuer).toBe('CN=bored-ci');
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(parsed.checkIssued(parsed)).toBe(true);
    expect(parsed.checkPrivateKey(createPrivateKey(key))).toBe(true);
    expect(parsed.publicKey.asymmetricKeyType).toBe('ed25519');
    expect(parsed.ca).toBe(false);
  });

  it('names itself after the scope that it is given', async () => {
    const parsed = new X509Certificate((await makeCertificate(new Date(), 'cache')).cert);
    expect(parsed.subject).toBe('CN=cache');
    expect(parsed.issuer).toBe('CN=cache');
  });

  it('is valid from an hour before it was made, for two days', async () => {
    const now = new Date('2026-12-13T05:46:13Z');
    const parsed = new X509Certificate((await makeCertificate(now)).cert);
    expect(parsed.validFromDate.toISOString()).toBe('2026-12-13T04:46:13.000Z');
    expect(parsed.validToDate.toISOString()).toBe('2026-12-15T05:46:13.000Z');
    expect(new Date(parsed.validFrom).getTime()).toBeLessThan(now.getTime());
  });

  it('makes another certificate, with another key and serial number, each time', async () => {
    const [first, second] = [await makeCertificate(), await makeCertificate()];
    expect(first.cert).not.toBe(second.cert);
    expect(first.key).not.toBe(second.key);
    expect(new X509Certificate(first.cert).serialNumber).not.toBe(new X509Certificate(second.cert).serialNumber);
    expect(new X509Certificate(first.cert).fingerprint256).not.toBe(new X509Certificate(second.cert).fingerprint256);
  });

  it('gives a certificate that a TLS client can trust, and no other', async () => {
    const { cert, key } = await makeCertificate();
    const server = createServer({ cert, key, minVersion: 'TLSv1.3' }, (socket) => socket.end('hello'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    closers.push(() => server.close());
    const port = (server.address() as AddressInfo).port;
    const options = { host: '127.0.0.1', port, minVersion: 'TLSv1.3' as const, checkServerIdentity: () => undefined };

    const trusting = connect({ ...options, ca: cert });
    let received = '';
    trusting.on('data', (chunk: Buffer) => (received += chunk.toString()));
    await once(trusting, 'close');
    expect(received).toBe('hello');

    const other = connect({ ...options, ca: (await makeCertificate()).cert });
    other.on('error', () => undefined);
    const [error] = (await once(other, 'error')) as [NodeJS.ErrnoException];
    expect(error.code).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');

    const strangers = connect(options);
    strangers.on('error', () => undefined);
    const [unknown] = (await once(strangers, 'error')) as [NodeJS.ErrnoException];
    expect(unknown.code).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
  });
});
