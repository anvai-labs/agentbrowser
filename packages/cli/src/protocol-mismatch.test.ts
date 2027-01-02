import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { CliClient } from './cli.js';
import { buildCapturedCli } from './test-support/captured-cli.js';

it('operator commands send the protocol, and do not call a mismatched answer a success', async () => {
  const sent: unknown[] = [];
  const server = createServer((request, response) => {
    sent.push(request.headers['x-agentbrowser-protocol']);
    response.writeHead(200, { 'x-agentbrowser-protocol': '2' }).end('{"new":"shape"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(join(tmpdir(), 'cli-protocol-'));
  try {
    const keys = join(dir, 'keys');
    await writeFile(keys, 'op-key-one-aaaaaaaa:acme\n', { mode: 0o600 });
    const { cli, out, err } = buildCapturedCli(() => ({}) as CliClient);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const code = await cli.run([
      '--base-url',
      baseUrl,
      '--operator-key-file',
      keys,
      'operator',
      'login-browser',
      'reset',
    ]);
    expect([code !== 0, sent, out.join('')]).toEqual([true, ['1'], '']);
    expect(err.join('')).toMatch(/Update the client .* may have executed/s);
  } finally {
    server.close();
    await rm(dir, { recursive: true });
  }
});
