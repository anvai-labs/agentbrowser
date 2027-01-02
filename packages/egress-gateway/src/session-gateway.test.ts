import { once } from 'node:events';
import { createServer, type RequestListener, request, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from 'node:net';
import { EngineError } from '@agentbrowser/engine';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type GatewayRefusal,
  SessionGateway,
  type SessionGatewayOptions,
} from './session-gateway.js';

const ending: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const end of ending.splice(0).reverse()) await end();
});

async function listen(server: Server | ReturnType<typeof createTcpServer>, host = '127.0.0.1') {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  server.listen(0, host);
  await once(server, 'listening');
  ending.push(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { port: (server.address() as AddressInfo).port, sockets };
}
const site = (answer: RequestListener, host?: string) => listen(createServer(answer), host);
const echo = () => listen(createTcpServer((socket) => void socket.pipe(socket)));

/** Allows only the given ports, and lets a test change its mind. */
async function gateway(ports: number[], options: Partial<SessionGatewayOptions> = {}) {
  const allowed = new Set(ports);
  const check = async (port: number) => {
    if (!allowed.has(port)) throw new EngineError('POLICY_DENIED', 'secret reason', false);
  };
  const addresses = vi.fn(async () => {});
  const refusals: GatewayRefusal[] = [];
  const started = await SessionGateway.start({
    requestPolicy: {
      checkRequest: ({ url }) => check(Number(new URL(url).port || 80)),
      checkResolvedAddresses: addresses,
    } as SessionGatewayOptions['requestPolicy'],
    destinationPolicy: {
      checkDestination: ({ port }) => check(port),
      checkResolvedAddresses: addresses,
    },
    onRefusal: (refusal) => refusals.push(refusal),
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    ...options,
  });
  ending.push(() => started.close());
  const { username, password } = started.proxy;
  const basic = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  return { gateway: started, allowed, refusals, addresses, basic };
}

async function get(port: number, path: string, headers: Record<string, string>, body?: string[]) {
  const sent = request({ host: '127.0.0.1', port, path, headers, method: body ? 'POST' : 'GET' });
  for (const part of body ?? []) sent.write(part);
  sent.end();
  const [response] = await once(sent, 'response');
  let text = '';
  for await (const chunk of response) text += chunk;
  return { status: response.statusCode, headers: response.headers, text };
}

async function tunnel(port: number, authority: string, basic: string) {
  const socket = connect(port, '127.0.0.1');
  ending.push(async () => socket.destroy());
  socket.on('error', () => {});
  socket.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${basic}\r\n\r\n`
  );
  const [first] = await once(socket, 'data');
  return { socket, status: Number(String(first).split(' ')[1]) };
}

it('forwards plain HTTP without what was meant for the gateway only', async () => {
  const seen: Array<{ raw: string[]; body: string }> = [];
  const { port } = await site(async (incoming, response) => {
    let body = '';
    for await (const chunk of incoming) body += chunk;
    seen.push({ raw: incoming.rawHeaders, body });
    response.writeHead(201, [
      'Set-Cookie',
      'a=1',
      'Set-Cookie',
      'b=2',
      'Connection',
      'x-hop',
      'X-Hop',
      '1',
    ]);
    response.end(`${incoming.method} ${incoming.url}`);
  });
  const { gateway: proxy, basic } = await gateway([port]);
  const answer = await get(
    proxy.port,
    `http://app.test:${port}/a?b=%20c`,
    {
      Host: 'other.test',
      'Proxy-Authorization': basic,
      Connection: 'keep-alive, X-Private',
      'X-Private': '1',
      'X-Kept': '1',
    },
    ['one', 'two']
  );
  expect(answer).toMatchObject({ status: 201, text: 'POST /a?b=%20c' });
  expect(answer.headers['set-cookie']).toEqual(['a=1', 'b=2']);
  expect(answer.headers['x-hop']).toBeUndefined();
  const sent = seen[0]?.raw.join('\n') ?? '';
  expect(sent).toContain(`app.test:${port}`);
  expect(sent).toContain('X-Kept');
  expect(sent).not.toMatch(/other\.test|proxy-auth|private/i);
  expect(seen[0]?.body).toBe('onetwo');
});

