import { describe, expect, it, vi } from 'vitest';
import { type EgressExceptionContext, NetworkPolicy, SessionHostPolicy } from './network-policy.js';

const LOCALHOST_DUAL_STACK = ['::1', '127.0.0.1'];

const guarded = (exceptions: ConstructorParameters<typeof NetworkPolicy>[0] = {}) =>
  new NetworkPolicy({
    blockLoopback: true,
    blockPrivateIPs: true,
    blockMetadata: true,
    ...exceptions,
  });

describe('loopback addresses are decided by the loopback rule only', () => {
  it('admits dual-stack localhost once loopback is allowed', async () => {
    const byFlag = guarded({ blockLoopback: false });
    const byHook = guarded({
      exceptions: { allowLoopback: () => true, allowPrivate: () => false },
    });
    for (const policy of [byFlag, byHook]) {
      await expect(policy.checkRequest({ hostname: '[::1]' })).resolves.toBeUndefined();
      await expect(policy.checkResolvedAddresses(LOCALHOST_DUAL_STACK)).resolves.toBeUndefined();
    }
  });

  it('still refuses it while loopback is blocked, whatever private ranges are allowed', async () => {
    const policy = guarded({ allowedPrivateCIDRs: ['::/0'] });
    await expect(policy.checkResolvedAddresses(['::1'])).rejects.toMatchObject({
      details: { rule: 'resolvedLoopback' },
    });
  });

  it('never lets a loopback exception admit a private address', async () => {
    const policy = guarded({ blockLoopback: false });
    for (const address of ['10.0.0.1', 'fd12::1', '64:ff9b:1:7f00:0:100::']) {
      await expect(policy.checkResolvedAddresses([address])).rejects.toMatchObject({
        details: { rule: 'resolvedPrivate' },
      });
    }
  });
});

describe('egress questions name the destination', () => {
  const recording = () => {
    const asked: EgressExceptionContext[] = [];
    const record = (context: EgressExceptionContext) => {
      asked.push(context);
      return true;
    };
    return { asked, exceptions: { allowLoopback: record, allowPrivate: record } };
  };

  it('carries the requested host and effective port in both phases', async () => {
    const { asked, exceptions } = recording();
    const policy = guarded({ exceptions });
    await policy.checkRequest({ hostname: 'localhost', url: 'http://localhost:3000/a' });
    await policy.checkResolvedAddresses(['127.0.0.1'], { hostname: 'localhost', port: 3000 });
    expect(asked).toMatchObject([
      { phase: 'hostname', target: 'localhost', host: 'localhost', port: 3000 },
      { phase: 'resolved', target: '127.0.0.1', host: 'localhost', port: 3000 },
    ]);
  });

  it.each([
    ['http://localhost/', 80],
    ['https://localhost/', 443],
    ['ws://localhost/', 80],
    ['wss://localhost/', 443],
  ])('uses the scheme default port for %s', async (url, port) => {
    const { asked, exceptions } = recording();
    await guarded({ exceptions }).checkRequest({ hostname: 'localhost', url });
    expect(asked[0]?.port).toBe(port);
  });

  it('omits what it does not know instead of guessing', async () => {
    const { asked, exceptions } = recording();
    const policy = guarded({ exceptions });
    await policy.checkRequest({ hostname: 'localhost' });
    await policy.checkResolvedAddresses(['127.0.0.1']);
    expect(asked[0]).not.toHaveProperty('port');
    expect(asked[1]).not.toHaveProperty('host');
    expect(asked[1]).not.toHaveProperty('port');
  });

  it('survives the session wrapper and the gateway snapshot', async () => {
    const { asked, exceptions } = recording();
    const session = new SessionHostPolicy(guarded({ exceptions }), {});
    const destination = { hostname: 'localhost', port: 3000 };
    await session.checkResolvedAddresses(['127.0.0.1'], destination);
    const { destinationPolicy } = session.snapshotForGateway({ allowedPorts: [3000] });
    await destinationPolicy.checkDestination(destination);
    await destinationPolicy.checkResolvedAddresses(['127.0.0.1'], destination);
    expect(asked).toHaveLength(3);
    for (const context of asked) expect(context).toMatchObject({ host: 'localhost', port: 3000 });
  });
});

describe('one spelling per host', () => {
  it('asks about the same host however the request spells it', async () => {
    const asked: EgressExceptionContext[] = [];
    const policy = guarded({
      exceptions: {
        allowLoopback: () => true,
        allowPrivate: () => true,
        allowRequest: (context) => {
          asked.push(context);
          return true;
        },
      },
    });
    for (const hostname of ['Evil.Example', 'evil.example.', 'evil.example..']) {
      await policy.checkRequest({ hostname });
      await policy.checkResolvedAddresses(['93.184.216.34'], { hostname });
    }
    expect(new Set(asked.map(({ host }) => host))).toEqual(new Set(['evil.example']));
    expect(asked[2]?.target).toBe('evil.example');

    asked.length = 0;
    await policy.checkRequest({ hostname: '[::1]' });
    await policy.checkResolvedAddresses(['::1'], { hostname: '::1' });
    expect(asked.map(({ host }) => host)).toEqual(['::1', '::1']);
  });

  it('applies loopback and session host rules to a trailing dot', async () => {
    await expect(guarded().checkRequest({ hostname: 'localhost.' })).rejects.toMatchObject({
      details: { rule: 'blockLoopback' },
    });
    const session = new SessionHostPolicy(guarded(), { blockedHosts: ['evil.example'] });
    await expect(session.checkRequest({ hostname: 'evil.example.' })).rejects.toMatchObject({
      details: { rule: 'sessionBlockedHosts' },
    });
  });
});

describe('the operator can refuse any destination', () => {
  const refusing = (match: (context: EgressExceptionContext) => boolean) =>
    guarded({
      exceptions: {
        allowLoopback: () => true,
        allowPrivate: () => true,
        allowRequest: (context) => !match(context),
      },
    });

  it('refuses a public host by name and by resolved address', async () => {
    const policy = refusing(({ target }) => ['evil.example', '93.184.216.34'].includes(target));
    await expect(policy.checkRequest({ hostname: 'evil.example' })).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      details: { rule: 'requestForbidden' },
    });
    await expect(policy.checkResolvedAddresses(['93.184.216.34'])).rejects.toMatchObject({
      details: { rule: 'requestForbidden' },
    });
    await expect(policy.checkRequest({ hostname: 'good.example' })).resolves.toBeUndefined();
  });

  it('applies on top of a loopback exception', async () => {
    const policy = refusing(({ port }) => port === 5432);
    await expect(
      policy.checkRequest({ hostname: '127.0.0.1', url: 'http://127.0.0.1:5432/' })
    ).rejects.toMatchObject({ details: { rule: 'requestForbidden' } });
    await expect(
      policy.checkRequest({ hostname: '127.0.0.1', url: 'http://127.0.0.1:3000/' })
    ).resolves.toBeUndefined();
  });

  it('fails closed on anything but true', async () => {
    const policy = guarded({
      exceptions: {
        allowLoopback: () => true,
        allowPrivate: () => true,
        allowRequest: vi.fn(async () => true) as unknown as () => boolean,
      },
    });
    await expect(policy.checkRequest({ hostname: 'good.example' })).rejects.toMatchObject({
      details: { rule: 'requestForbidden' },
    });
  });
});
