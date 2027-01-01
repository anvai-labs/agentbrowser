import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { AgentBrowserClient } from '@agentbrowser/sdk-typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTools } from '../../mcp-server/src/mcp-server.js';
import { buildServer } from './server.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it('tells an agent the rule behind a blocked redirect, page and download', async () => {
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  const site = createServer((_request, response) =>
    response.writeHead(302, { location: 'http://10.0.0.5/private-path' }).end()
  );
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => site.close(resolve)));
  const server = await buildServer({ engine: new PlaywrightChromiumEngine() });
  cleanups.push(async () => server.close());
  const baseUrl = await server.listen({ port: 0, host: '127.0.0.1' });
  const tools = buildTools(new AgentBrowserClient({ baseUrl }));
  const call = async (name: string, args: object) =>
    (await tools.find((tool) => tool.name === name)?.handler({ ...args })) as never;
  const { sessionId, pageId }: { sessionId: string; pageId: string } = await call(
    'session_create',
    { tenantId: 'local', allowDownloads: true }
  );
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

  const blocked = await call('navigate', { sessionId, pageId, url });
  expect(blocked).toMatchObject({
    status: 'blocked',
    reason: 'egress_policy',
    rule: 'blockPrivateIPs',
    remedy: expect.stringContaining('request.private'),
  });
  expect(JSON.stringify(blocked)).not.toContain('10.0.0.5');
  const rule = { code: 'POLICY_DENIED', details: { rule: 'blockPrivateIPs' } };
  await expect(call('page_create', { sessionId, url })).rejects.toMatchObject(rule);
  for (const from of [url, 'http://10.0.0.5/'])
    await expect(call('download', { sessionId, pageId, url: from })).rejects.toMatchObject(rule);
});
