/**
 * What network policy can rely on with Obscura, checked against the pinned
 * release. Tests named `guard:` pin a gap: when upstream closes it, the test
 * fails and the docs and this engine's limits should be reviewed.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createObscuraEngine, type ObscuraEngine } from './engine.js';
import { type ObscuraServer, startObscura } from './launcher.js';
import { resolveBinary } from './test-support/binary.js';

const binary = resolveBinary();
const suite = binary !== undefined ? describe : describe.skip;
// Obscura refuses private addresses by itself; the fixtures live on loopback.
const args = ['--allow-private-network'];
const settle = (ms = 1000) => new Promise((resolve) => setTimeout(resolve, ms));

const hits: string[] = [];
const proxied: string[] = [];
const site = http.createServer((request, response) => {
  const path = request.url ?? '/';
  hits.push(path);
  if (path === '/redirect') {
    response.writeHead(302, { location: '/denied' }).end();
    return;
  }
  const type = path.endsWith('.css')
    ? 'text/css'
    : path.endsWith('js')
      ? 'text/javascript'
      : 'text/html';
  response.writeHead(200, { 'content-type': type });
  response.end(
    path === '/rich'
      ? `<title>rich</title><link rel=stylesheet href=/a.css><script src=/b.js></script>
         <script type=module src=/c.mjs></script><img src=/d.png><iframe src=/e></iframe>
         <script>fetch('/f.txt'); new Worker('/g.js'); new WebSocket('ws://' + location.host + '/ws');</script>`
      : ''
  );
});
site.on('upgrade', (request, socket) => {
  hits.push(`upgrade ${request.url}`);
  socket.destroy();
});
const proxy = http.createServer((request, response) => {
  const url = new URL(request.url ?? '');
  proxied.push(url.pathname);
  const { method, headers } = request;
  http
    .request(url, { method, headers }, (upstream) => {
      response.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(response);
    })
    .on('error', () => response.destroy())
    .end();
});
const listen = (server: http.Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    );
  });

suite('Obscura egress', () => {
  let base: string;
  let proxyUrl: string;
  const cleanups: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    base = await listen(site);
    proxyUrl = await listen(proxy);
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    hits.length = 0;
    proxied.length = 0;
  });
  afterAll(async () => {
    site.close();
    proxy.close();
  });

  const engine = async (): Promise<ObscuraEngine> => {
    const obscura = await createObscuraEngine({
      launch: { binary, args },
      egress: {
        async checkRequest({ url }: { hostname: string; url?: string }) {
          if (url?.includes('/denied')) throw new Error('denied by policy');
        },
      },
    });
    cleanups.push(() => obscura.shutdown());
    return obscura;
  };
  const rawPage = async (proxy?: string): Promise<Page> => {
    const server: ObscuraServer = await startObscura({
      binary,
      args,
      ...(proxy !== undefined ? { proxy } : {}),
    });
    cleanups.push(() => server.stop());
    const browser: Browser = await chromium.connectOverCDP(server.wsEndpoint, {
      headers: server.headers,
    });
    cleanups.push(() => browser.close());
    return (await browser.newContext()).newPage();
  };

  it('blocks a direct navigation to a denied address', async () => {
    const session = await (await engine()).engine.createSession({ headless: true });
    const page = await session.newPage();
    expect((await page.navigate({ url: `${base}/denied` })).status).toBe('blocked');
    await settle();
    expect(hits).toEqual([]);
  }, 30_000);

  it('guard: cookies cannot be read during an intercepted navigation', async () => {
    // The engine fetches allowed pages with Playwright's route.fetch, which reads
    // the cookies first, so every allowed page times out under a policy.
    const page = await rawPage();
    let cookies: Promise<unknown> | undefined;
    await page.route('**/*', async (route) => {
      cookies = Promise.race([
        page
          .context()
          .cookies()
          .then(() => 'answered'),
        settle(1500).then(() => 'no answer'),
      ]);
      await cookies;
      await route.continue();
    });
    await page.goto(`${base}/ok`);
    expect(await cookies).toBe('no answer');
  }, 30_000);

  it('guard: stylesheets and modules are fetched without interception', async () => {
    const page = await rawPage();
    await page.route('**/*', (route) =>
      route.request().url().endsWith('/rich') ? route.continue() : route.abort()
    );
    await page.goto(`${base}/rich`, { waitUntil: 'domcontentloaded' });
    await settle();
    expect([...new Set(hits)].sort()).toEqual(['/a.css', '/c.mjs', '/rich']);
  }, 30_000);

  it('sends every request of a page, and redirects, through its proxy', async () => {
    const page = await rawPage(proxyUrl);
    await page.goto(`${base}/rich`, { waitUntil: 'domcontentloaded' });
    await settle();
    expect(new Set(hits)).toEqual(
      new Set(['/rich', '/a.css', '/b.js', '/c.mjs', '/d.png', '/e', '/f.txt', '/g.js'])
    );
    await page.goto(`${base}/redirect`);
    expect(hits).toContain('/denied');
    expect([...proxied].sort()).toEqual([...hits].sort());
  }, 30_000);

  it('does not connect directly when its proxy is gone', async () => {
    const page = await rawPage('http://127.0.0.1:9');
    await expect(page.goto(`${base}/rich`)).rejects.toThrow();
    await settle();
    expect(hits).toEqual([]);
  }, 30_000);

  it('guard: page WebSockets are not real connections', async () => {
    const page = await rawPage();
    await page.goto(`${base}/rich`, { waitUntil: 'domcontentloaded' });
    await settle();
    expect(hits).toContain('/f.txt');
    expect(hits).not.toContain('upgrade /ws');
  }, 30_000);
});
