import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { PlaywrightChromiumEngine } from './index.js';

afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform === 'win32')(
  'gives the browser no keys of the service',
  async () => {
    const secret = randomUUID();
    const ordinary = randomUUID();
    vi.stubEnv('AGENTBROWSER_API_KEYS', secret);
    vi.stubEnv('ORDINARY_SETTING', ordinary);
    const engine = new PlaywrightChromiumEngine();
    try {
      await (await engine.createSession({})).newPage();
      const browsers = execFileSync('ps', ['axeww'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\n')
        .filter((line) => line.includes(ordinary));
      expect(browsers.length).toBeGreaterThan(0);
      expect(browsers.filter((line) => line.includes(secret))).toEqual([]);
    } finally {
      await engine.close();
    }
  },
  60_000
);
