/**
 * The only build that sessions run: what was tested. Upstream publishes no security advisories, so
 * another version has to be tested here first, by hand.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export const PINNED_VERSION = 'v0.3.0';

/** SHA-256 of the program in each release archive that `scripts/checksums.json` lists. */
const PROGRAMS: Readonly<Record<string, string>> = {
  'darwin-arm64': 'ac4e36617fdf7fb8c1377191d30b8dd650a883debc3acc965a6b3785ec008097',
  'darwin-x64': 'f844604a356a7d89e078e773e5651a1afc917764d8cff879f1f75faf6e24c335',
  'linux-arm64': '0b0451ea2ef2d718bee8232b78ddec6a17107c638e9f416f27258cb5c79a1409',
  'linux-x64': 'c457242eb91f7c10fbadbc3808f1b21f4f16d35e4fd74a97afa8a60f038d7af6',
  'win32-x64': 'd439aac502654ccd8ed1632676f83e8ffd1815c0d5a676976c9059be138571fe',
};

/** Refuses a program that is not the pinned one. */
export async function requirePinned(
  binary: string,
  platform = `${process.platform}-${process.arch}`
): Promise<void> {
  const expected = PROGRAMS[platform];
  if (expected === undefined) throw new Error(`There is no tested Obscura for ${platform}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(binary)) hash.update(chunk as Buffer);
  if (hash.digest('hex') !== expected)
    throw new Error(`${binary} is not Obscura ${PINNED_VERSION}, the only version that was tested`);
}
