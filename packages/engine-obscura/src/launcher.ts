/**
 * Starts `obscura serve` and hands back where to control it.
 *
 * Obscura picks the port itself and writes it to a file in a folder of ours, once it owns it. What
 * it prints comes earlier, and a port chosen here could be taken by another program first.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { childEnvironment } from '@agentbrowser/engine';

export interface ObscuraLaunchOptions {
  /** Path to the obscura binary (default: resolve via fetch script cache). */
  binary?: string;
  /** Proxy for everything, with its credentials. Not an argument, which other users could read. */
  proxy?: string;
  /** Extra CLI args (e.g. --workers 2). */
  args?: string[];
  /** Startup wait ceiling (default 15s). */
  readyTimeoutMs?: number;
}

export interface ObscuraServer {
  /** CDP WebSocket endpoint, on loopback. */
  wsEndpoint: string;
  port: number;
  /** What the endpoint wants to see; without it nobody controls this browser. */
  headers: Record<string, string>;
  /** The child process handle. */
  process: ChildProcess;
  /** Resolves when the process is gone, for whatever reason. */
  exited: Promise<void>;
  /** Kill the process and wait until it is gone. */
  stop(): Promise<void>;
}

/** Its own settings in our environment would change what was tested. */
const environment = (own: Record<string, string>) => ({
  ...Object.fromEntries(
    Object.entries(childEnvironment()).filter(([name]) => !/^OBSCURA_/i.test(name))
  ),
  ...own,
});

/** The port, once `pid` itself says that it has it. */
async function portOf(file: string, pid: number | undefined): Promise<number | undefined> {
  const text = await readFile(file, 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  const ready = JSON.parse(text) as { pid?: unknown; port?: unknown };
  if (ready.pid !== pid || !Number.isInteger(ready.port))
    throw new Error('Obscura reported something unexpected at its start');
  return ready.port as number;
}

export async function startObscura(options: ObscuraLaunchOptions = {}): Promise<ObscuraServer> {
  const binary = options.binary ?? resolveDefaultBinary();
  if (!existsSync(binary)) {
    throw new Error(
      `Obscura binary not found at ${binary}. Run 'node scripts/fetch.mjs' or set OBSCURA_BIN.`
    );
  }
  const token = randomBytes(32).toString('hex');
  const folder = await mkdtemp(join(tmpdir(), 'agentbrowser-obscura-'));
  const file = join(folder, 'ready');
  try {
    // Pages can make it log without end, and nobody reads that.
    const child = spawn(
      binary,
      ['serve', '--port', '0', '--ready-file', file, ...(options.args ?? [])],
      {
        stdio: 'ignore',
        env: environment({
          OBSCURA_CDP_TOKEN: token,
          ...(options.proxy !== undefined ? { OBSCURA_PROXY: options.proxy } : {}),
        }),
      }
    );
    let gone = false;
    const kill = () => void child.kill('SIGKILL');
    const exited = new Promise<void>((resolve) => {
      const end = () => {
        gone = true;
        process.removeListener('exit', kill);
        resolve();
      };
      child.once('exit', end);
      child.on('error', () => {
        if (child.pid === undefined) end();
      });
    });
    process.once('exit', kill);
    // At once: a page can keep it from answering, and it has nothing to save.
    const stop = async () => {
      if (!gone) kill();
      await exited;
    };
    try {
      const deadline = Date.now() + (options.readyTimeoutMs ?? 15_000);
      while (Date.now() < deadline && !gone) {
        const port = await portOf(file, child.pid);
        if (port !== undefined && !gone)
          return {
            wsEndpoint: `ws://127.0.0.1:${port}/devtools/browser`,
            port,
            headers: { Authorization: `Bearer ${token}` },
            process: child,
            exited,
            stop,
          };
        await delay(10);
      }
      throw new Error(
        gone
          ? `Obscura ended while starting (${child.exitCode ?? child.signalCode})`
          : 'Obscura did not start in time'
      );
    } catch (error) {
      await stop();
      throw error;
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Locate the binary in the fetch-script cache layout. */
function resolveDefaultBinary(): string {
  const override = process.env.OBSCURA_BIN;
  if (override !== undefined && override !== '') {
    return override;
  }
  // .cache/obscura/<version>/obscura relative to the repo root (three
  // levels up from this package's dist/).
  const version = process.env.OBSCURA_VERSION ?? 'v0.3.0';
  const binName = process.platform === 'win32' ? 'obscura.exe' : 'obscura';
  return new URL(`../../../.cache/obscura/${version}/${binName}`, import.meta.url).pathname;
}
