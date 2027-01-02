import { type AddressInfo, connect } from 'node:net';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it } from 'vitest';
import { startServer } from './server.js';

it('closes the socket of an upgrade that it refuses, so that the service can stop', async () => {
  const app = await startServer({ engine: new FakeEngine(), port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const answer = await new Promise<string>((resolve, reject) => {
    let text = '';
    const socket = connect(port, '127.0.0.1', () =>
      socket.write(
        [
          'GET /v1/sessions/x/events HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Origin: https://other.example',
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '\r\n',
        ].join('\r\n')
      )
    );
    socket.setTimeout(3000, () => socket.destroy(new Error(`still open after: ${text}`)));
    socket.on('data', (data) => {
      text += data;
    });
    socket.on('close', () => resolve(text));
    socket.on('error', reject);
  });
  expect(answer).toMatch(/^HTTP\/1.1 403 [\s\S]*FORBIDDEN/);
  await app.close();
});
