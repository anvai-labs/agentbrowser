/** ADR-035: sessions whose connections are decided and made outside of the browser. */
import { createHash } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { expect, it, vi } from 'vitest';
import type { AgentBrowserService } from './service.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

const start = () =>
  local.start({ engine: new PlaywrightChromiumEngine({ egressProxy: true }), egressGateway: true });

async function site(html: string, routes: Record<string, string> = {}) {
  const seen: string[] = [];
  const found = await serve((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.url === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: event\n\n');
      return;
    }
    const redirect = routes[request.url ?? ''];
    if (redirect) return void response.writeHead(307, { location: redirect }).end();
    const script = request.url?.endsWith('.js');
    response.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' });
    response.end(script ? (routes.script ?? '') : html);
  });
  found.server.on('upgrade', (request, socket) => {
    seen.push('socket');
    socket.on('error', () => {});
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.write(Buffer.from([0x81, 5, ...Buffer.from('hello')]));
  });
  return { ...found, seen };
}

async function open(url: string) {
  const { sessions } = local.agent;
  const { sessionId } = await sessions.create({});
  const { pageId } = await sessions.createPage(sessionId);
  const visit = (to = url) => sessions.navigate(sessionId, pageId, { url: to });
  const { code, details } = await refused(visit());
  expect(code).toBe('APPROVAL_REQUIRED');
  const decided = await local.operator.grants.decide(details?.requestId ?? '', {
    decision: 'approve',
  });
  await visit();
  const text = async () =>
    JSON.stringify(await sessions.observe(sessionId, pageId, { mode: 'content' }));
  return { sessionId, pageId, visit, text, decided };
}

it('asks for an address, and then pages, sockets and events work there, and only there', async () => {
  await start();
  const other = await site('other');
  const script = `fetch('${other.url}/worker').catch(()=>{}); try{new WebSocket('${other.url.replace('http', 'ws')}')}catch{}`;
  const app = await site(
    `<title>App</title><button id="b">waiting</button><script>
      const say = (text) => { b.textContent += ' ' + text; };
      new WebSocket(location.origin.replace('http', 'ws')).onmessage = (e) => say('socket-' + e.data);
      new EventSource('/events').onmessage = (e) => say(e.data);
      const at = '${other.url}';
      fetch(at + '/fetch', { mode: 'no-cors' }).then(() => say('REACHED'), () => say('fetch-failed'));
      fetch('/away', { method: 'POST', body: 'x' }).catch(() => say('redirect-failed'));
      new WebSocket(at.replace('http', 'ws')).onerror = () => say('socket-failed');
      navigator.sendBeacon(at + '/beacon'); new Worker('/worker.js'); new SharedWorker('/worker.js');
      for (const rel of ['prefetch', 'preconnect', 'modulepreload']) {
        const link = document.createElement('link'); link.rel = rel; link.href = at + '/' + rel; document.head.append(link);
      }
      const frame = document.createElement('iframe'); frame.src = at + '/frame'; document.body.append(frame);
      const image = new Image(); image.src = at + '/image';
      const peer = new RTCPeerConnection({ iceServers: [{ urls: 'turn:' + at.slice(7) + '?transport=tcp', username: 'a', credential: 'b' }] });
      peer.createDataChannel('x'); peer.setLocalDescription();
    </script>`,
    { '/away': `${other.url}/redirected`, script }
  );
  const { text, visit, sessionId } = await open(app.url);
  await vi.waitFor(
    async () => {
      const shown = await text();
      for (const part of [
        'socket-hello',
        'event',
        'fetch-failed',
        'redirect-failed',
        'socket-failed',
      ])
        expect(shown).toContain(part);
    },
    { timeout: 10_000 }
  );
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(other.seen).toEqual([]);
  expect(app.seen).toContain('GET /worker.js');
  expect((await refused(visit(other.url))).code).toBe('APPROVAL_REQUIRED');
  // The same page reaches all of it once that address is approved too.
  const again = await refused(visit(other.url));
  await local.operator.grants.decide(again.details?.requestId ?? '', { decision: 'approve' });
  await visit();
  const all = ['GET /fetch', 'POST /redirected', 'POST /beacon', 'GET /worker', 'GET /frame'];
  await vi.waitFor(
    () => expect(other.seen).toEqual(expect.arrayContaining([...all, 'GET /image', 'socket'])),
    { timeout: 10_000 }
  );
  const view = await local.agent.sessions.get(sessionId);
  expect(view).toMatchObject({ egressEnforcement: 'gateway' });
}, 60_000);

