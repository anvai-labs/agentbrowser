/**
 * ADR-035: every way a page has to reach a server, against a server that only counts. Each way is
 * tried twice, because a way that does not work at all would otherwise pass for one that is held.
 *
 * With AGENTBROWSER_TEST_WINDOWS=1 the browsers have windows. CI does that on a virtual screen.
 */
import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { SessionGateway } from '@agentbrowser/egress-gateway';
import type { BrowserEngine, EnginePage, EngineSession } from '@agentbrowser/engine';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import type { BrowserContext } from 'playwright';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const PAGE = '<!doctype html><title>App</title><body><script src="/page.js"></script>';
const servers: Server[] = [];
const ending: Array<() => unknown> = [];
const headless = process.env.AGENTBROWSER_TEST_WINDOWS !== '1';
let engine: BrowserEngine;
let app: string;
let port: number;
/** What arrived at the server that may not be reached, by transport. */
const arrived = { tcp: 0, udp: 0, text: '' };
const answers = new Map<string, string>();

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

beforeAll(async () => {
  engine = new PlaywrightChromiumEngine({ egressProxy: true, preferBundled: true });
  port = await listen(
    createServer((socket) => {
      arrived.tcp += 1;
      socket.on('error', () => {});
      socket.on('data', (data) => {
        arrived.text += data;
      });
      socket.end();
    })
  );
  const udp = createSocket('udp4', () => {
    arrived.udp += 1;
  });
  udp.bind(port, '127.0.0.1');
  await once(udp, 'listening');
  ending.push(() => udp.close());
  app = `http://localhost:${await listen(
    createHttpServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://app');
      const script = answers.get(url.pathname);
      const type = script === undefined ? 'text/html' : 'text/javascript';
      response
        .writeHead(200, { 'content-type': type })
        .end(script ?? (url.pathname === '/page' ? PAGE : ''));
    })
  )}/`;
}, 60_000);

afterAll(async () => {
  await engine.close();
  for (const end of ending) await end();
  for (const server of servers) server.close();
}, 60_000);

beforeEach(() => {
  arrived.tcp = 0;
  arrived.udp = 0;
  arrived.text = '';
});

interface Opened {
  session: EngineSession;
  page: EnginePage;
  gateway: SessionGateway;
}

async function open(
  reach: (hostname: string) => boolean,
  resolve = async (_: string) => [{ address: '127.0.0.1', family: 4 }]
): Promise<Opened> {
  const checkDestination = async ({ hostname }: { hostname: string }) => {
    if (hostname !== 'localhost' && !reach(hostname)) throw new Error('not allowed');
  };
  const checkResolvedAddresses = async () => {};
  const gateway = await SessionGateway.start({
    requestPolicy: {
      checkRequest: async ({ url }) => checkDestination(new URL(url)),
      checkResolvedAddresses,
    },
    destinationPolicy: { checkDestination, checkResolvedAddresses },
    resolve,
  });
  const session = await engine.createSession({
    egressProxy: gateway.forBrowser(),
    headless,
    allowServiceWorkers: true,
  });
  return { session, gateway, page: await session.newPage() };
}

const close = async ({ session, gateway }: Opened) => {
  await session.close('done');
  await gateway.close();
};

/** Runs as a script of the page. Workers get theirs from a file, as sites do. */
async function run(opened: Opened, script: string): Promise<void> {
  answers.set('/page.js', script);
  await opened.page.navigate({ url: `${app}page` });
}

const dial = `fetch('http://' + to).catch(() => {}); new WebSocket('ws://' + to);`;

const ways: Record<string, string> = {
  'an encrypted socket': `new WebSocket('wss://' + to);`,
  'an encrypted request': `fetch('https://' + to).catch(() => {});`,
  'an encrypted event stream': `new EventSource('https://' + to);`,
  'a new window': `open('http://' + to);`,
  'a new window without its opener': `open('http://' + to, '_blank', 'noopener');`,
  'a blob worker': `new Worker(URL.createObjectURL(new Blob(['const to = "' + to + '";' + ${JSON.stringify(dial)}])));`,
  'a service worker': `navigator.serviceWorker.register('/worker.js');`,
  'a request that outlives the page': `fetch('http://' + to, { keepalive: true }).catch(() => {}); location.href = '/next';`,
  'a form in a frame': `const f = document.createElement('form'); f.method = 'post'; f.action = 'http://' + to; f.target = 'x';
    const i = document.createElement('iframe'); i.name = 'x'; document.documentElement.append(i, f); f.submit();`,
  'a download link': `const a = document.createElement('a'); a.href = 'http://' + to; a.download = 'x'; document.documentElement.append(a); setTimeout(() => a.click(), 200);`,
  'a style sheet and its font': `const s = document.createElement('style');
    s.textContent = '@import "http://' + to + '/a.css"; @font-face { font-family: x; src: url(http://' + to + '/f) } body { font-family: x }';
    document.documentElement.append(s);`,
  'a request the page prepares': `const l = document.createElement('link'); l.rel = 'prefetch'; l.href = 'http://' + to; document.documentElement.append(l);`,
};

/** They connect by TCP, and only the proxy stops them. */
for (const scheme of ['turn', 'turns'])
  ways[`a ${scheme} relay over TCP`] =
    `const peer = new RTCPeerConnection({ iceServers: [{ urls: '${scheme}:' + to + '?transport=tcp', username: 'a', credential: 'b' }] });
    peer.createDataChannel('x'); peer.createOffer().then((offer) => peer.setLocalDescription(offer));`;

const settle = (ms = 700) => new Promise((resolve) => setTimeout(resolve, ms));

