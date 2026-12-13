import 'reflect-metadata';
import { KeyObject, randomBytes, webcrypto } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { DEFAULT_SCOPE } from './scope.js';

// The coordinator makes a certificate for each run, so that workers can tell its gate from someone in the middle of the
// tunnel and talk to it in private. The certificate is the gate's alone: it is signed with its own key, and workers
// trust that certificate and no other, from the copy that the endpoint publishes. Nothing outside the run needs to
// check it, so it names no host and asks no authority to vouch for it.

export interface Certificate {
  // The certificate, in PEM, which the endpoint publishes.
  cert: string;
  // The private key, in PEM, which never leaves the coordinator's runner.
  key: string;
}

// A run lasts hours, not days, and the key is thrown away with it.
const LIFETIME_MS = 2 * 24 * 60 * 60 * 1000;
// Runners' clocks differ a little, so the certificate is valid from before it was made.
const BACKDATE_MS = 60 * 60 * 1000;

x509.cryptoProvider.set(webcrypto as Crypto);

// Makes a certificate and its key: an Ed25519 key pair, and an X.509 certificate that it signed itself. The certificate
// has no extensions, which a certificate that is trusted by name does not need.
export async function makeCertificate(
  now: Date = new Date(),
  commonName: string = DEFAULT_SCOPE,
): Promise<Certificate> {
  const keys = (await webcrypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  // A positive number with no leading zero byte, so that its encoding is the shortest.
  const serial = randomBytes(16);
  serial.writeUInt8((serial.readUInt8(0) & 0x7f) | 0x01, 0);
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial.toString('hex'),
    name: `CN=${commonName}`,
    notBefore: new Date(now.getTime() - BACKDATE_MS),
    notAfter: new Date(now.getTime() + LIFETIME_MS),
    signingAlgorithm: { name: 'Ed25519' },
    keys,
    extensions: [],
  });
  return {
    // The library ends its PEM without a newline, which the endpoint's check and most tools expect.
    cert: `${certificate.toString('pem').replace(/\r\n/g, '\n').trimEnd()}\n`,
    key: KeyObject.from(keys.privateKey).export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}
