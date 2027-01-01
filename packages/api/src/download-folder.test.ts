import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createDownloadFolder,
  downloadFolderFromEnvironment,
  safeFilename,
} from './download-folder.js';

const bytes = new TextEncoder().encode('new');
let base: string;
const at = (...parts: string[]) => join(base, ...parts);
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ab-save-')));
  for (const folder of ['inbox/sub', 'inbox/keys', 'elsewhere'])
    await mkdir(at(folder), { recursive: true });
  await symlink(at('elsewhere'), at('inbox', 'escape'));
});
afterEach(() => rm(base, { recursive: true, force: true }));
const folder = (mark?: () => Promise<void>) =>
  createDownloadFolder({
    roots: [at('inbox')],
    protectedPaths: [at('inbox/keys')],
    ...(mark ? { mark } : {}),
  });

it('admits only existing folders inside the chosen ones', async () => {
  expect(await folder().admit(at('inbox'))).toBe(at('inbox'));
  expect(await folder().admit(`${base}/elsewhere/../inbox/sub`)).toBe(at('inbox/sub'));
  for (const refused of [
    'elsewhere',
    'inbox/escape',
    'inbox/keys',
    'inbox/missing',
    'inbox/../elsewhere',
  ])
    expect([refused, await folder().admit(`${base}/${refused}`)]).toEqual([refused, undefined]);
  expect(await folder().admit('inbox')).toBeUndefined();
  expect(await downloadFolderFromEnvironment({}).admit(at('inbox'))).toBeUndefined();
});

it('saves privately and never replaces a file or writes through a link', async () => {
  await writeFile(at('inbox/a.pdf'), 'old');
  await symlink(at('elsewhere/target'), at('inbox', 'a (1).pdf'));
  const { path, marked } = await folder().save(at('inbox'), 'a.pdf', bytes);
  expect(path).toBe(at('inbox/a (2).pdf'));
  expect(marked).toBe(true);
  expect(await readFile(at('inbox/a.pdf'), 'utf8')).toBe('old');
  expect(await readdir(at('elsewhere'))).toEqual([]);
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it.runIf(process.platform === 'darwin')('marks the file as downloaded', async () => {
  const { path } = await folder().save(at('inbox'), 'setup.dmg', bytes);
  expect(
    execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], { encoding: 'utf8' })
  ).toMatch(/^0081;[0-9a-f]+;AgentBrowser;/);
});

it('says when the mark could not be set', async () => {
  const failing = folder(async () => {
    throw new Error('no');
  });
  expect(await failing.save(at('inbox'), 'x', bytes)).toMatchObject({ marked: false });
});

it.each([
  ['../../etc/passwd', '_.._etc_passwd'],
  ['C:\\Windows\\x.exe', 'C__Windows_x.exe'],
  ['.bashrc', 'bashrc'],
  ['name.txt. . ', 'name.txt'],
  ['photo\u202Egpj.exe', 'photo_gpj.exe'],
  ['a\0b\n.txt', 'a_b_.txt'],
  ['CON.txt', '_CON.txt'],
  ['x.txt:stream', 'x.txt_stream'],
  ['..', 'download'],
  ['', 'download'],
  [undefined, 'download'],
])('turns the name %j into %j', (given, expected) => {
  expect(safeFilename(given)).toBe(expected);
});

it('shortens a long name but keeps its ending', () => {
  const name = safeFilename(`${'ü'.repeat(300)}.pdf`);
  expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
  expect(name.endsWith('ü.pdf')).toBe(true);
});
