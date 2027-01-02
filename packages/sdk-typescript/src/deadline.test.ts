import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { AgentBrowserClient } from './client.js';

describe('complete HTTP deadline and error envelope', () => {
  it.each([200, 403])('times out during a slow %s response body', async (status) => {
    const server = createServer((_request, response) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.flushHeaders();
      const timer = setTimeout(() => response.end('{}'), 500);
      response.on('close', () => clearTimeout(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing address');
      const client = new AgentBrowserClient({
        baseUrl: `http://127.0.0.1:${address.port}`,
        timeout: 100,
      });
      await expect(client.sessions.get('test')).rejects.toMatchObject({
        code: 'TIMEOUT',
        retryable: false,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('downloads', () => {
  const waits = async (options: { timeout?: number }, saveTo?: string) => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }))
    );
    try {
      const { sessions } = new AgentBrowserClient({ baseUrl: 'http://test.invalid', ...options });
      await sessions.collectDownload('s', 'p', 'd', saveTo === undefined ? {} : { saveTo });
      return timers.mock.calls[0]?.[1];
    } finally {
      vi.unstubAllGlobals();
      timers.mockRestore();
    }
  };

  it('waits longer only for a file that can be large, and never longer than the caller chose', async () => {
    expect(await waits({})).toBe(30_000);
    expect(await waits({}, '/inbox')).toBe(290_000);
    expect(await waits({ timeout: 1000 }, '/inbox')).toBe(1000);
  });
});
