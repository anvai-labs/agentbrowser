import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AccessSubject, GrantService } from '@agentbrowser/grants';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** What the disk does wrong next. */
const disk = vi.hoisted(() => ({
  shortWrites: false,
  full: false,
  noSync: false,
  noTruncate: false,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  let written = false;
  return {
    ...fs,
    writeSync: (fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
      if (disk.full && written) throw new Error('ENOSPC');
      written = disk.full;
      const part = disk.full || disk.shortWrites ? Math.min(7, length) : length;
      return fs.writeSync(fd, bytes, offset, part, position);
    },
    fsyncSync: (fd: number) => {
      if (disk.noSync) throw new Error('EIO');
      fs.fsyncSync(fd);
    },
    ftruncateSync: (fd: number, size: number) => {
      if (disk.noTruncate) throw new Error('EPERM');
      fs.ftruncateSync(fd, size);
    },
  };
});

const says = { facts: 'click on https://shop.example' };
const { openGrantFile } = await import('./grant-file.js');

const site: AccessSubject = {
  tenant: 'one',
  sessionId: 's1',
  action: 'connect',
  resource: { kind: 'destination', host: 'localhost', port: 3000 },
  chain: 'p1',
};
const good = { shortWrites: false, full: false, noSync: false, noTruncate: false };
let folder = '';
let path = '';
let ids = 0;
const approve = (service: GrantService) =>
  service.decide(
    'one',
    service.request(site, says).id,
    { outcome: 'approve', reach: 'always' },
    'vera'
  );
async function start() {
  const file = await openGrantFile(path);
  return { file, service: new GrantService({ now: () => 1, newId: () => `id-${++ids}`, ...file }) };
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'grant-faults-'));
  path = join(folder, 'grants.jsonl');
  Object.assign(disk, good);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it('completes a record that the system writes in pieces', async () => {
  const { file, service } = await start();
  disk.shortWrites = true;
  approve(service);
  file.close();
  const next = await start();
  expect(next.service.listGrants('one')).toHaveLength(1);
  next.file.close();
});

it.each([{ full: true }, { noSync: true }])(
  'removes what a failed write left: %j',
  async (fault) => {
    const { file, service } = await start();
    const before = readFileSync(path, 'utf8');
    Object.assign(disk, fault);
    expect(() => approve(service)).toThrow(/could not be saved/);
    expect(service.take(site)).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe(before);
    // A failed flush means that the removal may not last either, so the file is not used again.
    Object.assign(disk, good);
    if ('full' in fault) expect(approve(service)).toBeDefined();
    else expect(() => approve(service)).toThrow(/could not be saved/);
    file.close();
  }
);

it('says so when a failed record could take effect later', async () => {
  const { file, service } = await start();
  Object.assign(disk, { noSync: true, noTruncate: true });
  let cause: unknown;
  for (let attempt = 0; attempt < 2; attempt++)
    try {
      approve(service);
    } catch (error) {
      cause = (error as Error).cause;
    }
  expect(String(cause)).toMatch(/may take effect/);
  expect(service.take(site)).toBeUndefined();
  file.close();
});
