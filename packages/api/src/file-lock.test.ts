import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { lockFile } from './file-lock.js';

let folder = '';
let file = '';
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'file-lock-'));
  file = join(folder, 'grants');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it('is held until released, and a second release does nothing', async () => {
  const release = await lockFile(file);
  await expect(lockFile(file)).rejects.toThrow(/Another AgentBrowser server/);
  release();
  const again = await lockFile(file);
  release();
  await expect(lockFile(file)).rejects.toThrow(/Another AgentBrowser server/);
  again();
  (await lockFile(file))();
});

it('respects another process, and is free as soon as that process is killed', async () => {
  const holder = spawn(process.execPath, [
    '-e',
    `const { DatabaseSync } = require('node:sqlite');
     globalThis.lock = new DatabaseSync(process.argv[1]);
     lock.exec('BEGIN EXCLUSIVE');
     console.log('held');
     setInterval(() => {}, 1000);`,
    `${file}.lock`,
  ]);
  try {
    await once(holder.stdout, 'data');
    await expect(lockFile(file)).rejects.toThrow(/Another AgentBrowser server/);
  } finally {
    holder.kill('SIGKILL');
  }
  await once(holder, 'exit');
  (await lockFile(file))();
});

it('explains a lock file it cannot use', async () => {
  writeFileSync(`${file}.lock`, 'not a database, and long enough to be read as one'.repeat(9));
  await expect(lockFile(file)).rejects.toThrow(/Cannot lock/);
});

it.skipIf(process.platform === 'win32')('does not follow a link', async () => {
  symlinkSync(join(folder, 'elsewhere'), `${file}.lock`);
  await expect(lockFile(file)).rejects.toThrow();
});
