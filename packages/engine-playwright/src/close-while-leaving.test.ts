/** Chromium can lose a request to close a page that is just leaving for another site. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { PlaywrightChromiumEngine } from './index.js';

const servers: Server[] = [];
let engine: PlaywrightChromiumEngine;

beforeEach(() => {
  engine = new PlaywrightChromiumEngine();
});

afterEach(async () => {
  await engine.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<input autofocus oninput="
      for (const t = Date.now(); location.search && Date.now() < t + 30; );
      if (this.value.length === 3) location = location.search.slice(1)">`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

async function leaving() {
  const [from, to] = [await serve(), await serve()];
  const session = await engine.createSession({ requestPolicy: { checkRequest: async () => {} } });
  const page = await session.newPage();
  await page.navigate({ url: `${from}/?${to}` });
  await page.act({ type: 'press', key: 'a', count: 20 });
  return { session, page };
}

it('closes a session whose page is leaving for another site', async () => {
  const { session } = await leaving();
  await session.close();
}, 20_000);

it('does not wait forever for such a page, and the session still closes', async () => {
  const { session, page } = await leaving();
  const outcome = await page.close().then(
    () => 'closed',
    (error) => error.code
  );
  // Chromium answers when it happens to be quick enough.
  expect(['closed', 'ACTION_TIMEOUT']).toContain(outcome);
  await session.close();
}, 20_000);
