/**
 * ADR-038, with the real program: what a session with Obscura reaches, and what it may do.
 * Skipped without the program (`node packages/engine-obscura/scripts/fetch.mjs`).
 */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObscuraPreviewEngine, PINNED_VERSION } from '@agentbrowser/engine-obscura';
import { NetworkPolicy } from '@agentbrowser/policy';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { AgentBrowserService } from './service.js';

const cached = join(
  fileURLToPath(import.meta.url),
  '../../../../.cache/obscura',
  PINNED_VERSION,
  process.platform === 'win32' ? 'obscura.exe' : 'obscura'
);
/** When it is named, as in CI, a wrong path fails instead of skipping. */
const binary = process.env.OBSCURA_BIN || cached;
const test = it.skipIf(!process.env.OBSCURA_BIN && !existsSync(cached));

/** What arrived at the server that rules can forbid. */
const arrived: string[] = [];
let script = '';
let body = '';
let away = '';
const allowed = createHttpServer((request, response) => {
  if (request.url === '/away') return response.writeHead(302, { location: away }).end();
  const type = request.url === '/worker.js' ? 'text/javascript' : 'text/html';
  response
    .writeHead(200, { 'content-type': type, 'set-cookie': 'a=b' })
    .end(
      type === 'text/html'
        ? `<title>A shop</title><h1>Prices</h1><button>Buy</button><p id=p></p>${body}<script>${script}</script>`
        : `fetch('http://${other}/worker').catch(() => {});`
    );
});
const forbidden = createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', (data) => {
    arrived.push(String(data).split(' ')[1] ?? '');
    socket.end('HTTP/1.1 200 OK\r\naccess-control-allow-origin: *\r\ncontent-length: 0\r\n\r\n');
  });
});
let home = '';
let other = '';
let engine: ObscuraPreviewEngine;
let service: AgentBrowserService;

const serve = (rule: (hostname: string) => boolean, limitsResponses = false) => {
  const base = new NetworkPolicy({ allowLoopback: true });
  const check = async ({ hostname }: { hostname: string }) => {
    if (!rule(hostname)) throw Object.assign(new Error('not allowed'), { code: 'POLICY_DENIED' });
  };
  engine = new ObscuraPreviewEngine(binary);
  service = new AgentBrowserService({
    engine: new FakeEngine(),
    engines: { obscura: engine },
    egressGateway: true,
    limitsResponses,
    networkPolicy: Object.assign(Object.create(base) as NetworkPolicy, {
      checkRequest: async (request: { hostname: string }) => {
        await check(request);
        await base.checkRequest(request as never);
      },
      checkDestination: async (destination: { hostname: string }) => {
        await check(destination);
        await base.checkDestination(destination as never);
      },
    }),
  });
};
const open = async () => {
  const session = await service.createSession({ engine: 'obscura' });
  const page = await service.createPage(session.sessionId);
  return {
    session,
    go: (url: string) => service.navigate(session.sessionId, page.pageId, { url }),
    page,
  };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_000));

