import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentBrowserClient, readApiKeyFile } from '../../sdk-typescript/src/index.js';
import { localFolder, localSetup } from './local-setup.js';
import { protectedPathsFromEnvironment } from './path-guard.js';
import { startServer } from './server.js';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
let home = '';
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'local-setup-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
const fresh = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  AGENTBROWSER_PROFILE: 'local',
  [process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_STATE_HOME']: home,
  ...more,
});
const folderIn = () => localFolder(fresh()) ?? '';
const posix = process.platform !== 'win32';

describe('the first start with the local profile', () => {
  it('makes two different keys that only their owner can read, and keeps them', async () => {
    const env = fresh();
    const setup = await localSetup(env);
    const agent = await readFile(setup?.agentKeyFile ?? '', 'utf8');
    const operator = await readFile(setup?.operatorKeyFile ?? '', 'utf8');
    expect(agent).toMatch(/^[0-9a-f]{64}$/);
    expect(operator).toMatch(/^[0-9a-f]{64}:local\n$/);
    expect(operator).not.toContain(agent);
    expect(env).toMatchObject({
      AGENTBROWSER_API_KEYS: `${agent}:local`,
      AGENTBROWSER_OPERATOR_KEYS_FILE: setup?.operatorKeyFile,
      AGENTBROWSER_GRANTS_FILE: join(folderIn(), 'grants'),
    });
    if (posix)
      for (const path of [folderIn(), setup?.agentKeyFile, setup?.operatorKeyFile])
        expect((await stat(path ?? '')).mode & 0o077, path).toBe(0);
    const again = fresh();
    await localSetup(again);
    expect(again).toEqual(env);
    // An agent may upload files. Never these.
    expect(protectedPathsFromEnvironment(fresh())).toContain(folderIn());
  });

  it('leaves everything alone without the profile, or when anything is set already', async () => {
    for (const env of [
      fresh({ AGENTBROWSER_PROFILE: undefined }),
      fresh({ AGENTBROWSER_API_KEYS: 'k:acme' }),
      fresh({ AGENTBROWSER_OPERATOR_KEYS_FILE: '/x' }),
      fresh({ AGENTBROWSER_GRANTS_FILE: '/x' }),
    ]) {
      const before = { ...env };
      expect(await localSetup(env)).toBeUndefined();
      expect(env).toEqual(before);
    }
    await expect(stat(folderIn())).rejects.toThrow('ENOENT');
  });

  it.runIf(posix)('refuses keys that others can read, links and damaged files', async () => {
    const setup = await localSetup(fresh());
    const path = setup?.agentKeyFile ?? '';
    await chmod(path, 0o644);
    await expect(localSetup(fresh())).rejects.toThrow('could read');
    await chmod(path, 0o600);
    await writeFile(path, 'short');
    await expect(localSetup(fresh())).rejects.toThrow('damaged');
    await rm(path);
    await writeFile(join(home, 'elsewhere'), 'a'.repeat(64), { mode: 0o600 });
    await symlink(join(home, 'elsewhere'), path);
    await expect(localSetup(fresh())).rejects.toThrow('must be a regular file');
    await rm(path);
    await chmod(folderIn(), 0o755);
    await expect(localSetup(fresh())).rejects.toThrow('chmod 700');
  });

  it.runIf(posix)('refuses a folder that someone else could replace', async () => {
    await localSetup(fresh());
    await chmod(join(home, 'agentbrowser'), 0o707);
    await expect(localSetup(fresh())).rejects.toThrow('can change');
    await chmod(join(home, 'agentbrowser'), 0o700);
    await rename(folderIn(), join(home, 'moved'));
    await symlink(join(home, 'moved'), folderIn());
    await expect(localSetup(fresh())).rejects.toThrow();
    await rm(folderIn());
    await rename(join(home, 'moved'), folderIn());
    const me = process.getuid?.() ?? 0;
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(me + 1);
    await expect(localSetup(fresh())).rejects.toThrow(`${folderIn()} belongs to another user`);
    getuid.mockReturnValueOnce(me);
    await expect(localSetup(fresh())).rejects.toThrow('agent.key belongs to another user');
  });

  it('needs to know where the user keeps state, and never guesses', async () => {
    const unknown = { XDG_STATE_HOME: '', HOME: 'relative', LOCALAPPDATA: undefined };
    await expect(localSetup(fresh(unknown))).rejects.toThrow('absolute path');
    expect(await localSetup(fresh({ AGENTBROWSER_HOSTED: 'true' }))).toBeUndefined();
  });

  it('gives starts at the same moment the same keys', async () => {
    const starts = Array.from({ length: 8 }, () => fresh());
    await Promise.all(starts.map((env) => localSetup(env)));
    for (const env of starts) expect(env).toEqual(starts[0]);
  });

  it('starts a server and prints where the keys are, not the keys', async () => {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ...fresh(),
        HOME: home,
        PORT: String(port),
        AGENTBROWSER_SKIP_ENGINE_PREFLIGHT: '1',
      },
    });
    const exit = once(child, 'exit');
    let printed = '';
    child.stdout.on('data', (chunk) => {
      printed += chunk;
    });
    child.stderr.on('data', (chunk) => {
      printed += chunk;
    });
    try {
      await expect.poll(() => printed, { timeout: 30_000 }).toContain('Server listening');
      const folder = folderIn();
      const agentKey = await readFile(join(folder, 'agent.key'), 'utf8');
      const operatorKey =
        (await readFile(join(folder, 'operator.key'), 'utf8')).split(':')[0] ?? '';
      expect(printed).toContain(join(folder, 'operator.key'));
      for (const key of [agentKey, operatorKey]) expect(printed).not.toContain(key);
      if (posix) expect(readApiKeyFile(join(folder, 'agent.key'))).toBe(agentKey);
    } finally {
      child.kill();
      await exit;
    }
  }, 60_000);

  it('gives the two keys different rights', async () => {
    const env = fresh();
    await localSetup(env);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const app = await startServer({ engine: new FakeEngine(), port: 0 });
    try {
      const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      const key = async (name: string) =>
        (await readFile(join(folderIn(), name), 'utf8')).slice(0, 64);
      const agent = new AgentBrowserClient({ baseUrl, apiKey: await key('agent.key') });
      const operator = new AgentBrowserClient({ baseUrl, apiKey: await key('operator.key') });
      const { sessionId } = await agent.sessions.create({});
      const open = () => agent.sessions.createPage(sessionId, { url: 'http://localhost:3000/' });
      const error = await open().catch((error) => error);
      expect(error.code).toBe('APPROVAL_REQUIRED');
      const id = error.details.requestId;
      await expect(agent.grants.decide(id, { decision: 'approve' })).rejects.toThrow();
      await operator.grants.decide(id, { decision: 'approve' });
      await open();
    } finally {
      await app.close();
    }
  });
});
