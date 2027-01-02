import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bytesOf, contentInMemory, contentOnDisk } from './file-content.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'content-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const bytes = Buffer.from(Array.from({ length: 150_000 }, (_, index) => index % 251));
const onDisk = async (size = bytes.length) => {
  const path = join(dir, 'file');
  await writeFile(path, bytes);
  return contentOnDisk(path, size);
};

it.each(['memory', 'disk'])('reads a file in %s in pieces, as often as needed', async (where) => {
  const content = where === 'disk' ? await onDisk() : contentInMemory(bytes);
  for (let round = 0; round < 2; round++) {
    let pieces = 0;
    for await (const piece of content.read()) {
      expect(piece.byteLength).toBeLessThanOrEqual(64 * 1024);
      // A reader that spoils its piece spoils nobody else's.
      piece.fill(0);
      pieces++;
    }
    expect(pieces).toBe(3);
    expect(Buffer.compare(await bytesOf(content), bytes)).toBe(0);
  }
});

it('says when a file is not the one it was', async () => {
  await expect(bytesOf(await onDisk(bytes.length + 1))).rejects.toThrow('changed');
});

it('removes the file when it is given up', async () => {
  const content = await onDisk();
  await content.dispose();
  expect(await readdir(dir)).toEqual([]);
  await expect(bytesOf(content)).rejects.toThrow();
});