it('says which rule refused where a page went', async () => {
  await start();
  const other = await site('other');
  const app = await site('<title>App</title>', { '/away': `${other.url}/` });
  const { visit } = await open(app.url);
  expect(await visit(`${app.url}/away`)).toMatchObject({
    status: 'blocked',
    rule: 'blockLoopback',
  });
  expect(other.seen).toEqual([]);
}, 60_000);

it('cuts a socket when the operator withdraws the approval', async () => {
  await start();
  const app = await site(`<button id="b">waiting</button><script>
    const socket = new WebSocket(location.origin.replace('http', 'ws'));
    socket.onmessage = () => { b.textContent = 'open'; }; socket.onclose = () => { b.textContent = 'cut'; };
  </script>`);
  const { text } = await open(app.url);
  await vi.waitFor(async () => expect(await text()).toContain('open'));
  for (const { id } of await local.operator.grants.list()) await local.operator.grants.revoke(id);
  await vi.waitFor(async () => expect(await text()).toContain('cut'));
}, 60_000);

it('has no network once its gateway is gone, and no gateway once it is gone', async () => {
  await start();
  const app = await site('<title>App</title>');
  const { visit, sessionId } = await open(app.url);
  const { gateways } = (local.app as unknown as { service: AgentBrowserService })
    .service as unknown as {
    gateways: Set<{ server: { close(): void; closeAllConnections(): void } }>;
  };
  expect(gateways.size).toBe(1);
  const before = app.seen.length;
  for (const { server } of gateways) {
    server.close();
    server.closeAllConnections();
  }
  await vi.waitFor(() => expect(gateways.size).toBe(0));
  expect((await refused(visit())).code).not.toBe('reached');
  expect(app.seen.length).toBe(before);
  await local.agent.sessions.close(sessionId);
  const next = await local.agent.sessions.create({});
  expect(gateways.size).toBe(1);
  await local.agent.sessions.close(next.sessionId);
  await vi.waitFor(() => expect(gateways.size).toBe(0));
}, 60_000);

it('never tells a site how to log in to the gateway', async () => {
  await start();
  const given: unknown[] = [];
  const { url } = await serve((request, response) => {
    given.push(request.headers.authorization, request.headers['proxy-authorization']);
    const status = request.url === '/' ? 200 : 401;
    response.writeHead(status, {
      'content-type': 'text/html',
      'www-authenticate': 'Basic realm="AgentBrowser"',
      'proxy-authenticate': 'Basic realm="AgentBrowser"',
    });
    response.end(
      '<button id="b">waiting</button><script>fetch("/sub").then((r) => { b.textContent = "got " + r.status; })</script>'
    );
  });
  const { visit, text } = await open(url);
  await vi.waitFor(async () => expect(await text()).toContain('got 401'));
  await visit(`${url}/login`).catch(() => {});
  expect(given.length).toBeGreaterThanOrEqual(6);
  expect(given.filter(Boolean)).toEqual([]);
}, 60_000);

it('tells a server that is down from one that is refused', async () => {
  await start();
  const app = await site('<title>App</title>');
  const { visit } = await open(app.url);
  app.server.closeAllConnections();
  await new Promise((resolve) => app.server.close(resolve));
  expect((await refused(visit())).details).toMatchObject({ reason: 'connection_refused' });
}, 60_000);

it('forgets a refusal once the address is approved', async () => {
  await start();
  const other = await site('other');
  const tls = other.url.replace('http:', 'https:');
  const app = await site(
    `<button id="b">waiting</button><script>fetch('${tls}').catch(() => { b.textContent = 'failed'; })</script>`
  );
  const { visit, text } = await open(app.url);
  await vi.waitFor(async () => expect(await text()).toContain('failed'));
  const { details } = await refused(visit(tls));
  await local.operator.grants.decide(details?.requestId ?? '', { decision: 'approve' });
  // It answers, but not with TLS.
  expect((await refused(visit(tls))).code).toBe('INTERNAL');
}, 60_000);

