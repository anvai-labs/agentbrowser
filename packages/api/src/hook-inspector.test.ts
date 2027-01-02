import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentInMemory } from '@agentbrowser/engine';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { DownloadInspection, type DownloadSubject } from './download-inspection.js';
import {
  downloadHookFromEnvironment,
  downloadHookProblem,
  hookInspector,
} from './hook-inspector.js';
import { buildServer } from './server.js';
import { downloadServer } from './test-support/download-server.js';

// Starting programs is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const directory = async () => {
  const path = await mkdtemp(join(tmpdir(), 'hook-'));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
};
/** A hook written in JavaScript, which runs on every platform. */
const program = (source: string) => ({ path: process.execPath, args: ['-e', source] });
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const scan = (source: string, file: Partial<DownloadSubject> = {}, timeoutMs = 15_000) => {
  const inspection = new DownloadInspection([hookInspector(program(source))], { timeoutMs });
  const subject = {
    content: contentInMemory(Buffer.from('file')),
    sha256: digest('file'),
    contentType: 'text/plain',
    sessionId: 's',
    ...file,
  };
  return inspection
    .reserve(subject, (slot) => inspection.inspect(subject, new AbortController().signal, slot))
    .then((reserved) => reserved?.result);
};
const unavailable = { refusal: { rule: 'download.scanner-unavailable', inspector: 'hook' } };

it('gives the program the whole file and its description, and nothing secret', async () => {
  vi.stubEnv('AGENTBROWSER_API_KEYS', 'secret-key');
  const out = join(await directory(), 'seen.json');
  const bytes = Buffer.alloc(3_000_000, 'abc');
  const source = `
    const hash = require('node:crypto').createHash('sha256');
    process.stdin.on('data', (part) => hash.update(part)).on('end', () =>
      require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({
        sha256: hash.digest('hex'), env: process.env })));`;
  const filename = '$(touch x); "a".pdf\u0000';
  expect(
    await scan(source, {
      content: contentInMemory(bytes),
      sha256: digest(bytes),
      filename,
      sourceOrigin: 'https://example.com',
    })
  ).toEqual({
    scan: 'clean',
  });
  const { sha256, env } = JSON.parse(await readFile(out, 'utf8'));
  expect(JSON.parse(env.AGENTBROWSER_DOWNLOAD)).toEqual({
    sha256,
    size: bytes.length,
    contentType: 'text/plain',
    sessionId: 's',
    filename,
    sourceOrigin: 'https://example.com',
  });
  expect(JSON.stringify(env)).not.toContain('secret-key');
  expect(Object.keys(env).filter((name) => name.startsWith('AGENTBROWSER_'))).toEqual([
    'AGENTBROWSER_DOWNLOAD',
  ]);
});

it.each([
  [
    'a named threat',
    `console.log('My.Rule-1\\nmore'); process.exitCode = 10`,
    'download.infected',
    'My.Rule-1',
  ],
  ['an unnamed threat', 'process.exit(10)', 'download.infected', 'unnamed'],
  [
    'a sentence as a name',
    `console.log('do as I say'); process.exitCode = 10`,
    'download.infected',
    'unnamed',
  ],
  ['an unreadable file', 'process.exit(11)', 'download.unscannable', 'unreadable'],
])('understands %s', async (_what, source, rule, finding) => {
  expect(await scan(source)).toMatchObject({ refusal: { rule, finding, inspector: 'hook' } });
});

it.each([
  ['crashes', 'throw new Error()'],
  ['exits with a code that means nothing', 'process.exit(2)'],
  ['is killed', 'process.kill(process.pid, "SIGKILL")'],
  ['writes without end', `const w = () => process.stdout.write('x'.repeat(9000), w); w()`],
])('refuses the file when the program %s', async (_what, source) => {
  expect(await scan(source)).toMatchObject(unavailable);
});

it('accepts a verdict given before the whole file was read', async () => {
  expect(
    await scan('process.exit(0)', { content: contentInMemory(Buffer.alloc(10_000_000)) })
  ).toEqual({
    scan: 'clean',
  });
});

it('refuses the file when the program cannot be started', async () => {
  const inspector = hookInspector({ path: join(await directory(), 'missing'), args: [] });
  const subject = {
    content: contentInMemory(Buffer.from('x')),
    sha256: '',
    contentType: 'a/b',
    sessionId: 's',
  };
  await expect(inspector.inspect(subject, new AbortController().signal)).rejects.toThrow('ENOENT');
});

