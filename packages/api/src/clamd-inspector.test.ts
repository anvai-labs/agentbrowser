import { mkdtemp, rm } from 'node:fs/promises';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type ClamdAddress,
  clamdAddressFromEnvironment,
  clamdInspector,
  clamdStartupWarning,
  clamdVersion,
  signatureDate,
} from './clamd-inspector.js';
import { DownloadInspection } from './download-inspection.js';
import { buildServer } from './server.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** Speaks clamd's side of the protocol: `reply` answers once the whole stream arrived. */
async function fakeClamd(
  reply: (socket: Socket, received: Buffer) => void,
  listen: { port: number; host: string } | { path: string } = { port: 0, host: '127.0.0.1' }
): Promise<ClamdAddress> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    let data = Buffer.alloc(0);
    let answered = false;
    socket.on('data', (part) => {
      data = Buffer.concat([data, part]);
      if (answered) return;
      const body = parse(data);
      if (body === undefined) return;
      answered = true;
      reply(socket, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(listen, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return 'path' in listen
    ? listen
    : { host: listen.host, port: (server.address() as AddressInfo).port };
}

/** The streamed file, or undefined while the request is incomplete. */
function parse(data: Buffer): Buffer | undefined {
  const command = data.subarray(0, data.indexOf(0) + 1).toString();
  if (command === 'zVERSION\0') return Buffer.alloc(0);
  if (command !== 'zINSTREAM\0') return undefined;
  const chunks: Buffer[] = [];
  for (let at = command.length; at + 4 <= data.length; ) {
    const size = data.readUInt32BE(at);
    if (size === 0) return Buffer.concat(chunks);
    if (at + 4 + size > data.length) return undefined;
    chunks.push(data.subarray(at + 4, at + 4 + size));
    at += 4 + size;
  }
  return undefined;
}

const scan = (address: ClamdAddress, bytes: Uint8Array = Buffer.from('file'), timeoutMs = 2000) => {
  const inspection = new DownloadInspection([clamdInspector(address)], { timeoutMs });
  const file = { bytes, contentType: 'text/plain', sessionId: 's' };
  return inspection
    .reserve(file, (slot) => inspection.inspect(file, new AbortController().signal, slot))
    .then((reserved) => reserved?.result);
};
const answering = (text: string) => fakeClamd((socket) => socket.write(`${text}\0`));

it('streams the whole file and accepts an exact OK, over TCP and a Unix socket', async () => {
  const bytes = Buffer.alloc(300_000, 'abc');
  const seen: Buffer[] = [];
  const reply = (socket: Socket, received: Buffer) => {
    seen.push(received);
    // Split, as a network may do.
    socket.write('stream: ');
    setTimeout(() => socket.write('OK\0'), 10);
  };
  expect(await scan(await fakeClamd(reply), bytes)).toEqual({ scan: 'clean' });
  if (process.platform !== 'win32') {
    const directory = await mkdtemp(join(tmpdir(), 'clamd-'));
    cleanups.push(() => rm(directory, { recursive: true }));
    const path = join(directory, 's');
    expect(await scan(await fakeClamd(reply, { path }), bytes)).toEqual({ scan: 'clean' });
  }
  expect(seen.every((received) => received.equals(bytes))).toBe(true);
  expect(await scan(await fakeClamd(reply), new Uint8Array())).toEqual({ scan: 'clean' });
});

it.each([
  ['stream: Win.Test.EICAR_HDB-1 FOUND', 'download.infected', 'Win.Test.EICAR_HDB-1'],
  ['INSTREAM size limit exceeded. ERROR', 'download.unscannable', 'too-large'],
  ['stream: Heuristics.Limits.Exceeded.MaxScanSize FOUND', 'download.unscannable', 'too-large'],
  ['stream: Heuristics.Encrypted.Zip FOUND', 'download.unscannable', 'encrypted'],
])('reads the reply %s', async (text, rule, finding) => {
  expect(await scan(await answering(text))).toMatchObject({ refusal: { rule, finding } });
});

it.each([
  ['an unknown command', () => answering('UNKNOWN COMMAND')],
  ['an error', () => answering("stream: Can't allocate memory ERROR")],
  [
    'OK before the file was sent',
    async () => {
      const server = createServer((socket) => {
        socket.on('error', () => {});
        socket.write('stream: OK\0');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanups.push(async () => server.close());
      return { host: '127.0.0.1', port: (server.address() as AddressInfo).port };
    },
    Buffer.alloc(10_000_000),
  ],
  ['text around OK', () => answering('stream: OK stream: OK')],
  ['an empty reply', () => answering('')],
  ['OK without its terminator', () => fakeClamd((socket) => socket.end('stream: OK'))],
  ['a hang-up', () => fakeClamd((socket) => socket.destroy())],
  ['an endless reply', () => fakeClamd((socket) => socket.write('x'.repeat(10_000)))],
  ['silence', () => fakeClamd(() => {})],
  ['nobody listening', async () => ({ host: '127.0.0.1', port: 1 })],
])('refuses the file after %s', async (_what, address, bytes?: Buffer) => {
  expect(await scan(await address(), bytes, 200)).toMatchObject({
    refusal: { rule: 'download.scanner-unavailable' },
  });
});

it('reads how old the signatures are', async () => {
  const address = await answering('ClamAV 1.4.1/27500/Fri Jan  1 09:15:00 2027');
  const version = await clamdVersion(address, new AbortController().signal);
  expect(signatureDate(version)?.getFullYear()).toBe(2027);
  expect(signatureDate('ClamAV 1.4.1')).toBeUndefined();
});

it('accepts a local address and refuses anything else unless allowed', () => {
  const parse = (AGENTBROWSER_CLAMD?: string, AGENTBROWSER_CLAMD_ALLOW_REMOTE?: string) =>
    clamdAddressFromEnvironment({ AGENTBROWSER_CLAMD, AGENTBROWSER_CLAMD_ALLOW_REMOTE });
  expect(parse()).toBeUndefined();
  expect(parse(' ')).toBeUndefined();
  if (process.platform === 'win32') expect(() => parse('\\\\other\\pipe\\clamd')).toThrow();
  else expect(parse('/run/clamd.sock')).toEqual({ path: '/run/clamd.sock' });
  expect(parse('tcp://localhost:3310')).toEqual({ host: '127.0.0.1', port: 3310 });
  expect(parse('tcp://127.0.0.1:3310')).toEqual({ host: '127.0.0.1', port: 3310 });
  expect(parse('tcp://[::1]:3310')).toEqual({ host: '::1', port: 3310 });
  expect(() => parse('tcp://scanner.example:3310')).toThrow('ALLOW_REMOTE');
  expect(() => parse('tcp://127.0.0.1.evil.example:3310')).toThrow('ALLOW_REMOTE');
  expect(parse('tcp://scanner.example:3310', '1')).toEqual({ host: 'scanner.example', port: 3310 });
  for (const bad of [
    'clamd.sock',
    'tcp://127.0.0.1',
    'http://127.0.0.1:3310',
    'tcp://u:p@127.0.0.1:1',
  ])
    expect(() => parse(bad)).toThrow('AGENTBROWSER_CLAMD must be');
});

it('tells the operator at startup when files are not scanned properly', async () => {
  const now = new Date('2027-01-10').getTime();
  const warn = (address?: ClamdAddress) => clamdStartupWarning(address, now);
  expect(await warn()).toContain('not scanned');
  expect(await warn({ host: '127.0.0.1', port: 1 })).toContain('does not answer');
  expect(await warn(await answering('ClamAV 1.4.1'))).toContain('how old');
  expect(await warn(await answering('COMMAND UNAVAILABLE'))).toContain('EnableVersionCommand');
  expect(await warn(await answering('ClamAV 1/2/Fri Jan  1 09:15:00 2027'))).toContain('8 days');
  expect(await warn(await answering('ClamAV 1/2/Sat Jan  9 09:15:00 2027'))).toBeUndefined();
});

it('scans through the server when configured, and keeps sessions off the scanner', async () => {
  const address = await answering('stream: Eicar-Test FOUND');
  const { port } = address as { port: number };
  vi.stubEnv('AGENTBROWSER_CLAMD', `tcp://127.0.0.1:${port}`);
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', '1');
  cleanups.push(async () => vi.unstubAllEnvs());
  const server = await buildServer({
    engine: new FakeEngine(),
    downloader: async () => ({ bytes: Buffer.from('x'), contentType: 'text/plain' }),
  });
  cleanups.push(async () => server.close());
  const post = (url: string, payload: object) =>
    server.inject({ method: 'POST', url: `/v1${url}`, payload });
  const { sessionId } = (
    await post('/sessions', { tenantId: 'local', policy: { allowDownloads: true } })
  ).json();
  const { pageId } = (await post(`/sessions/${sessionId}/pages`, {})).json();
  const page = `/sessions/${sessionId}/pages/${pageId}`;
  const refused = await post(`${page}/download`, { url: 'https://example.com/a' });
  expect(refused.statusCode).toBe(403);
  expect(refused.json().error).toMatchObject({
    code: 'DOWNLOAD_BLOCKED',
    details: { rule: 'download.infected', finding: 'Eicar-Test', inspector: 'clamav' },
  });
  const visit = await post(`${page}/navigate`, { url: `http://127.0.0.1:${port}/` });
  expect(visit.statusCode).toBe(403);
  expect(visit.json().error.details.rule).toBe('floor.self');
});

// CI starts a real daemon whose only signature is the harmless EICAR test file.
it.skipIf(!process.env.AGENTBROWSER_TEST_CLAMD)('agrees with a real clamd', async () => {
  const address = { path: process.env.AGENTBROWSER_TEST_CLAMD ?? '' };
  const eicar = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'];
  expect(await scan(address, Buffer.from(eicar.join('')))).toMatchObject({
    refusal: { rule: 'download.infected' },
  });
  expect(await scan(address, Buffer.alloc(200_000, 'harmless'))).toEqual({ scan: 'clean' });
  expect(await clamdVersion(address, AbortSignal.timeout(2000))).toMatch(/^ClamAV /);
});
