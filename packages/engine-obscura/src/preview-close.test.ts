import type { EgressProxy } from '@agentbrowser/engine';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { expect, it, vi } from 'vitest';
import { ObscuraPreviewEngine } from './preview.js';

const events: string[] = [];
vi.mock('./launcher.js', () => ({
  startObscura: async () => ({
    wsEndpoint: 'ws://127.0.0.1:1/',
    port: 1,
    headers: {},
    exited: new Promise(() => {}),
    stop: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      events.push('ended');
    },
  }),
}));

it('closes when the browser fails at it before the process has ended', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  vi.spyOn(PlaywrightChromiumEngine.prototype, 'createSession').mockResolvedValue({
    id: 's',
    close: async () => {
      events.push('failed');
      throw new Error('browser has been closed');
    },
  } as never);
  try {
    const proxy = { server: 'http://127.0.0.1:1', username: 'u', password: 'p' } as EgressProxy;
    const session = await new ObscuraPreviewEngine('/obscura').createSession({
      egressProxy: proxy,
    });
    await session.close();
    expect(events).toEqual(['failed', 'ended']);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
    vi.restoreAllMocks();
  }
});