it('serves only the browser that knows the credentials', async () => {
  const hits = vi.fn();
  const { port } = await site((_request, response) => {
    hits();
    response.end();
  });
  const { gateway: proxy } = await gateway([port]);
  for (const wrong of ['', 'Basic c2Vzc2lvbjpub3Bl']) {
    const answer = await get(proxy.port, `http://a.test:${port}/`, {
      'Proxy-Authorization': wrong,
    });
    expect(answer.status).toBe(407);
    expect(answer.headers['proxy-authenticate']).toContain('Basic');
    expect((await tunnel(proxy.port, `a.test:${port}`, wrong)).status).toBe(407);
  }
  expect(hits).not.toHaveBeenCalled();
});

it('refuses what the policy refuses, and tells the session but not the page why', async () => {
  const hits = vi.fn();
  const { port } = await listen(createTcpServer(hits));
  const { gateway: proxy, refusals, basic } = await gateway([]);
  const answer = get(proxy.port, `http://a.test:${port}/`, { 'Proxy-Authorization': basic });
  await expect(answer).rejects.toThrow('socket hang up');
  expect((await tunnel(proxy.port, `a.test:${port}`, basic)).status).toBe(403);
  expect(hits).not.toHaveBeenCalled();
  expect(refusals.map(({ hostname, port: to, error }) => [hostname, to, error.code])).toEqual([
    ['a.test', port, 'POLICY_DENIED'],
    ['a.test', port, 'POLICY_DENIED'],
  ]);
});

it('decides each request on a kept connection for itself', async () => {
  const first = await site((_request, response) => void response.end('first'));
  const second = await site((_request, response) => void response.end('second'));
  const { gateway: proxy, basic } = await gateway([first.port]);
  const socket = connect(proxy.port, '127.0.0.1');
  ending.push(async () => socket.destroy());
  let received = '';
  socket.on('data', (chunk) => {
    received += chunk;
  });
  for (const port of [first.port, second.port])
    socket.write(
      `GET http://a.test:${port}/ HTTP/1.1\r\nHost: a.test\r\nProxy-Authorization: ${basic}\r\n\r\n`
    );
  await vi.waitFor(() => expect(received.match(/HTTP\/1\.1 \d+/g)).toHaveLength(2));
  expect(received).toContain('first');
  expect(received).toContain('403 Forbidden');
  expect(received).not.toContain('second');
});

it.each(['/only-a-path', 'https://a.test/', 'http://user:word@a.test/', 'ftp://a.test/'])(
  'does not forward %s',
  async (path) => {
    const { gateway: proxy, basic } = await gateway([80, 443]);
    expect((await get(proxy.port, path, { 'Proxy-Authorization': basic })).status).toBe(400);
  }
);

it.each([
  'a.test',
  'a.test:0',
  'a.test:70000',
  '127.1:80',
  '0x7f.1:80',
  '2130706433:80',
  'a@b:80',
  '::1:80',
])('does not open a tunnel to %s', async (to) => {
  const { gateway: proxy, basic, refusals } = await gateway([80]);
  expect([400, 403]).toContain((await tunnel(proxy.port, to, basic)).status);
  expect(refusals).toEqual([]);
});

it('streams both ways through a tunnel, and resolves a name once', async () => {
  const { port } = await echo();
  const resolve = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
  const { gateway: proxy, basic, addresses } = await gateway([port], { resolve });
  const { socket, status } = await tunnel(proxy.port, `a.test:${port}`, basic);
  expect(status).toBe(200);
  const big = Buffer.alloc(5_000_000, 'x');
  let back = 0;
  socket.on('data', (chunk) => {
    back += chunk.length;
  });
  socket.write(big);
  await vi.waitFor(() => expect(back).toBe(big.length), { timeout: 5_000 });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(addresses).toHaveBeenCalledWith(['127.0.0.1'], { hostname: 'a.test', port });
});

it('sends the parts of a stream as they come', async () => {
  const { port } = await site((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('data: one\n\n');
  });
  const { gateway: proxy, basic } = await gateway([port]);
  const path = `http://a.test:${port}/`;
  const sent = request({ port: proxy.port, path, headers: { 'Proxy-Authorization': basic } });
  sent.on('error', () => {});
  sent.end();
  const [response] = await once(sent, 'response');
  expect(String((await once(response, 'data'))[0])).toBe('data: one\n\n');
  sent.destroy();
});

