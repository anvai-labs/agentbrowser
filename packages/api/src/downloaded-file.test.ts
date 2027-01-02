import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  bytesOf,
  downloadLimitsFromEnvironment,
  downloadLimitWarning,
  examine,
  extraTimeFor,
  Spool,
} from './downloaded-file.js';
import { fileTypeOf } from './file-type.js';

vi.mock('node:os', async (original) => ({ ...(await original<object>()), tmpdir: vi.fn() }));
let dir: string;
beforeEach(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const os = await vi.importActual<typeof import('node:os')>('node:os');
  dir = await mkdtemp(`${os.tmpdir()}/spool-`);
  vi.mocked(tmpdir).mockReturnValue(dir);
});
afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await rm(dir, { recursive: true, force: true });
});

const spooled = async (bytes: Uint8Array, memory: number) => {
  const spool = new Spool(memory);
  for (let at = 0; at < bytes.length; at += 1000) await spool.write(bytes.slice(at, at + 1000));
  return spool;
};
const bytes = Buffer.from(Array.from({ length: 10_000 }, (_, index) => index % 251));

it.each([
  ['a small file in memory', 10_000, 0],
  ['a larger one on disk', 9_999, 1],
])('keeps %s', async (_what, memory, folders) => {
  const spool = await spooled(bytes, memory);
  const content = await spool.finish();
  await spool.discard();
  expect(await readdir(dir)).toHaveLength(folders);
  expect(content.size).toBe(10_000);
  expect(Buffer.compare(await bytesOf(content), bytes)).toBe(0);
  await content.dispose();
  expect(await readdir(dir)).toEqual([]);
});

it('leaves nothing behind when the file never completes', async () => {
  await (await spooled(bytes, 10)).discard();
  expect(await readdir(dir)).toEqual([]);
});

it('examines the whole file and keeps only its start', async () => {
  const text = Buffer.alloc(200_000, 'a');
  expect(await examine(await (await spooled(text, 10)).finish())).toMatchObject({
    size: 200_000,
    textual: true,
    start: Buffer.alloc(64 * 1024, 'a'),
  });
  text[199_999] = 0;
  expect(await examine(await (await spooled(text, 10)).finish())).toMatchObject({ textual: false });
});

it('calls a program one, however far into the file its header is', async () => {
  const program = Buffer.alloc(200_000, 1);
  program.write('MZ');
  program.writeUInt32LE(150_000, 0x3c);
  program.write('PE\0\0', 150_000, 'latin1');
  const examined = await examine(await (await spooled(program, 10)).finish());
  expect(fileTypeOf({ examined, filename: 'photo.bin' }).program).toBe(true);
});

it('allows more time only for a file that can be large', () => {
  expect(extraTimeFor(2 ** 31, '/inbox')).toBe(220_000);
  expect(extraTimeFor(2 ** 31, undefined)).toBe(0);
  expect(extraTimeFor(20 * 1024 * 1024, '/inbox')).toBe(0);
});

it('warns when pages cannot use the larger limit', () => {
  const env = { AGENTBROWSER_MAX_DOWNLOAD_BYTES: '500000000' };
  expect(downloadLimitWarning(env, false)).toContain('AGENTBROWSER_EGRESS_GATEWAY');
  expect(downloadLimitWarning(env, true)).toBeUndefined();
  expect(downloadLimitWarning({}, false)).toBeUndefined();
});

it('reads the limit that the operator set', () => {
  const from = (value?: string) =>
    downloadLimitsFromEnvironment(
      value === undefined ? {} : { AGENTBROWSER_MAX_DOWNLOAD_BYTES: value }
    );
  expect(from()).toEqual({ usual: 10 * 1024 * 1024, most: 20 * 1024 * 1024, chosen: false });
  expect(from(' ')).toEqual(from());
  expect(from('5000')).toEqual({ usual: 5000, most: 5000, chosen: true });
  expect(from('2147483648').most).toBe(2_147_483_648);
  for (const wrong of ['0', '-1', '1e9', '1.5', '2147483649', 'lots'])
    expect(() => from(wrong), wrong).toThrow('AGENTBROWSER_MAX_DOWNLOAD_BYTES');
});
