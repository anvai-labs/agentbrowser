import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EngineSession } from '@agentbrowser/engine';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { PlaywrightChromiumEngine } from './index.js';

let server: Server;
let origin: string;
let engine: PlaywrightChromiumEngine;
let held: ServerResponse[] = [];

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
});
afterAll(async () => {
  await engine.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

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

    const replaced = session.replaceCookies?.([
      {
        name: 'auth',
        value: 'NEW',
        domain: '127.0.0.1',
        path: '/',
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      },
    ]);
    held[0]?.end('released');
    await replaced;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const cookies = await session.cookies?.();
    expect(cookies?.map(({ name, value }) => `${name}=${value}`)).toEqual(['auth=NEW']);
    await session.close();
  }
);
