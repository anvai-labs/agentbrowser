import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it } from 'vitest';
import { preflight } from './engine-preflight.js';

it.each([false, true])(
  'starts the browser that sessions will get (proxy: %s)',
  async (on) => {
    const engine = new PlaywrightChromiumEngine({ egressProxy: on });
    try {
      await preflight(engine);
    } finally {
      await engine.close();
    }
  },
  30_000
);

it('fails when no browser starts', async () => {
  const engine = new FakeEngine();
  engine.createSession = () => Promise.reject(new Error('no browser'));
  await expect(preflight(engine)).rejects.toThrow('no browser');
});
