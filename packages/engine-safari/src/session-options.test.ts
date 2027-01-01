import { expect, it, vi } from 'vitest';
import { SafaridriverEngine } from './index.js';

it.each([
  [{ userAgent: 'x' }, 'userAgent'],
  [{ locale: 'fr-CA', timezoneId: 'UTC' }, 'locale, timezoneId'],
  [{ allowServiceWorkers: false }, 'allowServiceWorkers'],
  [{ downloadPolicy: { allow: true, maxBytes: 1 } }, 'downloadPolicy'],
])('refuses %j instead of ignoring it', async (options, named) => {
  const startDriver = vi.fn();
  const engine = new SafaridriverEngine({ startDriver });
  await expect(engine.createSession(options)).rejects.toMatchObject({
    code: 'ENGINE_UNSUPPORTED',
    message: expect.stringContaining(`options: ${named}.`),
  });
  expect(startDriver).not.toHaveBeenCalled();
});