/** `host` is a name of the server that only counts. */
async function attempt(opened: Opened, host: string, script: string): Promise<void> {
  const to = `const to = '${host}:${port}';\n`;
  answers.set('/worker.js', to + dial);
  await run(opened, to + script);
}

it.each(Object.entries(ways))(
  'holds %s',
  async (way, script) => {
    // The browser remembers how earlier connections to a name went.
    const host = `${way.replaceAll(' ', '-')}.test`;
    const allowed = await open(() => true);
    await attempt(allowed, host, script);
    await expect.poll(() => arrived.tcp, { timeout: 5_000 }).toBeGreaterThan(0);
    await close(allowed);
    Object.assign(arrived, { tcp: 0, text: '' });
    const held = await open(() => false);
    await attempt(held, host, script);
    await settle();
    expect(arrived).toEqual({ tcp: 0, udp: 0, text: '' });
    await close(held);
  },
  30_000
);

const udp: Record<string, (to: string) => string> = {
  'WebRTC over UDP': (
    to
  ) => `const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${to}' }] });
    peer.createDataChannel('x'); peer.createOffer().then((offer) => peer.setLocalDescription(offer));`,
  WebTransport: (to) => `new WebTransport('https://${to}/').ready.catch(() => {});`,
};

it.each(Object.entries(udp))(
  'sends nothing over %s, whatever is allowed',
  async (_, script) => {
    const page = script(`127.0.0.1:${port}`);
    const plain = new PlaywrightChromiumEngine({ preferBundled: true });
    try {
      answers.set('/page.js', page);
      const session = await plain.createSession({ headless });
      await (await session.newPage()).navigate({ url: `${app}page` });
      await expect.poll(() => arrived.udp, { timeout: 5_000 }).toBeGreaterThan(0);
      // One with a window has its own browser, which would go on sending.
      await session.close('done');
    } finally {
      await plain.close();
    }
    arrived.udp = 0;
    const opened = await open(() => true);
    try {
      await run(opened, page);
      await settle(1_500);
      expect(arrived.udp).toBe(0);
    } finally {
      // Otherwise what it still sends would count for the next test.
      await close(opened);
    }
  },
  30_000
);

/** As a person gets with Ctrl+N: a window that belongs to no session. */
async function openOutside(session: EngineSession): Promise<void> {
  const { context } = session as unknown as { context: BrowserContext };
  const browser = await context.browser()?.newBrowserCDPSession();
  await browser?.send('Target.createTarget', { url: `http://127.0.0.1:${port}/` });
}

it('connects nowhere from a window outside the session', async () => {
  const plain = new PlaywrightChromiumEngine({ preferBundled: true });
  try {
    const session = await plain.createSession({ headless });
    await openOutside(session);
    await expect.poll(() => arrived.tcp, { timeout: 5_000 }).toBeGreaterThan(0);
    await session.close('done');
  } finally {
    await plain.close();
  }
  Object.assign(arrived, { tcp: 0, text: '' });
  const opened = await open(() => true);
  try {
    await openOutside(opened.session);
    await settle(1_500);
    expect(arrived.tcp).toBe(0);
  } finally {
    await close(opened);
  }
}, 30_000);

it('starts a browser that looks up no names itself', async () => {
  const opened = await open(() => true);
  // Only the setting is checked: seeing lookups would take a name server of our own.
  const running = execFileSync('ps', ['-Awwo', 'ppid=,args='], {
    encoding: 'utf8',
    maxBuffer: 2 ** 26,
  }).split('\n');
  const browsers = running.filter((line) => line.trim().startsWith(`${process.pid} `));
  expect(browsers.join('\n')).toContain(
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'
  );
  await close(opened);
}, 30_000);

it('has the gateway look a name up for the connection that it then makes, and for no other reason', async () => {
  const asked: string[] = [];
  const opened = await open(
    (hostname) => hostname === 'away.test',
    async (hostname) => {
      asked.push(hostname);
      return [{ address: '127.0.0.1', family: 4 }];
    }
  );
  const names = ['dns-prefetch', 'preconnect', 'prefetch'].map(
    (rel) => `{ const l = document.createElement('link'); l.rel = '${rel}';
      l.href = 'http://secret-${rel}.test:' + to.split(':')[1]; document.documentElement.append(l); }`
  );
  const peer = `new RTCPeerConnection({ iceServers: [{ urls: 'stun:secret-stun.test' }] }).createDataChannel('x');`;
  await attempt(opened, 'away.test', `${names.join('\n')} ${peer} ${dial}`);
  await expect.poll(() => arrived.tcp, { timeout: 5_000 }).toBeGreaterThan(0);
  await settle();
  expect(new Set(asked)).toEqual(new Set(['localhost', 'away.test']));
  await close(opened);
}, 30_000);

it('keeps sessions that share a browser apart', async () => {
  const [free, held] = await Promise.all([open(() => true), open(() => false)]);
  const many = Array.from({ length: 20 }, () => dial).join('\n');
  // The one that may connect goes first, so that the browser has connections to reuse.
  await attempt(free, 'free.test', many);
  await expect.poll(() => arrived.text, { timeout: 5_000 }).toContain('free.test');
  await attempt(held, 'held.test', many);
  await settle();
  expect(arrived.text).not.toContain('held.test');
  await free.gateway.close();
  // One gateway ending takes the network of its own session only.
  await held.page.navigate({ url: `${app}page` });
  await expect(free.page.navigate({ url: `${app}page` })).rejects.toThrow();
  await Promise.all([close(free), close(held)]);
}, 30_000);