it('does not read on while nobody takes the data', async () => {
  let written = 0;
  const { port } = await site(async (_request, response) => {
    const part = Buffer.alloc(1_000_000);
    for (; written < 200; written += 1)
      if (!response.write(part)) await once(response, 'drain').catch(() => {});
  });
  const { gateway: proxy, basic } = await gateway([port]);
  const path = `http://a.test:${port}/`;
  const sent = request({ port: proxy.port, path, headers: { 'Proxy-Authorization': basic } });
  sent.on('error', () => {});
  sent.end();
  await once(sent, 'response');
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(written).toBeLessThan(50);
  sent.destroy();
});

it('tries every checked address of a name', async () => {
  const { port } = await site((_request, response) => void response.end('found'));
  const {
    gateway: proxy,
    basic,
    addresses,
  } = await gateway([port], {
    resolve: async () => [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ],
  });
  const answer = await get(proxy.port, `http://localhost:${port}/`, {
    'Proxy-Authorization': basic,
  });
  expect(answer.text).toBe('found');
  expect(addresses).toHaveBeenCalledWith(['::1', '127.0.0.1'], { hostname: 'localhost', port });
});

it('cuts open connections that the policy no longer allows, and only those', async () => {
  const [kept, cut] = [await echo(), await echo()];
  const { gateway: proxy, basic, allowed } = await gateway([kept.port, cut.port]);
  const first = await tunnel(proxy.port, `a.test:${kept.port}`, basic);
  const second = await tunnel(proxy.port, `a.test:${cut.port}`, basic);
  const gone = once(second.socket, 'close');
  allowed.delete(cut.port);
  await proxy.recheck();
  await gone;
  first.socket.write('still here');
  expect(String((await once(first.socket, 'data'))[0])).toBe('still here');
});

it('does not open a connection that was refused while it was being made', async () => {
  const { port } = await echo();
  let found = (_: Array<{ address: string; family: number }>) => {};
  const {
    gateway: proxy,
    basic,
    allowed,
  } = await gateway([port], {
    resolve: () =>
      new Promise((resolve) => {
        found = resolve;
      }),
  });
  const opening = tunnel(proxy.port, `a.test:${port}`, basic);
  await vi.waitFor(() => expect(proxy.connections).toBe(1));
  allowed.delete(port);
  await proxy.recheck();
  found([{ address: '127.0.0.1', family: 4 }]);
  expect((await opening).status).toBe(403);
});

it('ends everything when the session ends, and never reports that as a failure', async () => {
  const { port } = await echo();
  const onFailure = vi.fn();
  const { gateway: proxy, basic } = await gateway([port], { onFailure });
  const { socket } = await tunnel(proxy.port, `a.test:${port}`, basic);
  const gone = once(socket, 'close');
  await proxy.close();
  await gone;
  expect(proxy.connections).toBe(0);
  const late = connect(proxy.port, '127.0.0.1');
  expect((await once(late, 'error'))[0].code).toBe('ECONNREFUSED');
  expect(onFailure).not.toHaveBeenCalled();
});

it('limits the connections of one session', async () => {
  const { port } = await echo();
  const { gateway: proxy, basic } = await gateway([port], { maxConnections: 1 });
  const first = await tunnel(proxy.port, `a.test:${port}`, basic);
  expect((await tunnel(proxy.port, `a.test:${port}`, basic)).status).toBe(503);
  first.socket.destroy();
  await vi.waitFor(() => expect(proxy.connections).toBe(0));
  expect((await tunnel(proxy.port, `a.test:${port}`, basic)).status).toBe(200);
});

it('closes connections that nobody uses', async () => {
  const { port } = await echo();
  const { gateway: proxy, basic } = await gateway([port], { idleMs: 100 });
  const { socket } = await tunnel(proxy.port, `a.test:${port}`, basic);
  await once(socket, 'close');
});

/** A server that says exactly this, and then closes. */
const raw = (text: string) =>
  listen(
    createTcpServer((socket) => {
      socket.once('data', () => socket.end(text));
    })
  );