beforeAll(async () => {
  for (const server of [allowed, forbidden]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  home = `http://localhost:${(allowed.address() as AddressInfo).port}`;
  other = `127.0.0.1:${(forbidden.address() as AddressInfo).port}`;
  script = `
    const at = 'http://${other}';
    for (const [tag, set] of [
      ['link', { rel: 'stylesheet', href: at + '/style' }], ['script', { src: at + '/script' }],
      ['script', { type: 'module', src: at + '/module' }], ['img', { src: at + '/image' }],
      ['iframe', { src: at + '/frame' }],
    ]) document.body.append(Object.assign(document.createElement(tag), set));
    fetch(at + '/fetch', { method: 'POST', body: 'x', mode: 'no-cors' }).catch(() => {});
    const x = new XMLHttpRequest(); x.open('GET', at + '/xhr'); x.onerror = () => {}; x.send();
    new Worker('/worker.js'); import(at + '/import').catch(() => {});
    document.getElementById('p').textContent = 'automated: ' + navigator.webdriver;`;
});
beforeEach(() => {
  arrived.length = 0;
});
afterEach(() => service?.shutdown());
afterAll(() => {
  allowed.close();
  forbidden.close();
});

test('reads a page, and reaches nothing that the rules forbid', async () => {
  const all = [
    '/fetch',
    '/frame',
    '/image',
    '/import',
    '/module',
    '/script',
    '/style',
    '/worker',
    '/xhr',
  ];
  serve(() => true);
  await (await open()).go(`${home}/`);
  await expect.poll(() => [...new Set(arrived)].sort(), { timeout: 8_000 }).toEqual(all);
  await service.shutdown();
  arrived.length = 0;

  serve((hostname) => hostname === 'localhost');
  const { session, page, go } = await open();
  expect(session).toMatchObject({ egressEnforcement: 'gateway' });
  expect(await go(`${home}/`)).toMatchObject({ status: 'success' });
  await settle();
  const seen = JSON.stringify(
    await service.observe(session.sessionId, page.pageId, { mode: 'interactive' })
  );
  for (const text of ['Prices', 'Buy', 'automated: true']) expect(seen).toContain(text);
  await expect(go(`http://${other}/direct`)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  away = `http://${other}/away`;
  expect(await go(`${home}/away`)).toMatchObject({ status: 'blocked' });
  expect(arrived).toEqual([]);
}, 60_000);

test('only reads', async () => {
  serve(() => true);
  const { session, page, go } = await open();
  script = '';
  await go(`${home}/`);
  const { sessionId } = session;
  const { revision, elements } = await service.observe(sessionId, page.pageId, {
    mode: 'interactive',
  });
  const target = { ref: elements.find(({ name }) => name === 'Buy')?.ref };
  const unsupported = { code: 'ENGINE_UNSUPPORTED' };
  await expect(
    service.act(sessionId, page.pageId, { type: 'click', target, expectedRevision: revision })
  ).rejects.toMatchObject(unsupported);
  await expect(service.screenshot(sessionId, page.pageId, {} as never)).rejects.toMatchObject(
    unsupported
  );
  for (const more of [{ headless: false }, { allowDownloads: true }, { allowServiceWorkers: true }])
    await expect(service.createSession({ engine: 'obscura', ...more })).rejects.toMatchObject(
      unsupported
    );
}, 60_000);

test('keeps sessions away from the ports that control the browsers', async () => {
  serve(() => true);
  await open();
  const { go } = await open();
  const ports = engine.controlPorts();
  expect(ports).toHaveLength(2);
  for (const port of ports) {
    away = `http://127.0.0.1:${port}/json/version`;
    const rule = 'floor.self';
    await expect(go(away)).rejects.toMatchObject({ code: 'POLICY_DENIED', details: { rule } });
    expect(await go(`${home}/away`)).toMatchObject({ status: 'blocked', rule });
  }
}, 60_000);

const alive = () =>
  execFileSync('ps', ['-Awwo', 'ppid=,args='], { encoding: 'utf8', maxBuffer: 2 ** 26 })
    .split('\n')
    .filter((line) => line.trim().startsWith(`${process.pid} `) && line.includes(binary))
    // Only what it was started with: where the program lies is not ours to judge.
    .map((line) => line.slice(line.indexOf(binary) + binary.length));
const onUnix = process.platform === 'win32' ? it.skip : test;

onUnix(
  'leaves no process behind, and shows no password',
  async () => {
    serve(() => true);
    const { session } = await open();
    expect(alive()).toHaveLength(1);
    expect(alive()[0]).not.toMatch(/proxy|token|@/i);
    await service.closeSession(session.sessionId);
    expect([alive(), engine.controlPorts()]).toEqual([[], []]);
    await open();
    await service.shutdown();
    expect([alive(), engine.controlPorts()]).toEqual([[], []]);
  },
  60_000
);

test('closes at once while a page keeps the browser busy', async () => {
  serve(() => true);
  script = '';
  // Takes Obscura minutes.
  body = `${'<div>'.repeat(200_000)}x`;
  try {
    for (const end of [(id: string) => service.closeSession(id), () => service.shutdown()]) {
      const { session, go } = await open();
      const going = Promise.resolve(go(`${home}/`)).catch(() => {});
      await settle();
      const before = Date.now();
      await end(session.sessionId);
      expect(Date.now() - before).toBeLessThan(5_000);
      expect(engine.controlPorts()).toEqual([]);
      await going;
    }
  } finally {
    body = '';
  }
}, 60_000);

onUnix(
  'ends the session when the process dies',
  async () => {
    serve(() => true);
    const { session, go } = await open();
    expect(service.getSession(session.sessionId)).toBeDefined();
    const pid = execFileSync('pgrep', ['-P', String(process.pid), '-f', binary], {
      encoding: 'utf8',
    });
    process.kill(Number(pid), 'SIGKILL');
    await expect.poll(() => engine.controlPorts()).toEqual([]);
    await expect.poll(() => service.getSession(session.sessionId)).toBeUndefined();
    await expect(go(`${home}/`)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await service.shutdown();
  },
  60_000
);

test('lets nobody else control the browser', async () => {
  serve(() => true);
  await open();
  const [port] = engine.controlPorts();
  expect((await fetch(`http://127.0.0.1:${port}/json/version`)).status).toBe(401);
}, 60_000);

test('refuses a session where each request has to be checked', async () => {
  serve(() => true, true);
  await expect(service.createSession({ engine: 'obscura' })).rejects.toMatchObject({
    code: 'ENGINE_UNSUPPORTED',
  });
  expect(engine.controlPorts()).toEqual([]);
}, 60_000);
