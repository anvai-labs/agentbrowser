import { hostname } from 'node:os';
import { expect, it } from 'vitest';
import { isOnThisMachine, upstreamProxyFromEnvironment } from './upstream-proxy-config.js';

const read = (address?: string, names?: string) =>
  upstreamProxyFromEnvironment({
    AGENTBROWSER_UPSTREAM_PROXY: address,
    AGENTBROWSER_UPSTREAM_PROXY_NAMES: names,
  });

it('reads the address, the login and who looks up names', () => {
  expect(read()).toBeUndefined();
  expect(read(' http://proxy.test:3128 ')).toEqual({
    hostname: 'proxy.test',
    port: 3128,
    names: 'here',
  });
  expect(read('http://me:p%40ss@[::1]', 'proxy')).toEqual({
    hostname: '::1',
    port: 80,
    authorization: `Basic ${Buffer.from('me:p@ss').toString('base64')}`,
    names: 'proxy',
  });
});

it.each([
  ['https://me:secret@proxy.test'],
  ['socks5://me:secret@proxy.test'],
  ['http://me:secret@proxy.test/path'],
  ['http://me:%secret@proxy.test'],
  ['secret'],
  ['http://me:secret@proxy.test:0'],
])('refuses %j without repeating it', (address) => {
  expect(() => read(address)).toThrow('AGENTBROWSER_UPSTREAM_PROXY');
  expect(() => read(address)).not.toThrow('secret');
});

it('refuses other ways to look up names, and names without a proxy', () => {
  expect(() => read('http://proxy.test', 'no')).toThrow("must be 'here'");
  expect(() => read(undefined, 'proxy')).toThrow('requires');
});

it('keeps a password without a name', () => {
  expect(read('http://:word@proxy.test')?.authorization).toBe(
    `Basic ${Buffer.from(':word').toString('base64')}`
  );
});

it.each([
  ['localhost', true],
  ['127.0.0.1', true],
  [hostname(), true],
  ['192.0.2.1', false],
  ['gone.invalid', false],
])('knows whether %s is this machine', async (name, here) => {
  expect(await isOnThisMachine({ hostname: name, port: 1, names: 'here' })).toBe(here);
});
