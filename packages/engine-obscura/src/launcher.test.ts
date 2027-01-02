import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startObscura } from './launcher.js';

/** Stands in for Obscura: `$5` is where it has to report. */
const program = async (script: string) => {
  const path = join(folder, 'program');
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  return path;
};
let folder = '';
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'launcher-'));
  vi.stubEnv('TMPDIR', folder);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('starting Obscura', () => {
  it('believes only the process that it started', async () => {
    const binary = await program(`echo '{"pid":1,"port":5}' > "$5"; exec sleep 30`);
    await expect(startObscura({ binary })).rejects.toThrow('unexpected');
  });

  it('ends one that does not get ready, and leaves nothing', async () => {
    const binary = await program(`trap '' TERM; echo $$ > ${join(folder, 'pid')}; exec sleep 30`);
    await expect(startObscura({ binary, readyTimeoutMs: 500 })).rejects.toThrow('in time');
    const pid = Number(await readFile(join(folder, 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await readdir(folder)).sort()).toEqual(['pid', 'program']);
  });

  it('reports one that dies, or cannot run', async () => {
    await expect(startObscura({ binary: await program('exit 3') })).rejects.toThrow('starting (3)');
    await expect(startObscura({ binary: await program('kill -9 $$') })).rejects.toThrow('SIGKILL');
    await writeFile(join(folder, 'text'), 'x');
    await expect(startObscura({ binary: join(folder, 'text') })).rejects.toThrow('starting');
  });

  it('passes on none of our settings, and its password where only it can see it', async () => {
    vi.stubEnv('OBSCURA_STEALTH', '1');
    vi.stubEnv('AGENTBROWSER_API_KEYS', 'secret');
    const seen = join(folder, 'seen');
    const binary = await program(
      `env > ${seen}; echo "$@" >> ${seen}.args; printf '{"pid":%s,"port":5}' $$ > "$5"; exec sleep 30`
    );
    const server = await startObscura({ binary, proxy: 'http://u:p@127.0.0.1:1' });
    const names = (await readFile(seen, 'utf8')).match(/^(?:OBSCURA|AGENTBROWSER)_\w+/gm);
    expect(names?.sort()).toEqual(['OBSCURA_CDP_TOKEN', 'OBSCURA_PROXY']);
    expect(await readFile(`${seen}.args`, 'utf8')).not.toContain('u:p');
    expect(server).toMatchObject({ port: 5 });
    process.kill(server.process.pid as number, 'SIGKILL');
    await server.exited;
    await server.stop();
  });
});