it.each([
  ['HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n', 502],
  ['HTTP/1.1 000 X\r\nContent-Length: 0\r\n\r\n', 502],
  ['HTTP/1.1 999 X\r\nContent-Length: 0\r\n\r\n', 502],
  ['HTTP/1.1 200 \x01\r\nContent-Length: 2\r\n\r\nok', 200],
  ['HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n', 502],
  ['HTTP/1.1 204 No Content\r\nContent-Length: 5\r\n\r\nhello', 204],
  ['HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok, and more', 200],
  ['nonsense', 'socket hang up'],
])('survives a server that answers %j', async (text, status) => {
  const { port } = await raw(text);
  const { gateway: proxy, basic } = await gateway([port]);
  const answer = await get(proxy.port, `http://a.test:${port}/`, {
    'Proxy-Authorization': basic,
  }).catch((error) => ({ status: error.message }));
  expect(answer.status).toBe(status);
});

it('answers its greeting once, and only with the credentials', async () => {
  const { gateway: proxy, basic } = await gateway([]);
  const greet = (headers = {}) => get(proxy.port, proxy.proxy.greeting, headers);
  expect((await greet()).status).toBe(407);
  expect((await greet({ 'Proxy-Authorization': basic })).status).toBe(200);
  await expect(greet({ 'Proxy-Authorization': basic })).rejects.toThrow('socket hang up');
});

it('says why the latest connection failed, and nothing about earlier ones', async () => {
  const server = createTcpServer();
  const { port } = await listen(server);
  const { gateway: proxy, basic } = await gateway([port]);
  const visit = (to: number) => tunnel(proxy.port, `a.test:${to}`, basic);
  expect(proxy.failureOf('a.test', port)).toBeUndefined();
  await visit(port);
  expect(proxy.failureOf('A.test', port)).toBeUndefined();
  server.close();
  expect((await visit(port)).status).toBe(502);
  expect(proxy.failureOf('a.test', port)).toEqual({
    blocked: false,
    reason: 'connection_refused',
  });
  await visit(port + 1);
  expect(proxy.failureOf('a.test', port + 1)).toMatchObject({ blocked: true });
});

it('closes connections of strangers soon', async () => {
  const { gateway: proxy, basic } = await gateway([], { strangerMs: 100 });
  const silent = connect(proxy.port, '127.0.0.1');
  const slow = connect(proxy.port, '127.0.0.1');
  slow.write('GET http://a');
  await Promise.all([once(silent, 'close'), once(slow, 'close')]);
  const known = connect(proxy.port, '127.0.0.1');
  ending.push(async () => known.destroy());
  known.write(`GET /x HTTP/1.1\r\nHost: a\r\nProxy-Authorization: ${basic}\r\n\r\n`);
  await once(known, 'data');
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(known.destroyed).toBe(false);
});

it.each(['content-length', 'Transfer-Encoding', 'x, host'])(
  'does not let a request hide its own %s',
  async (named) => {
    const hits = vi.fn();
    const { port } = await site(hits);
    const { gateway: proxy, basic } = await gateway([port]);
    const socket = connect(proxy.port, '127.0.0.1');
    ending.push(async () => socket.destroy());
    socket.write(
      `GET http://a.test:${port}/ HTTP/1.1\r\nHost: a\r\nProxy-Authorization: ${basic}\r\nConnection: ${named}\r\nContent-Length: 2\r\n\r\nhi`
    );
    expect(String((await once(socket, 'data'))[0])).toContain('400');
    expect(hits).not.toHaveBeenCalled();
  }
);

it('answers when the server is gone before the policy has answered again', async () => {
  const { port, sockets } = await listen(createTcpServer());
  let slow = false;
  let found = (_: Array<{ address: string; family: number }>) => {};
  const { gateway: proxy, basic } = await gateway([port], {
    requestPolicy: {
      checkRequest: async () => {
        if (!slow) return;
        await vi.waitFor(() => expect(sockets.size).toBe(1));
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => setTimeout(resolve, 100));
      },
      checkResolvedAddresses: async () => {},
    } as SessionGatewayOptions['requestPolicy'],
    resolve: () =>
      new Promise((resolve) => {
        found = resolve;
      }),
  });
  const answer = get(proxy.port, `http://a.test:${port}/`, { 'Proxy-Authorization': basic });
  await vi.waitFor(() => expect(proxy.connections).toBe(1));
  await proxy.recheck();
  slow = true;
  found([{ address: '127.0.0.1', family: 4 }]);
  await expect(answer).rejects.toThrow('socket hang up');
});

