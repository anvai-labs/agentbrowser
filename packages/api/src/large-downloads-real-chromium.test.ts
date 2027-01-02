/** Files that are too large for memory: fetched, scanned and saved on disk, with and without the gateway. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { AgentBrowserClient } from '@agentbrowser/sdk-typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DownloadInspector, DownloadVerdict } from './download-inspection.js';
import { startServer } from './server.js';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const MB = 1024 * 1024;
const PIECE = Buffer.alloc(MB, 'large ');
let site: Server;
let inbox: string;
let server: Awaited<ReturnType<typeof startServer>>;
let client: AgentBrowserClient;
let verdict: DownloadVerdict;
let scanned: { size: number; sha256: string }[];

const scanner: DownloadInspector = {
  name: 'test',
  inspect: async ({ content }) => {
    const hash = createHash('sha256');
    let size = 0;
    for await (const piece of content.read()) {
      hash.update(piece);
      size += piece.length;
    }
    scanned.push({ size, sha256: hash.digest('hex') });
    return verdict;
  },
};

beforeEach(async () => {
  verdict = { verdict: 'clean' };
  scanned = [];
  inbox = await realpath(await mkdtemp(join(tmpdir(), 'ab-inbox-')));
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  vi.stubEnv('AGENTBROWSER_DOWNLOAD_ROOTS', inbox);
  vi.stubEnv('AGENTBROWSER_MAX_DOWNLOAD_BYTES', String(200 * MB));
  site = createServer(async (request, response) => {
    const size = Number(/^\/(\d+)$/.exec(request.url ?? '')?.[1]);
    if (!size) {
      response.setHeader('content-type', 'text/html');
      response.end('<a href="/120">large</a> <a href="/2">small</a>');
      return;
    }
    response.setMaxListeners(0);
    response.setHeader('content-disposition', `attachment; filename="${size}.bin"`);
    for (let piece = 0; piece < size && !response.destroyed; piece++)
      if (!response.write(PIECE))
        await new Promise<void>((resolve) => {
          response.once('drain', resolve);
          response.once('close', resolve);
        });
    response.end();
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await server?.close();
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
  await rm(inbox, { recursive: true, force: true });
});

const address = (of: Server) => `http://127.0.0.1:${(of.address() as AddressInfo).port}`;
async function open() {
  server = await startServer({
    engine: new PlaywrightChromiumEngine({
      egressProxy: process.env.AGENTBROWSER_EGRESS_GATEWAY === 'on',
    }),
    port: 0,
    downloadInspectors: [scanner],
  });
  client = new AgentBrowserClient({ baseUrl: address(server.server) });
  return session();
}

async function session() {
  const { sessionId } = await client.sessions.create({
    tenantId: 'local',
    policy: { allowDownloads: true },
  } as never);
  const { pageId } = await client.sessions.createPage(sessionId);
  await client.sessions.navigate(sessionId, pageId, { url: address(site) });
  const click = async (name: string) => {
    const { elements } = await client.sessions.observe(sessionId, pageId, {});
    const ref = elements.find((element) => element.name === name)?.ref;
    await client.sessions.executeAction(sessionId, pageId, {
      action: 'click',
      target: { ref },
    } as never);
  };
  /** Collects as soon as the browser is done with the file. */
  const collect = (name: string, options?: { saveTo: string }) =>
    vi.waitFor(
      async () => {
        const result = await client.sessions
          .collectDownload(sessionId, pageId, name, options)
          .catch((error) => error);
        if (result.code === 'NOT_FOUND') throw result;
        return result;
      },
      { timeout: 20_000 }
    );
  return { sessionId, pageId, click, collect };
}

it('saves a large file that a page downloaded through the gateway', async () => {
  vi.stubEnv('AGENTBROWSER_EGRESS_GATEWAY', 'on');
  const { sessionId, click, collect } = await open();
  await click('large');
  // Too large for an artifact: nothing is lost by asking without a folder first.
  expect(await collect('120.bin')).toMatchObject({
    code: 'DOWNLOAD_BLOCKED',
    details: { rule: 'download.needs-folder' },
  });
  expect(scanned).toEqual([]);
  const before = process.memoryUsage().rss;
  const saved = await collect('120.bin', { saveTo: inbox });
  expect(process.memoryUsage().rss - before).toBeLessThan(90 * MB);
  expect(saved).toMatchObject({
    sizeBytes: 120 * MB,
    savedOnly: true,
    savedPath: join(inbox, '120.bin'),
    scan: 'clean',
  });
  expect((await stat(saved.savedPath)).size).toBe(120 * MB);
  expect(scanned).toEqual([{ size: 120 * MB, sha256: expect.any(String) }]);
  await expect(client.sessions.artifact(sessionId, saved.artifactId)).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: expect.stringContaining('folder'),
  });
}, 60_000);

