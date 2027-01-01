import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { lockFile } from './file-lock.js';

let folder = '';
let file = '';
let lock = '';
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'file-lock-'));
  file = join(folder, 'grants');
  lock = `${file}.lock`;
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it('is held until released, and releases only once', () => {
  const release = lockFile(file);
  expect(() => lockFile(file)).toThrow(/Another AgentBrowser server/);
  release();
  const again = lockFile(file);
  release();
  expect(existsSync(lock)).toBe(true);
  again();
  expect(existsSync(lock)).toBe(false);
});

it('respects a running process', () => {
  writeFileSync(lock, `${process.ppid} other`);
  expect(() => lockFile(file)).toThrow(/Another AgentBrowser server/);
  expect(existsSync(lock)).toBe(true);
});

it('takes over what a crash left behind', () => {
  // No such process; our own number, as in a restarted container; and before the last boot.
  writeFileSync(lock, '2147483646 gone');
  lockFile(file)();
  writeFileSync(lock, `${process.pid} earlier`);
  lockFile(file)();
  writeFileSync(lock, `${process.ppid} earlier`);
  utimesSync(lock, 1, 1);
  lockFile(file)();
});

it('leaves a lock it cannot read alone', () => {
  writeFileSync(lock, '');
  expect(() => lockFile(file)).toThrow(/delete/);
});
