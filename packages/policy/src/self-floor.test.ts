import { describe, expect, it } from 'vitest';
import { FloorPolicy, metadataFloor, selfFloor } from './floor-policy.js';
import { NetworkPolicy } from './network-policy.js';

const OWN = 5709;
const LAN = ['192.168.1.20', 'fd12::20'];
const REFUSED = { code: 'POLICY_DENIED', details: { rule: 'floor.self' } };

const floor = (ports = new Set([OWN])) =>
  new FloorPolicy(new NetworkPolicy({}), [
    metadataFloor,
    selfFloor(
      () => ports,
      // As a kernel answers: a mapped address is its IPv4 address.
      async (address) => LAN.includes(address.replace('::ffff:', ''))
    ),
  ]);
const request = (host: string, port: number) => ({
  hostname: host,
  url: `http://${host}:${port}/`,
});

describe('selfFloor', () => {
  it.each([
    'localhost',
    'app.localhost',
    'LOCALHOST.',
    '127.0.0.1',
    '127.9.9.9',
    '0.0.0.0',
    '[::1]',
    '[::]',
    '[::ffff:127.0.0.1]',
    '192.168.1.20',
    '[fd12::20]',
    '[::ffff:192.168.1.20]',
    '[64:ff9b::c0a8:114]',
    '[2002:c0a8:114::]',
  ])('refuses its own port on %s, over a policy that allows everything', async (host) => {
    await expect(floor().checkRequest(request(host, OWN))).rejects.toMatchObject(REFUSED);
    await expect(floor().checkRequest(request(host, 3000))).resolves.toBeUndefined();
  });

  it('refuses a name that resolves to this machine', async () => {
    const check = (address: string, port?: number) =>
      floor().checkResolvedAddresses(['93.184.216.34', address], {
        hostname: 'rebind.example',
        ...(port !== undefined ? { port } : {}),
      });
    for (const address of ['127.0.0.1', '::1', ...LAN])
      await expect(check(address, OWN)).rejects.toMatchObject(REFUSED);
    await expect(check('127.0.0.1', 3000)).resolves.toBeUndefined();
    await expect(check('93.184.216.34', OWN)).resolves.toBeUndefined();
  });

  it('checks redirect hops', async () => {
    await expect(
      floor().checkRedirectChain?.([{ url: `http://127.0.0.1:${OWN}/v1/sessions` }])
    ).rejects.toMatchObject(REFUSED);
  });

  it('leaves the same port on other machines alone', async () => {
    for (const host of ['example.com', '192.168.1.21'])
      await expect(floor().checkRequest(request(host, OWN))).resolves.toBeUndefined();
  });

  it('sees a port registered after the session was created', async () => {
    const ports = new Set<number>();
    const policy = floor(ports);
    await expect(policy.checkRequest(request('127.0.0.1', OWN))).resolves.toBeUndefined();
    ports.add(OWN);
    await expect(policy.checkRequest(request('127.0.0.1', OWN))).rejects.toMatchObject(REFUSED);
  });
});
