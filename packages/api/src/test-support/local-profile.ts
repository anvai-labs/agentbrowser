/** A real server and browser with the `local` profile, for each test, and sites on this machine. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, vi } from 'vitest';
import { AgentBrowserClient } from '../../../sdk-typescript/src/client.js';
import { type ServerOptions, startServer } from '../server.js';

const AGENT = 'api-key-aaaaaaaaaaaa';
export const OPERATOR = 'operator-key-aaaaaaaaaa';

export interface LocalProfile {
  dir: string;
  app: FastifyInstance;
  agent: AgentBrowserClient;
  operator: AgentBrowserClient;
  /** Starts the server again, with other options. */
  start: (options?: ServerOptions) => Promise<void>;
}

export function useLocalProfile() {
  const local = {} as LocalProfile;
  const sites: Server[] = [];
  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'local-profile-'));
    local.dir = dir;
    await writeFile(join(dir, 'keys'), `${OPERATOR}:acme\n`, { mode: 0o600 });
    vi.stubEnv('AGENTBROWSER_API_KEYS', `${AGENT}:acme`);
    vi.stubEnv('AGENTBROWSER_OPERATOR_KEYS_FILE', join(dir, 'keys'));
    vi.stubEnv('AGENTBROWSER_GRANTS_FILE', join(dir, 'grants'));
    vi.stubEnv('AGENTBROWSER_UPLOAD_ROOTS', dir);
    vi.stubEnv('AGENTBROWSER_PROFILE', 'local');
    local.start = async (options = {}) => {
      await local.app?.close();
      local.app = await startServer({
        engine: new PlaywrightChromiumEngine(),
        port: 0,
        ...options,
      });
      const baseUrl = `http://127.0.0.1:${(local.app.server.address() as AddressInfo).port}`;
      local.agent = new AgentBrowserClient({ baseUrl, apiKey: AGENT });
      local.operator = new AgentBrowserClient({ baseUrl, apiKey: OPERATOR });
    };
    await local.start();
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await local.app?.close();
    for (const server of sites.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
    await rm(local.dir, { recursive: true, force: true });
  }, 60_000);

  /** A direct download tries only the first address of a name, so sites listen on that one. */
  const serve = async (answer: RequestListener) => {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    sites.push(server);
    const { port } = server.address() as AddressInfo;
    return { port, url: `http://localhost:${port}` };
  };
  return { local, serve };
}

export const refused = (run: Promise<unknown>) =>
  run.then(
    () => ({ code: 'reached' }) as { code: string; details?: Record<string, string> },
    (error) => error as { code: string; details?: Record<string, string> }
  );
