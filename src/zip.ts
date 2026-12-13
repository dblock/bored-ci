import { inflateRawSync } from 'node:zlib';

const END = 0x06054b50;
const ENTRY = 0x02014b50;

// Reads one file from a zip archive in memory, such as the artifact that GitHub's API serves, from its central
// directory. It handles the stored and deflated files that artifacts hold, and nothing larger than 4 GiB.
export function readZipFile(zip: Buffer, name: string): Buffer {
  try {
    let end = zip.length - 22;
    while (end >= 0 && zip.readUInt32LE(end) !== END) end -= 1;
    if (end < 0) throw new RangeError('No end of the central directory.');
    const count = zip.readUInt16LE(end + 10);
    let offset = zip.readUInt32LE(end + 16);
    for (let index = 0; index < count; index += 1) {
      if (zip.readUInt32LE(offset) !== ENTRY) break;
      const method = zip.readUInt16LE(offset + 10);
      const size = zip.readUInt32LE(offset + 20);
      const [nameLength, extraLength, commentLength] = [28, 30, 32].map((at) => zip.readUInt16LE(offset + at)) as [
        number,
        number,
        number,
      ];
      const local = zip.readUInt32LE(offset + 42);
      if (zip.toString('utf8', offset + 46, offset + 46 + nameLength) === name) {
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const data = zip.subarray(start, start + size);
        if (data.length !== size) throw new RangeError('The file is cut short.');
        if (method === 0) return Buffer.from(data);
        if (method === 8) return inflateRawSync(data);
        throw new Error(`The artifact stores ${name} in a way that bored-ci cannot read.`);
      }
      offset += 46 + nameLength + extraLength + commentLength;
    }
  } catch (error) {
    if (!(error instanceof RangeError) && !(error instanceof Error && 'code' in error)) throw error;
    throw new Error('The artifact is not a zip archive that bored-ci can read.', { cause: error });
  }
  throw new Error(`The artifact has no ${name}.`);
}
