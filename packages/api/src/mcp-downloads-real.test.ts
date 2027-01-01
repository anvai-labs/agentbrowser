import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

it('lets an MCP agent click a download link, find the file and collect it', async () => {
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  const inbox = await realpath(await mkdtemp(join(tmpdir(), 'ab-inbox-')));
  cleanups.push(() => rm(inbox, { recursive: true, force: true }));
  vi.stubEnv('AGENTBROWSER_DOWNLOAD_ROOTS', inbox);
  let requests = 0;
  const site = createServer((request, response) => {
    if (request.url === '/report') {
      requests++;
      response.setHeader('content-disposition', `attachment; filename="${'r'.repeat(6000)}"`);
      response.end('a,b\n1,2\n');
    } else response.setHeader('content-type', 'text/html').end('<a href="/report">Get report</a>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => site.close(resolve)));
  const inspect = vi.fn(async () => ({ verdict: 'clean' as const }));
  const server = await buildServer({
    engine: new PlaywrightChromiumEngine(),
    downloadInspectors: [{ name: 'test', inspect }],
  });
  cleanups.push(async () => server.close());
  const baseUrl = await server.listen({ port: 0, host: '127.0.0.1' });
  const tools = buildTools(new AgentBrowserClient({ baseUrl }));
  const call = async (name: string, args: object) =>
    (await tools.find((tool) => tool.name === name)?.handler({ ...args })) as never;

  const session: { sessionId: string; pageId: string } = await call('session_create', {
    tenantId: 'local',
    allowDownloads: true,
  });
  const page = { sessionId: session.sessionId, pageId: session.pageId };
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  await call('navigate', { ...page, url });
  const { elements }: { elements: { ref: string; name: string }[] } = await call('observe', page);
  const link = elements.find(({ name }) => name === 'Get report');
  await call('act', { ...page, action: 'click', target: { ref: link?.ref } });

  const downloadId = await vi.waitFor(
    async () => {
      const { events }: { events: { data: { downloadId: string } }[] } = await call(
        'events_replay',
        { sessionId: page.sessionId, type: 'download.finished' }
      );
      expect(events).toHaveLength(1);
      return events[0]?.data.downloadId;
    },
    { timeout: 10_000 }
  );
  const file: { artifactId: string } = await call('download_collect', {
    ...page,
    downloadId,
    saveTo: inbox,
  });
  expect(file).toMatchObject({ filename: 'r'.repeat(255), scan: 'clean', sizeBytes: 8 });
  const { content }: { content: string } = await call('artifact', {
    sessionId: page.sessionId,
    artifactId: file.artifactId,
    inline: true,
  });
  expect(Buffer.from(content, 'base64').toString()).toBe('a,b\n1,2\n');

  expect(file).toMatchObject({ savedPath: join(inbox, 'r'.repeat(200)) });

  const direct = await call('download', { ...page, url: `${url}/report`, filename: 'r.csv' });
  expect(direct).toMatchObject({ filename: 'r.csv', scan: 'clean', sizeBytes: 8 });
  expect(direct).toMatchObject({ contentType: 'text/csv' });
  expect(direct).not.toHaveProperty('warnings');
  const posing = await call('download', { ...page, url: `${url}/report`, filename: 'r.pdf' });
  expect(posing).toMatchObject({ warnings: [expect.stringContaining('does not match')] });
  expect(inspect).toHaveBeenCalledTimes(3);

  const saving = (saveTo: string) =>
    call('download', { ...page, url: `${url}/report`, filename: '../r.csv', saveTo });
  for (const copy of ['_r.csv', '_r (1).csv']) {
    expect(await saving(inbox)).toMatchObject({ savedPath: join(inbox, copy) });
    expect(await readFile(join(inbox, copy), 'utf8')).toBe('a,b\n1,2\n');
  }
  const before = requests;
  await expect(saving(tmpdir())).rejects.toMatchObject({
    code: 'POLICY_DENIED',
    details: { rule: 'operator.download-roots' },
  });
  expect(requests).toBe(before);
  inspect.mockResolvedValueOnce({ verdict: 'infected' } as never);
  await expect(saving(inbox)).rejects.toMatchObject({ code: 'DOWNLOAD_BLOCKED' });
  expect(await readdir(inbox)).toHaveLength(3);
});
