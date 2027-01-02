import { createServer, get } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, expect, it } from 'vitest';
import { AgentBrowserClient } from '../../sdk-typescript/src/client.js';
import { startServer } from './server.js';

const HEADER = 'x-agentbrowser-protocol';
const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

it('refuses a client of another protocol before anything happens, and lets others work', async () => {
  const app = await startServer({ engine: new FakeEngine(), port: 0 });
  closing.push(() => app.close());
  const create = (protocol: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/sessions',
      headers: { [HEADER]: protocol },
      payload: {},
    });
  const refused = await create('2');
  expect(refused.statusCode).toBe(400);
  expect(refused.headers[HEADER]).toBe('1');
  expect(refused.json().error).toMatchObject({
    code: 'PROTOCOL_MISMATCH',
    message: expect.stringContaining('Update the service'),
  });
  expect((await app.inject({ url: '/v1/sessions' })).json().sessions).toEqual([]);
  for (const headers of [{ [HEADER]: '1' }, {}])
    expect((await app.inject({ url: '/v1/sessions', headers })).statusCode).toBe(200);
  const health = await app.inject({ url: '/health', headers: { [HEADER]: '2' } });
  expect(health.statusCode).toBe(200);

  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  expect(
    (await new AgentBrowserClient({ baseUrl }).sessions.create({ tenantId: 'a' })).sessionId
  ).toBeTruthy();
});

it('refuses other spellings of a path, and lets an allowed page read the refusal', async () => {
  const origin = 'https://app.example';
  const app = await startServer({ engine: new FakeEngine(), port: 0, corsOrigin: [origin] });
  closing.push(() => app.close());
  for (const url of ['/%761/sessions', '/v%31/sessions', '/v1/unknown'])
    expect((await app.inject({ url, headers: { [HEADER]: '2' } })).json().error.code).toBe(
      'PROTOCOL_MISMATCH'
    );
  const refused = await app.inject({ url: '/v1/sessions', headers: { [HEADER]: '2', origin } });
  expect(refused.statusCode).toBe(400);
  expect(refused.headers['access-control-allow-origin']).toBe(origin);
});

it('closes the socket of a refused upgrade, so that the service can stop', async () => {
  const app = await startServer({ engine: new FakeEngine(), port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const answer = await new Promise<string>((resolve, reject) => {
    let text = '';
    const socket = connect(port, '127.0.0.1', () =>
      socket.write(
        `GET /v1/sessions/x/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${HEADER}: 2\r\n\r\n`
      )
    );
    socket.on('data', (data) => {
      text += data;
    });
    socket.on('close', () => resolve(text));
    socket.on('error', reject);
  });
  expect(answer).toContain('PROTOCOL_MISMATCH');
  await app.close();
});

it('numbers the live stream of refused destinations', async () => {
  const app = await startServer({ engine: new FakeEngine(), port: 0 });
  closing.push(() => app.close());
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { sessionId } = await new AgentBrowserClient({ baseUrl }).sessions.create({
    tenantId: 'a',
    mode: 'bounty',
    policy: { scope: { allowedHosts: ['app.example'] } },
  });
  const header = await new Promise((resolve, reject) => {
    const request = get(`${baseUrl}/v1/sessions/${sessionId}/scope/trace`, (response) => {
      resolve([response.headers['content-type'], response.headers[HEADER]]);
      request.destroy();
    }).on('error', reject);
  });
  expect(header).toEqual([expect.stringContaining('text/event-stream'), '1']);
});

it.each([
  ['a write that an old service check let through', 200, '{"sessionId":"s"}', true],
  [
    'the refusal of the service',
    400,
    '{"error":{"code":"PROTOCOL_MISMATCH","message":"no"}}',
    false,
  ],
])('says whether %s may have run', async (_name, status, body, uncertain) => {
  const server = createServer((_request, response) =>
    response.writeHead(status, { [HEADER]: '2' }).end(body)
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closing.push(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const error = await new AgentBrowserClient({ baseUrl }).sessions.create({}).catch((e) => e);
  expect(error.code).toBe('PROTOCOL_MISMATCH');
  expect(error.message.includes('may have executed')).toBe(uncertain);
});

it('tells the user of an old client to update it, whatever the newer service answers', async () => {
  for (const [protocol, code] of [
    ['2', 'PROTOCOL_MISMATCH'],
    [undefined, 'UNKNOWN_ERROR'],
  ] as const) {
    const seen: unknown[] = [];
    const server = createServer((request, response) => {
      seen.push(request.headers[HEADER]);
      response.writeHead(418, protocol ? { [HEADER]: protocol } : {}).end('not JSON');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closing.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await expect(new AgentBrowserClient({ baseUrl }).sessions.create({})).rejects.toMatchObject({
      code,
    });
    expect(seen).toEqual(['1']);
  }
});
