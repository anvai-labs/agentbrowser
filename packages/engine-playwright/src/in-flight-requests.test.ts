import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineSession } from '@agentbrowser/engine';
import type { BrowserContext } from 'playwright';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PlaywrightChromiumEngine } from './index.js';

let server: Server;
let origin: string;
let engine: PlaywrightChromiumEngine;
let held: ServerResponse[] = [];
let echoed: string[] = [];

const script = (body: string) => `<script>${body}</script>`;
beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/held') {
      response.setHeader('set-cookie', 'auth=OLD; Path=/');
      held.push(response);
      return;
    }
    if (path === '/redirects') {
      response.writeHead(302, { location: '/held' });
      response.end();
      return;
    }
    if (path === '/other-host') {
      const port = (server.address() as AddressInfo).port;
      response.writeHead(302, { location: `http://localhost:${port}/echo` });
      response.end();
      return;
    }
    if (path === '/echo') {
      echoed.push(request.headers.cookie ?? '');
      response.end('ok');
      return;
    }
    if (path === '/streams') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.write(`<h1>streaming</h1>${' '.repeat(5000)}`);
      return;
    }
    response.setHeader('content-type', 'text/html');
    if (path === '/quick') response.end('done');
    else if (path === '/leaves-behind') response.end(script("fetch('/quick').catch(() => {})"));
    else if (path === '/posts-to-redirect')
      response.end(script("fetch('/redirects', { method: 'POST', body: 'x' }).catch(() => {})"));
    else if (path === '/holds') response.end(script("fetch('/held').catch(() => {})"));
    else response.end('<h1>ok</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  engine = new PlaywrightChromiumEngine({ egress: { checkRequest: async () => {} } });
});
beforeEach(() => {
  held = [];
  echoed = [];
});
afterAll(async () => {
  await engine.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const authCookie = (value: string) => ({
  name: 'auth',
  value,
  domain: '127.0.0.1',
  path: '/',
  httpOnly: false,
  secure: false,
  sameSite: 'Lax' as const,
});

const underlying = (session: EngineSession) =>
  (session as unknown as { context: BrowserContext }).context;

const settles = (session: EngineSession) =>
  expect.poll(() => session.inFlightRequests?.(), { timeout: 5000 }).toBe(0);

it('forgets a response whose page navigated away before its body finished', async () => {
  // Chromium then reports neither a finish nor a failure. Several rounds, since
  // the navigation has to land between the headers and the end of the body.
  const session = await engine.createSession({});
  const page = await session.newPage();
  for (let round = 0; round < 5; round++) {
    await page.navigate({ url: `${origin}/leaves-behind` });
    await page.navigate({ url: `${origin}/` });
  }
  await settles(session);
  await session.close();
});

it.each([
  ['its page navigates away', '/holds', 'navigate'],
  ['its page closes', '/holds', 'close'],
  ['it followed a redirect of a form-style post', '/posts-to-redirect', 'stay'],
] as const)(
  'never lets an old response overwrite new cookies when %s',
  async (_why, path, then) => {
    const session = await engine.createSession({});
    const keep = await session.newPage();
    await keep.navigate({ url: `${origin}/` });
    const page = await session.newPage();
    await page.navigate({ url: `${origin}${path}` });
    await expect.poll(() => held.length).toBe(1);
    if (then === 'navigate') await page.navigate({ url: `${origin}/` });
    if (then === 'close') await page.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await session.inFlightRequests?.()).toBe(1);

    const replaced = session.replaceCookies?.([authCookie('NEW')]);
    held[0]?.end('released');
    await replaced;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const cookies = await session.cookies?.();
    expect(cookies?.map(({ name, value }) => `${name}=${value}`)).toEqual(['auth=NEW']);
    await session.close();
  }
);

it('sends the new cookies with a request that waited for the replacement', async () => {
  const session = await engine.createSession({});
  const page = await session.newPage();
  await page.navigate({ url: `${origin}/holds` });
  await expect.poll(() => held.length).toBe(1);
  await session.addCookies?.([authCookie('OLD')]);
  const replaced = session.replaceCookies?.([authCookie('NEW')]);
  // The held request keeps the replacement open while this one arrives.
  await underlying(session)
    .pages()[0]
    ?.evaluate(() => {
      void fetch('/echo');
    });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(echoed).toEqual([]);
  held[0]?.end('released');
  await replaced;
  await expect.poll(() => echoed).toEqual(['auth=NEW']);
  await session.close();
});

it('keeps counting a request the browser reported lost but may still be sending', async () => {
  const session = await engine.createSession({});
  const keep = await session.newPage();
  await keep.navigate({ url: `${origin}/` });
  const page = await session.newPage();
  await page.navigate({ url: `${origin}/` });
  await underlying(session)
    .pages()[1]
    ?.evaluate(() => {
      navigator.sendBeacon('/held', 'x');
    });
  await expect.poll(() => held.length).toBe(1);
  await page.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await session.inFlightRequests?.()).toBe(1);
  await session.close();
});

it('forgets a streaming form post once its popup closes', async () => {
  const session = await engine.createSession({});
  const page = await session.newPage();
  await page.navigate({ url: `${origin}/` });
  const context = underlying(session);
  const opened = context.waitForEvent('page');
  await context.pages()[0]?.evaluate(() => {
    const form = document.createElement('form');
    Object.assign(form, { method: 'post', action: '/streams', target: '_blank' });
    document.body.append(form);
    form.submit();
  });
  const popup = await opened;
  await new Promise((resolve) => setTimeout(resolve, 300));
  await popup.close();
  await settles(session);
  await session.close();
});

it("does not carry one host's cookies to another through a redirect", async () => {
  const session = await engine.createSession({});
  const page = await session.newPage();
  await session.addCookies?.([authCookie('FOR-127')]);
  await page.navigate({ url: `${origin}/other-host` });
  // A redirected page is fetched twice; every request must be clean.
  expect(new Set(echoed)).toEqual(new Set(['']));
  echoed = [];
  await session.addCookies?.([{ ...authCookie('FOR-LOCALHOST'), domain: 'localhost' }]);
  await page.navigate({ url: `${origin}/other-host` });
  expect(new Set(echoed)).toEqual(new Set(['auth=FOR-LOCALHOST']));
  await session.close();
});
