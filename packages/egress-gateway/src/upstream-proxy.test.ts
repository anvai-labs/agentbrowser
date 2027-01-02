import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { ConnectionAuthority, ConnectionBudget, type UpstreamProxy } from './index.js';

const ending: Array<() => void> = [];
afterEach(() => {
  for (const end of ending.splice(0)) end();
});

async function listen(answer: (socket: Socket) => void): Promise<number> {
  const server: Server = createServer((socket) => {
    socket.on('error', () => {});
    ending.push(() => socket.destroy());
    answer(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ending.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

/** A proxy that sends each tunnel to `target`, or answers what it is told to. */
async function setup(
  names: UpstreamProxy['names'],
  options: { answer?: (request: string) => string | undefined; addresses?: string[] } = {}
) {
  const echo = await listen((socket) => {
    socket.write('hello ');
    socket.pipe(socket);
  });
  const asked: string[] = [];
  const port = await listen((socket) => {
    socket.once('data', (data) => {
      const request = data.toString();
      asked.push(request);
      const answer = options.answer?.(request);
      if (answer === 'silence') return;
      if (answer !== undefined) return void socket.end(answer);
      const site = connect(echo, '127.0.0.1');
      site.on('error', () => {});
      // In two parts, and the second with the first data of the site.
      socket.write('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nX-Proxy: ');
      site.once('data', (first) => {
        socket.write(`yes\r\n\r\n${first}`);
        site.pipe(socket);
        socket.pipe(site);
      });
    });
  });
  const checked: string[][] = [];
  const looked: string[] = [];
  const dependencies = {
    resolve: async (hostname) => {
      looked.push(hostname);
      const found = options.addresses ?? ['8.8.8.8'];
      return found.map((address) => ({ address, family: 4 }));
    },
    upstream: { hostname: '127.0.0.1', port, authorization: 'Basic x', names },
  };
  const authority = new ConnectionAuthority(
    {
      mode: 'tunnel',
      policy: {
        checkDestination: async () => {},
        checkResolvedAddresses: async (addresses) => void checked.push([...addresses]),
      },
      admission: new ConnectionBudget().createSessionScope(),
    },
    dependencies
  );
  ending.push(() => authority.revoke());
  const open = (hostname: string, to = 443) =>
    authority.connect(
      { kind: 'tunnel', hostname, port: to },
      { deadline: performance.now() + 5_000 }
    );
  const requests = new ConnectionAuthority(
    {
      policy: {
        checkRequest: async () => {},
        checkResolvedAddresses: async (addresses) => void checked.push([...addresses]),
      },
      admission: new ConnectionBudget().createSessionScope(),
    },
    dependencies
  );
  ending.push(() => requests.revoke());
  const visit = (url: string) => {
    const { hostname, port: to } = new URL(url);
    return requests.connect(
      { kind: 'request', url, hostname, port: Number(to) },
      { deadline: performance.now() + 5_000 }
    );
  };
  return { open, visit, asked, checked, looked, echo, authority };
}

const read = async (socket: Socket, length: number) => {
  let text = '';
  while (text.length < length) text += (await once(socket, 'data'))[0];
  return text;
};

it('looks up and checks the address, and asks the proxy for just that one', async () => {
  const { open, asked, checked } = await setup('here', { addresses: ['8.8.8.8'] });
  const { socket, endpoint } = await open('a.test');
  socket.write('world');
  expect(await read(socket, 11)).toBe('hello world');
  expect(asked).toEqual([
    'CONNECT 8.8.8.8:443 HTTP/1.1\r\nHost: 8.8.8.8:443\r\nProxy-Authorization: Basic x\r\n\r\n',
  ]);
  expect(checked).toEqual([['8.8.8.8']]);
  expect(endpoint).toEqual({ address: '8.8.8.8', port: 443 });
});

it('leaves names to the proxy when told to, and claims no address', async () => {
  const { open, asked, checked, looked } = await setup('proxy');
  const { socket, endpoint } = await open('a.test');
  expect(await read(socket, 6)).toBe('hello ');
  expect(asked[0]).toContain('CONNECT a.test:443 ');
  expect([checked, looked]).toEqual([[], []]);
  expect(endpoint).toEqual({ port: 443 });
});

it.each(['here', 'proxy'] as const)('connects to this machine directly (%s)', async (names) => {
  const { open, visit, asked, checked, echo } = await setup(names, { addresses: ['127.0.0.1'] });
  for (const name of ['localhost', 'localhost.', '127.0.0.1']) {
    const { socket } = await open(name, echo);
    expect(await read(socket, 6)).toBe('hello ');
  }
  const { socket } = await visit(`http://x.localhost.:${echo}/`);
  expect(await read(socket, 6)).toBe('hello ');
  expect(asked).toEqual([]);
  expect(checked).toHaveLength(4);
});

it.each(['HTTP/1.1 502 No\r\n\r\n', 'silence'])(
  'tries the next address after %j',
  async (first) => {
    const { open, asked } = await setup('here', {
      addresses: ['8.8.8.8', '8.8.4.4'],
      answer: (request) => (request.includes('8.8.8.8') ? first : undefined),
    });
    const { endpoint } = await open('a.test');
    expect(endpoint.address).toBe('8.8.4.4');
    expect(asked).toHaveLength(2);
  }
);

it.each(['HTTP/1.1 407 Secret\r\n\r\n', '', 'nonsense\r\n\r\n', 'x'.repeat(20_000)])(
  'fails closed when the proxy answers %.20j',
  async (answer) => {
    const { open, authority } = await setup('proxy', { answer: () => answer });
    const failure = await open('a.test').catch((error) => error);
    expect(failure).toMatchObject({ details: { failure: 'connection_refused' } });
    expect(JSON.stringify([failure.message, failure.details])).not.toContain('Secret');
    authority.revoke();
    await authority.closed;
  }
);