it('saves a large file by address', async () => {
  const { sessionId, pageId } = await open();
  const url = `${address(site)}/120`;
  const saved = await client.sessions.download(sessionId, pageId, { url, saveTo: inbox });
  expect(saved).toMatchObject({ sizeBytes: 120 * MB, savedOnly: true, scan: 'clean' });
  await expect(client.sessions.download(sessionId, pageId, { url })).rejects.toMatchObject({
    details: { rule: 'download.needs-folder' },
  });
  expect(await readdir(inbox)).toEqual(['120']);
}, 60_000);

it('keeps nothing of a large file that the scanner refuses', async () => {
  vi.stubEnv('AGENTBROWSER_EGRESS_GATEWAY', 'on');
  verdict = { verdict: 'infected', signature: 'Test.Threat' };
  const { click, collect } = await open();
  await click('large');
  expect(await collect('120.bin', { saveTo: inbox })).toMatchObject({
    details: { rule: 'download.infected' },
  });
  expect(await readdir(inbox)).toEqual([]);
}, 60_000);

it('still gives small files as artifacts', async () => {
  vi.stubEnv('AGENTBROWSER_EGRESS_GATEWAY', 'on');
  const { sessionId, click, collect } = await open();
  await click('small');
  const stored = await collect('2.bin');
  expect(stored).not.toHaveProperty('savedOnly');
  const { contentBase64 } = await client.sessions.artifact(sessionId, stored.artifactId);
  expect(Buffer.from(contentBase64 ?? '', 'base64')).toHaveLength(2 * MB);
}, 60_000);

it('leaves no file behind when the session ends while it is saved', async () => {
  const { sessionId, pageId } = await open();
  const ended = vi.fn(async () => {
    await client.sessions.close(sessionId);
    return { verdict: 'clean' as const };
  });
  vi.spyOn(scanner, 'inspect').mockImplementation(ended);
  const url = `${address(site)}/120`;
  await expect(
    client.sessions.download(sessionId, pageId, { url, saveTo: inbox })
  ).rejects.toBeDefined();
  expect(ended).toHaveBeenCalled();
  await vi.waitFor(async () => expect(await readdir(inbox)).toEqual([]));
}, 60_000);

it('limits how many large files one session fetches at once', async () => {
  const { sessionId, pageId } = await open();
  const url = `${address(site)}/120`;
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      client.sessions.download(sessionId, pageId, { url, saveTo: inbox })
    )
  );
  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
  const refused = results.find(({ status }) => status === 'rejected') as PromiseRejectedResult;
  expect(refused.reason).toMatchObject({ code: 'QUOTA_EXCEEDED' });
}, 60_000);

it('works in the service as it is started', async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot,
      PORT: String(port),
      HOST: '127.0.0.1',
      AGENTBROWSER_ALLOW_LOOPBACK: '1',
      AGENTBROWSER_EGRESS_GATEWAY: 'on',
      AGENTBROWSER_DOWNLOAD_ROOTS: inbox,
      AGENTBROWSER_MAX_DOWNLOAD_BYTES: String(200 * MB),
    },
  });
  const exit = once(child, 'exit');
  let printed = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => {
      printed += data;
    });
  try {
    await expect.poll(() => printed, { timeout: 30_000 }).toContain('Server listening');
    expect(printed).not.toContain('pages cannot download');
    client = new AgentBrowserClient({ baseUrl: `http://127.0.0.1:${port}` });
    const { sessionId, click, collect } = await session();
    expect(await client.sessions.get(sessionId)).toMatchObject({ egressEnforcement: 'gateway' });
    await click('large');
    expect(await collect('120.bin', { saveTo: inbox })).toMatchObject({ savedOnly: true });
  } finally {
    child.kill();
    await exit;
  }
}, 90_000);
