import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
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

const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OBJECT_IDENTIFIER = 0x06;
const UTF8_STRING = 0x0c;
const UTC_TIME = 0x17;
const SEQUENCE = 0x30;
const SET = 0x31;
const EXPLICIT_0 = 0xa0;

// The bytes of a length in DER: one byte below 128, and else a byte with the count of the bytes that follow.
function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

// An object identifier from its numbers: the first two share a byte, and each other number takes a byte, so that none
// may be above 127. The two that this file needs are below that.
function objectIdentifier(first: number, second: number, ...rest: number[]): Buffer {
  return der(OBJECT_IDENTIFIER, Buffer.from([first * 40 + second, ...rest]));
}

// UTCTime, such as 261213054613Z, which covers the years up to 2049.
function utcTime(date: Date): Buffer {
  const digits = date.toISOString().replace(/[-:T]/g, '').slice(2, 14);
  return der(UTC_TIME, Buffer.from(`${digits}Z`, 'ascii'));
}

// PEM: the certificate in base64, in lines of 64 characters.
function pem(body: Buffer): string {
  const lines = body.toString('base64').replace(/(.{64})(?!$)/g, '$1\n');
  return `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
}

// Makes a certificate and its key: an Ed25519 key pair, and an X.509 certificate that it signed itself. The certificate
// has no extensions, which a certificate that is trusted by name does not need.
export function makeCertificate(now: Date = new Date(), commonName: string = DEFAULT_SCOPE): Certificate {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // Ed25519, which names the algorithm twice: in the certificate to be signed, and beside the signature. It takes no
  // parameters, and it hashes the message itself, so there is no digest to choose.
  const algorithm = der(SEQUENCE, objectIdentifier(1, 3, 101, 112));
  const name = der(
    SEQUENCE,
    der(SET, der(SEQUENCE, objectIdentifier(2, 5, 4, 3), der(UTF8_STRING, Buffer.from(commonName)))),
  );
  // A positive number with no leading zero byte, so that its encoding is the shortest.
  const serial = randomBytes(16);
  serial.writeUInt8((serial.readUInt8(0) & 0x7f) | 0x01, 0);
  const validity = der(
    SEQUENCE,
    utcTime(new Date(now.getTime() - BACKDATE_MS)),
    utcTime(new Date(now.getTime() + LIFETIME_MS)),
  );
  const toBeSigned = der(
    SEQUENCE,
    der(EXPLICIT_0, der(INTEGER, Buffer.from([2]))),
    der(INTEGER, serial),
    algorithm,
    name,
    validity,
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = sign(null, toBeSigned, privateKey);
  const certificate = der(SEQUENCE, toBeSigned, algorithm, der(BIT_STRING, Buffer.from([0]), signature));
  return { cert: pem(certificate), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}
