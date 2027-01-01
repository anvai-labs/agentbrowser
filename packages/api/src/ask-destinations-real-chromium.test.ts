/** ADR-036, the case it was written for: an agent needs the operator's own dev server. */
import type { AddressInfo } from 'node:net';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { expect, it, vi } from 'vitest';
import { startServer } from './server.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

/** A site on this machine that counts its visits. */
async function site(body = 'hello') {
  const seen: string[] = [];
  const { port, url } = await serve((request, response) => {
    seen.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' });
    response.end(body);
  });
  return { seen, port, url: `${url}/` };
}

it('reaches a local site only after the operator allows that one port', async () => {
  const database = await site('secret');
  const dev = await site(
    `<title>dev</title><script>if (location.pathname === '/')
      Promise.allSettled(['/own', 'http://localhost:${database.port}/from-page'].map((url) => fetch(url)))
        .then(() => { document.title = 'done'; })</script>`
  );
  const { sessionId } = await local.agent.sessions.create({});
  const { pageId } = await local.agent.sessions.createPage(sessionId, {});
  const open = (url: string) => local.agent.sessions.navigate(sessionId, pageId, { url });

  const asked = await refused(open(dev.url));
  expect(asked.code).toBe('APPROVAL_REQUIRED');
  expect(dev.seen).toEqual([]);
  const id = asked.details?.requestId ?? '';
  expect((await local.operator.grants.requests())[0]).toMatchObject({
    id,
    summary: {
      facts: `connect to localhost:${dev.port}, on this machine, from any page`,
    },
  });
  const { grant } = await local.operator.grants.decide(id, { decision: 'approve' });
  expect(grant?.reach).toBe('session');

  await open(dev.url);
  // A session with an engagement scope keeps to its rules, whatever is allowed elsewhere.
  const scoped = await local.agent.sessions.create({
    policy: { scope: { allowedHosts: ['localhost'] } },
  });
  const page = await local.agent.sessions.createPage(scoped.sessionId, {});
  await local.agent.sessions
    .navigate(scoped.sessionId, page.pageId, { url: dev.url })
    .catch(() => undefined);
  expect((await local.operator.grants.requests()).map((request) => request.id)).toEqual([id]);

  await expect
    .poll(async () => (await local.agent.sessions.observe(sessionId, pageId)).title, {
      timeout: 10_000,
    })
    .toBe('done');
  expect(dev.seen).toEqual(['/', '/own']);
  // A page cannot make the operator a question, however often it tries.
  expect(database.seen).toEqual([]);
  expect((await local.operator.grants.requests()).map((request) => request.id)).toEqual([id]);

  await local.operator.grants.revoke(grant?.id ?? '');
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
  const { sessionId } = await local.agent.sessions.create({});
  const asked = await refused(local.agent.sessions.createPage(sessionId, { url: dev.url }));
  expect(asked.code).toBe('APPROVAL_REQUIRED');
  await local.operator.grants.decide(asked.details?.requestId ?? '', { decision: 'approve' });
  await local.agent.sessions.createPage(sessionId, { url: dev.url });
  expect(dev.seen).toContain('/');
  const own = (local.app.server.address() as AddressInfo).port;
  const self = await refused(
    local.agent.sessions.createPage(sessionId, { url: `http://localhost:${own}/operator` })
  );
  expect(self.code).toBe('POLICY_DENIED');
}, 60_000);
