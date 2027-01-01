import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { NetworkPolicy } from '@agentbrowser/policy';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it } from 'vitest';
import { isMachineAddress } from './floor.js';
import { startServer } from './server.js';

it('recognizes this machine by what the kernel lets it bind', async () => {
  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter(({ address }) => !address.startsWith('fe80'));
  for (const { address, family } of addresses)
    expect([address, await isMachineAddress(address, family === 'IPv4' ? 4 : 6)]).toEqual([
      address,
      true,
    ]);
  for (const { address } of addresses.filter(({ family }) => family === 'IPv4'))
    expect([address, await isMachineAddress(`::ffff:${address}`, 6)]).toEqual([address, true]);
  expect(await isMachineAddress('::ffff:93.184.216.34', 6)).toBe(false);
  expect(await isMachineAddress('93.184.216.34', 4)).toBe(false);
  expect(await isMachineAddress('2606:4700::1111', 6)).toBe(false);
});

it('keeps sessions off the service and the attached Chrome, whatever the policy allows', async () => {
  const app = await startServer({
    engine: new FakeEngine(),
    port: 0,
    networkPolicy: new NetworkPolicy({}),
    operatorCdp: { allowUnenforcedEgress: true, endpoint: 'http://127.0.0.1:9333' },
  });
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const { sessionId } = (await post('/v1/sessions', { tenantId: 'local' })).json();
    const { pageId } = (await post(`/v1/sessions/${sessionId}/pages`, {})).json();
    const open = (port: number) =>
      post(`/v1/sessions/${sessionId}/pages/${pageId}/navigate`, {
        url: `http://127.0.0.1:${port}/health`,
      });
    const own = (app.server.address() as AddressInfo).port;
    for (const port of [own, 9333]) {
      const refused = await open(port);
      expect(refused.json()).toMatchObject({
        error: { code: 'POLICY_DENIED', details: { rule: 'floor.self' } },
      });
    }
    expect((await open(3000)).statusCode).toBe(200);

    const check = async (target: string, port: number) =>
      (await post('/v1/policy/check', { action: 'request', target, port })).json().answers[0];
    for (const target of ['127.0.0.1', 'app.localhost', '\u24dbocalhost', '[::1]'])
      expect((await check(target, own)).answer.decision).toMatchObject({
        allowed: false,
        ruleMatched: 'floor.self',
      });
    expect((await check('example.com', own)).answer.decision.ruleMatched).not.toBe('floor.self');
  } finally {
    await app.close();
  }
});