it('delivers the end of a tunnel to a slow reader', async () => {
  const size = 3_000_000;
  const { port } = await listen(
    createTcpServer((socket) => void socket.end(Buffer.alloc(size, 'x')))
  );
  const { gateway: proxy, basic } = await gateway([port]);
  for (let round = 0; round < 10; round += 1) {
    const socket = connect(proxy.port, '127.0.0.1');
    const to = `a.test:${port}`;
    socket.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\nProxy-Authorization: ${basic}\r\n\r\n`);
    await once(socket, 'readable');
    await new Promise((resolve) => setTimeout(resolve, 50));
    let got = 0;
    for await (const chunk of socket) got += chunk.length;
    expect(got).toBeGreaterThanOrEqual(size);
  }
});

it('frees a connection whose name is never found, and limits such lookups', async () => {
  const { port } = await echo();
  let lookups = 0;
  const { gateway: proxy, basic } = await gateway([port], {
    maxConnections: 20,
    resolve: (name) => {
      if (name === 'found.test') return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
      lookups += 1;
      return new Promise(() => {});
    },
  });
  const waiting = Array.from({ length: 20 }, () => {
    const socket = connect(proxy.port, '127.0.0.1');
    socket.write(
      `CONNECT never.test:${port} HTTP/1.1\r\nHost: a\r\nProxy-Authorization: ${basic}\r\n\r\n`
    );
    return socket;
  });
  await vi.waitFor(() => expect(proxy.connections).toBe(20));
  expect(lookups).toBeLessThan(20);
  for (const socket of waiting) socket.destroy();
  await vi.waitFor(() => expect(proxy.connections).toBe(0));
});

it.each(['my_host.test', 'a.test.'])('opens a tunnel to %s', async (name) => {
  const { port } = await echo();
  const { gateway: proxy, basic } = await gateway([port]);
  expect((await tunnel(proxy.port, `${name}:${port}`, basic)).status).toBe(200);
});

it('keeps an empty query, and asks about a host in the same words again', async () => {
  const urls: string[] = [];
  const { port } = await site((incoming) => void urls.push(incoming.url ?? ''), '::1');
  const asked = new Set<string>();
  const { gateway: proxy, basic } = await gateway([port], {
    requestPolicy: {
      checkRequest: async ({ hostname }) => void asked.add(hostname),
      checkResolvedAddresses: async () => {},
    } as SessionGatewayOptions['requestPolicy'],
  });
  const path = `http://[::1]:${port}/ok?`;
  const sent = request({ port: proxy.port, path, headers: { 'Proxy-Authorization': basic } });
  sent.on('error', () => {});
  sent.end();
  await vi.waitFor(() => expect(urls).toEqual(['/ok?']));
  await proxy.recheck();
  expect([...asked]).toEqual(['[::1]']);
  sent.destroy();
});

it('ends a connection whose upload nobody reads to the end', async () => {
  const { port } = await site((_request, response) => void response.writeHead(413).end());
  const { gateway: proxy, basic } = await gateway([port]);
  const sent = request({
    port: proxy.port,
    method: 'POST',
    path: `http://a.test:${port}/`,
    headers: { 'Proxy-Authorization': basic, 'Content-Length': 50_000_000 },
  });
  sent.on('error', () => {});
  sent.write('start');
  const [response] = await once(sent, 'response');
  expect(response.headers.connection).toBe('close');
  sent.destroy();
});

it('keeps what the browser sends before its tunnel is open', async () => {
  const { port } = await echo();
  let found = (_: Array<{ address: string; family: number }>) => {};
  const { gateway: proxy, basic } = await gateway([port], {
    resolve: () =>
      new Promise((resolve) => {
        found = resolve;
      }),
  });
  const socket = connect(proxy.port, '127.0.0.1');
  ending.push(async () => socket.destroy());
  const to = `a.test:${port}`;
  socket.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\nProxy-Authorization: ${basic}\r\n\r\n`);
  await vi.waitFor(() => expect(proxy.connections).toBe(1));
  socket.write('early');
  await new Promise((resolve) => setTimeout(resolve, 50));
  found([{ address: '127.0.0.1', family: 4 }]);
  let got = '';
  socket.on('data', (chunk) => {
    got += chunk;
  });
  await vi.waitFor(() => expect(got).toMatch(/early$/));
  socket.write(' and late');
  await vi.waitFor(() => expect(got).toMatch(/early and late$/));
});