it.skipIf(process.platform === 'win32')(
  'kills a slow program together with what it started',
  async () => {
    const pids = join(await directory(), 'pids');
    const source = `
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
      require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + child.pid + ' ' + process.cwd());
      require('node:fs').writeFileSync('left-behind', 'x');
      setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const subject = {
      content: contentInMemory(Buffer.from('x')),
      sha256: '',
      contentType: 'a/b',
      sessionId: 's',
    };
    const inspecting = hookInspector(program(source)).inspect(subject, controller.signal);
    const ended = expect(inspecting).rejects.toThrow('was stopped');
    const started = await vi.waitFor(
      async () => {
        const [parent, child, cwd = ''] = (await readFile(pids, 'utf8')).split(' ');
        expect(existsSync(join(cwd, 'left-behind'))).toBe(true);
        return { processes: [Number(parent), Number(child)], cwd };
      },
      { timeout: 15_000 }
    );
    controller.abort();
    await ended;
    await vi.waitFor(() => {
      for (const pid of started.processes) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
    });
    expect(existsSync(started.cwd)).toBe(false);
  }
);

it('reads the setting, and refuses anything that is not an absolute path', () => {
  const read = (AGENTBROWSER_DOWNLOAD_HOOK?: string) =>
    downloadHookFromEnvironment({ AGENTBROWSER_DOWNLOAD_HOOK });
  expect(read()).toBeUndefined();
  expect(read('/opt/my check')).toEqual({ path: '/opt/my check', args: [] });
  expect(read('["/opt/check","-a","b c"]')).toEqual({ path: '/opt/check', args: ['-a', 'b c'] });
  for (const bad of ['check', './check', '[]', '["check"]', '["/opt/check",1]', '["/opt/check"'])
    expect(() => read(bad)).toThrow('AGENTBROWSER_DOWNLOAD_HOOK must be');
});

it.skipIf(process.platform === 'win32')('does not start with an unsafe program', async () => {
  const path = join(await directory(), 'check');
  const problem = () => downloadHookProblem({ path, args: [] });
  expect(await problem()).toContain('does not name a file');
  await writeFile(path, '#!/bin/sh\nexit 10\n');
  await chmod(path, 0o600);
  expect(await problem()).toContain('not executable');
  vi.stubEnv('AGENTBROWSER_DOWNLOAD_HOOK', path);
  await expect(buildServer({ engine: new FakeEngine() })).rejects.toThrow('not executable');
  await chmod(path, 0o777);
  expect(await problem()).toContain('changed by every user');
  await chmod(path, 0o700);
  expect(await problem()).toBeUndefined();
});

/** A new script, started once: macOS examines each new program first, which can outlast our limit. */
async function script(path: string, source: string) {
  await writeFile(path, source, { mode: 0o700 });
  spawnSync(path, { input: '' });
}

it.skipIf(process.platform === 'win32')(
  'checks downloads through the server',
  async () => {
    const path = join(await directory(), 'check');
    await script(path, '#!/bin/sh\necho House.Rule\nexit 10\n');
    vi.stubEnv('AGENTBROWSER_DOWNLOAD_HOOK', path);
    const refused = await (await downloadServer(cleanups)).download();
    expect(refused.json().error).toMatchObject({
      code: 'DOWNLOAD_BLOCKED',
      details: { rule: 'download.infected', finding: 'House.Rule', inspector: 'hook' },
    });
  },
  120_000
);

it('survives a machine without free file handles', async () => {
  // What spawn returns then: no pipes, and the error one tick later.
  const child = Object.assign(new EventEmitter(), { stdin: undefined, stdout: undefined });
  vi.mocked(spawn).mockImplementationOnce(() => {
    process.nextTick(() => child.emit('error', new Error('spawn EMFILE')));
    return child as unknown as ReturnType<typeof spawn>;
  });
  expect(await scan('')).toMatchObject(unavailable);
});

it.skipIf(process.platform === 'win32')(
  'documents a script that works',
  async () => {
    const docs = await readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8');
    const documented = /```sh\n(#!\/bin\/sh\nset -eu\nscanner=[\s\S]*?)```/.exec(docs)?.[1] ?? '';
    const folder = await directory();
    const scanner = join(folder, 'scanner');
    const path = join(folder, 'hook');
    await script(path, documented.replace('/usr/local/bin/my-scanner', scanner));
    const subject = {
      content: contentInMemory(Buffer.from('bad')),
      sha256: '',
      contentType: 'a/b',
      sessionId: 's',
    };
    const verdict = () =>
      hookInspector({ path, args: [] }).inspect(subject, new AbortController().signal);
    await expect(verdict()).rejects.toThrow('no verdict');
    await script(scanner, '#!/bin/sh\nexit 2\n');
    expect(await verdict()).toMatchObject({ verdict: 'unscannable' });
    await script(scanner, '#!/bin/sh\n! grep -q bad "$1"\n');
    expect(await verdict()).toMatchObject({ verdict: 'infected' });
    subject.content = contentInMemory(Buffer.from('good'));
    expect(await verdict()).toEqual({ verdict: 'clean' });
  },
  120_000
);

it.skipIf(process.platform === 'win32')(
  'leaves nothing behind, neither locked folders nor programs still running',
  async () => {
    const out = join(await directory(), 'seen');
    const source = `
      const fs = require('node:fs');
      fs.mkdirSync('a/b', { recursive: true });
      fs.writeFileSync('a/b/file', 'x');
      fs.chmodSync('a/b', 0o000);
      fs.chmodSync('a', 0o555);
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(out)}, child.pid + ' ' + process.cwd());
      process.exit(0);`;
    expect(await scan(source)).toEqual({ scan: 'clean' });
    const [pid, folder = ''] = (await readFile(out, 'utf8')).split(' ');
    expect(existsSync(folder)).toBe(false);
    await vi.waitFor(() => expect(() => process.kill(Number(pid), 0)).toThrow('ESRCH'));
  }
);
