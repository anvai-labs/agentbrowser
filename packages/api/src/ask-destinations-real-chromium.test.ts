/** ADR-036, the case it was written for: an agent needs the operator's own dev server. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentBrowserClient } from '../../sdk-typescript/src/client.js';
import { startServer } from './server.js';

const AGENT = 'api-key-aaaaaaaaaaaa';
const OPERATOR = 'operator-key-aaaaaaaaaa';
let dir = '';
let app: FastifyInstance;
let agent: AgentBrowserClient;
let operator: AgentBrowserClient;
const sites: Server[] = [];

/** A site on this machine that counts its visits. */
async function site(body = 'hello') {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  sites.push(server);
  const { port } = server.address() as AddressInfo;
  return { seen, port, url: `http://localhost:${port}/` };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ask-destinations-'));
  await writeFile(join(dir, 'keys'), `${OPERATOR}:acme\n`, { mode: 0o600 });
  vi.stubEnv('AGENTBROWSER_API_KEYS', `${AGENT}:acme`);
  vi.stubEnv('AGENTBROWSER_OPERATOR_KEYS_FILE', join(dir, 'keys'));
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', join(dir, 'grants'));
  vi.stubEnv('AGENTBROWSER_PROFILE', 'local');
  app = await startServer({ engine: new PlaywrightChromiumEngine(), port: 0 });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  agent = new AgentBrowserClient({ baseUrl, apiKey: AGENT });
  operator = new AgentBrowserClient({ baseUrl, apiKey: OPERATOR });
}, 60_000);
afterEach(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  for (const server of sites.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await rm(dir, { recursive: true, force: true });
}, 60_000);

const refused = (run: Promise<unknown>) =>
  run.then(
    () => ({ code: 'reached' }) as { code: string; details?: Record<string, string> },
    (error) => error as { code: string; details?: Record<string, string> }
  );

it('reaches a local site only after the operator allows that one port', async () => {
  const database = await site('secret');
  const dev = await site(
    `<title>dev</title><script>if (location.pathname === '/')
      Promise.allSettled(['/own', 'http://localhost:${database.port}/from-page'].map((url) => fetch(url)))
        .then(() => { document.title = 'done'; })</script>`
  );
  const { sessionId } = await agent.sessions.create({});
  const { pageId } = await agent.sessions.createPage(sessionId, {});
  const open = (url: string) => agent.sessions.navigate(sessionId, pageId, { url });

  const asked = await refused(open(dev.url));
  expect(asked.code).toBe('APPROVAL_REQUIRED');
  expect(dev.seen).toEqual([]);
  const id = asked.details?.requestId ?? '';
  expect((await operator.grants.requests())[0]).toMatchObject({
    id,
    summary: {
      facts: `connect to localhost:${dev.port}, on this machine, from any page`,
    },
  });
  const { grant } = await operator.grants.decide(id, { decision: 'approve' });
  expect(grant?.reach).toBe('session');

  await open(dev.url);
  // A session with an engagement scope keeps to its rules, whatever is allowed elsewhere.
  const scoped = await agent.sessions.create({
    policy: { scope: { allowedHosts: ['localhost'] } },
  });
  const page = await agent.sessions.createPage(scoped.sessionId, {});
  await agent.sessions
    .navigate(scoped.sessionId, page.pageId, { url: dev.url })
    .catch(() => undefined);
  expect((await operator.grants.requests()).map((request) => request.id)).toEqual([id]);

  await expect
    .poll(async () => (await agent.sessions.observe(sessionId, pageId)).title, { timeout: 10_000 })
    .toBe('done');
  expect(dev.seen).toEqual(['/', '/own']);
  // A page cannot make the operator a question, however often it tries.
  expect(database.seen).toEqual([]);
  expect((await operator.grants.requests()).map((request) => request.id)).toEqual([id]);

  await operator.grants.revoke(grant?.id ?? '');
  const visits = dev.seen.length;
  expect((await refused(open(dev.url))).code).toBe('APPROVAL_REQUIRED');
  expect(dev.seen).toHaveLength(visits);
}, 60_000);

it('needs somewhere to ask, and knows its profiles', async () => {
  const start = () => startServer({ engine: new PlaywrightChromiumEngine(), port: 0 });
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', '');
  await expect(start()).rejects.toThrow('requires AGENTBROWSER_GRANTS_FILE');
  vi.stubEnv('AGENTBROWSER_PROFILE', 'Local');
  await expect(start()).rejects.toThrow("must be 'local'");
}, 60_000);

it('a new page can ask, and its own port is never offered', async () => {
  const dev = await site();
  const { sessionId } = await agent.sessions.create({});
  const asked = await refused(agent.sessions.createPage(sessionId, { url: dev.url }));
  expect(asked.code).toBe('APPROVAL_REQUIRED');
  await operator.grants.decide(asked.details?.requestId ?? '', { decision: 'approve' });
  await agent.sessions.createPage(sessionId, { url: dev.url });
  expect(dev.seen).toContain('/');
  const own = (app.server.address() as AddressInfo).port;
  const self = await refused(
    agent.sessions.createPage(sessionId, { url: `http://localhost:${own}/operator` })
  );
  expect(self.code).toBe('POLICY_DENIED');
}, 60_000);
