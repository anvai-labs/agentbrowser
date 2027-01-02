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
import { contentInMemory } from '@agentbrowser/engine';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createDownloadFolder,
  downloadFolderFromEnvironment,
  safeFilename,
} from './download-folder.js';

const content = contentInMemory(new TextEncoder().encode('new'));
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
  const { path, marked } = await folder().save(at('inbox'), 'a.pdf', content);
  expect(path).toBe(at('inbox/a (2).pdf'));
  expect(marked).toBe(true);
  expect(await readFile(at('inbox/a.pdf'), 'utf8')).toBe('old');
  expect(await readdir(at('elsewhere'))).toEqual([]);
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
});

it.runIf(process.platform === 'darwin')('marks the file as downloaded', async () => {
  const { path } = await folder().save(at('inbox'), 'setup.dmg', content);
  expect(
    execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], { encoding: 'utf8' })
  ).toMatch(/^0081;[0-9a-f]+;AgentBrowser;/);
});

it.runIf(process.platform === 'win32')('marks the file as coming from the internet', async () => {
  const { path } = await folder().save(at('inbox'), 'setup.exe', content);
  expect(await readFile(`${path}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3');
});

it('says when the mark could not be set', async () => {
  const failing = folder(async () => {
    throw new Error('no');
  });
  expect(await failing.save(at('inbox'), 'x', content)).toMatchObject({ marked: false });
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

it.each(['con .txt', 'CONIN$', 'desktop.ini', 'AutoRun.inf'])('defuses %s', (name) => {
  expect(safeFilename(name)).toBe(`_${name}`);
});

it('replaces invisible characters and names that are only space', () => {
  expect(safeFilename('a\u3164\u2800\u034f.txt')).toBe('a___.txt');
  expect(safeFilename('\u00a0')).toBe('download');
});

it.each([' ', '.', 'ü', '\u202e'])('takes no time for a hostile name full of %j', (char) => {
  const started = performance.now();
  expect(safeFilename(`a${char.repeat(1_000_000)}b.pdf`)).toMatch(/^a.*\.pdf$/);
  expect(performance.now() - started).toBeLessThan(500);
});

it('never takes the name of a protected file that is missing', async () => {
  const guarded = createDownloadFolder({
    roots: [at('inbox')],
    protectedPaths: [at('inbox/policy.json')],
  });
  const { path } = await guarded.save(at('inbox'), 'Policy.json', content);
  expect(path).toBe(at('inbox/Policy (1).json'));
});

it('leaves nothing behind but the file, and nothing at all when saving fails', async () => {
  await folder().save(at('inbox/sub'), 'a', content);
  expect(await readdir(at('inbox/sub'))).toEqual(['a']);
  // Every name is taken, after the draft was written.
  const broken = folder(async () => {
    for (let copy = 0; copy < 100; copy++)
      await writeFile(at('inbox/sub', copy === 0 ? 'b' : `b (${copy})`), '');
  });
  await expect(broken.save(at('inbox/sub'), 'b', content)).rejects.toThrow('many files');
  expect((await readdir(at('inbox/sub'))).filter((name) => name.endsWith('.part'))).toEqual([]);
});

it('shortens a long name but keeps its ending', () => {
  const name = safeFilename(`${'ü'.repeat(300)}.pdf`);
  expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
  expect(name.endsWith('ü.pdf')).toBe(true);
});