it('keeps a bounty session where its requests can be paced', async () => {
  await start();
  const { sessionId } = await local.agent.sessions.create({ mode: 'bounty', headless: true });
  expect(await local.agent.sessions.get(sessionId)).toMatchObject({
    egressEnforcement: 'gateway+routed',
  });
}, 60_000);

it('refuses a session whose browser did not take the gateway', async () => {
  const engine = new PlaywrightChromiumEngine({ egressProxy: true });
  const create = engine.createSession.bind(engine);
  engine.createSession = async (options) =>
    Object.assign(await create(options), { egressProxied: undefined });
  await local.start({ engine, egressGateway: true });
  expect((await refused(local.agent.sessions.create({}))).code).toBe('INTERNAL');
  expect(await local.agent.sessions.list()).toEqual([]);
}, 60_000);

it('checks the requests of a scope inside the browser too', async () => {
  // A scope never asks, so the operator has to allow this beforehand.
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  await start();
  const app = await site(
    `<button id="b">waiting</button><script>
      fetch('/outside').then((r) => { b.textContent = 'got ' + r.status; })</script>`
  );
  const create = () =>
    local.agent.sessions.create({
      policy: {
        scope: {
          allowedHosts: ['localhost'],
          pathRules: [{ prefix: '/app' }],
          allowedPorts: [app.port],
        },
      },
    });
  const { sessions } = local.agent;
  const { sessionId } = await create();
  const { pageId } = await sessions.createPage(sessionId);
  const visit = (url: string) => sessions.navigate(sessionId, pageId, { url });
  expect(await visit(`${app.url}/app`)).toMatchObject({ status: 'success' });
  await vi.waitFor(async () =>
    expect(JSON.stringify(await sessions.observe(sessionId, pageId, {}))).toContain('got 403')
  );
  expect(app.seen).toEqual(['GET /app']);
  expect(await sessions.get(sessionId)).toMatchObject({ egressEnforcement: 'gateway+routed' });
  app.server.closeAllConnections();
  await new Promise((resolve) => app.server.close(resolve));
  expect((await refused(visit(`${app.url}/app`))).details).toMatchObject({
    reason: 'connection_refused',
  });
}, 60_000);

it('keeps limits that a connection does not show', async () => {
  vi.stubEnv('AGENTBROWSER_MAX_RESPONSE_BYTES', '1000');
  await start();
  const { url } = await serve((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(
      request.url === '/'
        ? '<button id="b">waiting</button><script>fetch("/large").then((r) => { b.textContent = "got " + r.status; })</script>'
        : 'x'.repeat(2000)
    );
  });
  const { text, sessionId } = await open(url);
  await vi.waitFor(async () => expect(await text()).toContain('got 403'));
  const view = await local.agent.sessions.get(sessionId);
  expect(view).toMatchObject({ egressEnforcement: 'gateway+routed' });
}, 60_000);

it.each(['gateway', 'gateway+routed'])(
  'never takes its own failures for answers (%s)',
  async (lane) => {
    vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
    await start();
    const gone = await serve(() => {});
    gone.server.close();
    const received: string[] = [];
    const { url } = await serve((request, response) => {
      received.push(`${request.method} ${request.url}`);
      if (request.url === '/hang-up') return void request.socket.destroy();
      if (request.url === '/slow') return void setTimeout(() => response.writeHead(404).end(), 400);
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<button id="b">waiting</button><script>
      const ask = (to, options) => fetch(to, options).then((r) => r.status, () => 'failed');
      const down = () => ask('${gone.url}/', { mode: 'no-cors' });
      const post = (method) => ask('/hang-up', { method, body: 'x' });
      Promise.all([ask('/slow'), post('POST'), post('PUT'), ...Array.from({ length: 30 }, down)])
        .then((all) => { b.textContent = [...new Set(all)].join(' '); });
    </script>`);
    });
    const { sessions } = local.agent;
    const { sessionId } = await sessions.create(
      lane === 'gateway' ? {} : { policy: { scope: { allowedHosts: ['localhost'] } } }
    );
    const { pageId } = await sessions.createPage(sessionId);
    await sessions.navigate(sessionId, pageId, { url });
    await vi.waitFor(
      async () =>
        expect((await sessions.observe(sessionId, pageId)).elements[0]?.name).toBe('404 failed'),
      { timeout: 10_000 }
    );
    expect(received.filter((line) => line === 'POST /hang-up')).toHaveLength(1);
  },
  60_000
);

it.each(['gateway', 'gateway+routed'])(
  'reaches sites through an upstream proxy (%s)',
  async (lane) => {
    const app = await site('<title>Through the proxy</title><button>here</button>');
    const asked: string[] = [];
    const proxy = await serve((_, response) => void response.writeHead(500).end());
    proxy.server.on('connect', (request, client) => {
      asked.push(request.url ?? '');
      client.on('error', () => {});
      if (request.url !== 'site.test:80') return void client.end('HTTP/1.1 502 No\r\n\r\n');
      const upstream = connect(app.port, 'localhost', () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        upstream.pipe(client).pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
    });
    vi.stubEnv('AGENTBROWSER_UPSTREAM_PROXY', proxy.url);
    vi.stubEnv('AGENTBROWSER_UPSTREAM_PROXY_NAMES', 'proxy');
    await start();
    const { sessions } = local.agent;
    const { sessionId } = await sessions.create(
      lane === 'gateway' ? {} : { policy: { scope: { allowedHosts: ['.test'] } } }
    );
    const { pageId } = await sessions.createPage(sessionId);
    const visit = (url: string) => sessions.navigate(sessionId, pageId, { url });
    expect(await visit('http://site.test/')).toMatchObject({ status: 'success' });
    expect((await sessions.observe(sessionId, pageId)).title).toBe('Through the proxy');
    expect((await refused(visit('http://gone.test/'))).details).toMatchObject({
      reason: 'connection_refused',
    });
    expect(new Set(asked)).toEqual(new Set(['site.test:80', 'gone.test:80']));
    // The proxy might find this very service, or itself, under any name.
    for (const own of [local.app.server.address() as AddressInfo, proxy])
      expect((await refused(visit(`http://evil.test:${own.port}/`))).details).toMatchObject({
        rule: 'floor.self',
      });
    expect(asked.some((to) => to.startsWith('evil.test'))).toBe(false);
    const view = await sessions.get(sessionId);
    expect(view).toMatchObject({ egressEnforcement: lane });
    expect(JSON.stringify(view.warnings)).toContain('not the addresses');
  },
  60_000
);

it('allows an IPv6 address that the scope names', async () => {
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  await start();
  const { server } = await site('<title>Six</title>');
  const six = createServer(server.listeners('request')[0] as RequestListener);
  await new Promise<void>((resolve) => six.listen(0, '::1', resolve));
  try {
    const { port } = six.address() as AddressInfo;
    const { sessions } = local.agent;
    for (const policy of [{ scope: { allowedHosts: ['[::1]'] } }, { allowedHosts: ['[::1]'] }]) {
      const { sessionId } = await sessions.create({ policy });
      const { pageId } = await sessions.createPage(sessionId);
      const url = `http://[::1]:${port}/`;
      expect(await sessions.navigate(sessionId, pageId, { url })).toMatchObject({
        status: 'success',
      });
      await sessions.close(sessionId);
    }
  } finally {
    six.closeAllConnections();
    six.close();
  }
}, 60_000);

it('does not start with an upstream proxy that nothing would use', async () => {
  vi.stubEnv('AGENTBROWSER_UPSTREAM_PROXY', 'http://127.0.0.1:1');
  await expect(
    local.start({ engine: new PlaywrightChromiumEngine(), egressGateway: false })
  ).rejects.toThrow('requires AGENTBROWSER_EGRESS_GATEWAY');
}, 60_000);
