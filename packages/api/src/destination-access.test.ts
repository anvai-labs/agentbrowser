import { networkInterfaces } from 'node:os';
import { GrantService } from '@agentbrowser/grants';
import {
  type EgressExceptions,
  NetworkPolicy,
  NetworkPolicyError,
  type RequestPolicyChain,
  SessionHostPolicy,
} from '@agentbrowser/policy';
import { CedarAuthorizer, egressExceptionsOf, LegacyAuthorizer } from '@agentbrowser/policy-engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { DestinationAccess } from './destination-access.js';
import { withFloor } from './floor.js';

let grants: GrantService;
let ids = 0;
beforeEach(() => {
  ids = 0;
  grants = new GrantService({ now: () => 1000, newId: () => `id-${++ids}` });
});

const refuse = (code: string, message: string, details: Record<string, unknown>) =>
  Object.assign(new Error(message), { code, details });

function session(
  authorizer: LegacyAuthorizer | CedarAuthorizer = new LegacyAuthorizer({}),
  wrap: (policy: NetworkPolicy) => RequestPolicyChain = (policy) => policy,
  sessionId = 's1'
) {
  const access = new DestinationAccess(
    grants,
    {
      tenant: 'acme',
      sessionId: () => sessionId,
      chain: 'p1',
    },
    true
  );
  const base = new NetworkPolicy({
    blockLoopback: true,
    blockPrivateIPs: true,
    blockMetadata: true,
    exceptions: egressExceptionsOf(authorizer),
  });
  const policy = withFloor(
    wrap(base.withExceptions((exceptions) => access.exceptions(exceptions))),
    () => new Set([5709])
  );
  const reach = async (url: string) => {
    const { hostname } = new URL(url);
    await policy.checkRequest({ hostname, url });
  };
  /** What the service does for a navigation. */
  const go = async (url: string): Promise<string> => {
    try {
      await reach(url);
      return 'reached';
    } catch (error) {
      try {
        await access.ask(error, url, () => reach(url), refuse);
      } catch (asked) {
        const { code, details } = asked as ReturnType<typeof refuse>;
        return code === 'APPROVAL_REQUIRED' ? String(details.requestId) : code;
      }
      return 'refused';
    }
  };
  return { access, policy, reach, go };
}
const allow = (id: string, reach: 'session' | 'always' = 'session') =>
  grants.decide('acme', id, { outcome: 'approve', reach }, 'vera');
const cedar = (...text: string[]) =>
  new CedarAuthorizer({
    defaultTenant: 'local',
    document: {
      schemaVersion: 1,
      policies: text.map((policyText, n) => ({
        key: `k${n}`,
        ruleId: `r${n}`,
        cedar: `@rule("r${n}") ${policyText}`,
      })),
    },
  });

describe('asking to reach an address', () => {
  it('asks for this machine and the local network, and opens one host and port', async () => {
    const { go } = session();
    for (const url of [
      'http://localhost:3000/a?token=x',
      'http://192.168.1.9/',
      'http://[::1]:8080/',
    ]) {
      const id = await go(url);
      expect(id, url).toMatch(/^id-/);
      allow(id);
      expect(await go(url), url).toBe('reached');
    }
    expect(await go('http://localhost:5432/')).toMatch(/^id-/);
    expect(await go('http://127.0.0.1:3000/')).toMatch(/^id-/);
    expect(grants.listRequests('acme')[0]?.summary).toEqual({
      facts: 'connect to localhost:3000, on this machine, from any page',
    });
  });

  it('says when an address of the network is this machine', async () => {
    const own = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .find(({ address, family }) => family === 'IPv4' && /^(10|192\.168)\./.test(address));
    if (!own) return;
    await session().go(`http://${own.address}:3000/`);
    expect(grants.listRequests('acme')[0]?.summary.facts).toContain('on this machine');
  });

  it('refuses what cannot be a grant, without failing', async () => {
    const { go } = session();
    expect(await go('http://localhost:0/')).toBe('refused');
    expect(await go(`http://${'a.'.repeat(200)}localhost/`)).toBe('refused');
    expect(grants.listRequests('acme')).toEqual([]);
  });

  it('works only on its own copy of a policy that can tell a missing rule', () => {
    const { access } = session();
    const change = (base: EgressExceptions) => access.exceptions(base);
    expect(() => new NetworkPolicy({ blockLoopback: true }).withExceptions(change)).toThrow(
      'mayAsk'
    );
    class Shared extends NetworkPolicy {
      override snapshot() {
        return this;
      }
    }
    expect(() => new Shared({}).withExceptions(change)).toThrow('own copy');
  });

  it('asks only about the blocks that an approval can lift', async () => {
    const { access } = session();
    const other = new NetworkPolicyError('POLICY_DENIED', 'x', false, { rule: 'timeout' });
    await access.ask(other, 'http://localhost:3000/', async () => undefined, refuse);
    expect(grants.listRequests('acme')).toEqual([]);
  });

  it('does not ask for what something else refuses', async () => {
    const forbid = cedar(
      'forbid(principal, action == AgentBrowser::Action::"request.loopback", resource);'
    );
    expect(await session(forbid).go('http://localhost:3000/')).toBe('refused');
    const host = cedar(
      'forbid(principal, action == AgentBrowser::Action::"request", resource) when { context.target == "localhost" };'
    );
    expect(await session(host).go('http://localhost:3000/')).toBe('refused');
    const listed = session(
      undefined,
      (policy) => new SessionHostPolicy(policy, { allowedHosts: ['example.com'] })
    );
    expect(await listed.go('http://localhost:3000/')).toBe('refused');
    const { go } = session();
    expect(await go('http://localhost:5709/')).toBe('refused');
    expect(await go('http://169.254.169.254/')).toBe('refused');
    expect(grants.listRequests('acme')).toEqual([]);
  });

  it('an approval does not beat a refusal that comes later or from elsewhere', async () => {
    allow(await session().go('http://localhost:3000/'), 'always');
    const forbid = cedar(
      'forbid(principal, action == AgentBrowser::Action::"request.loopback", resource);'
    );
    await expect(session(forbid).reach('http://localhost:3000/')).rejects.toThrow('blocked');
    const listed = session(
      undefined,
      (policy) => new SessionHostPolicy(policy, { blockedHosts: ['localhost'] })
    );
    await expect(listed.reach('http://localhost:3000/')).rejects.toThrow();
  });

  it('lasts for the session, or always, and ends when it is taken back', async () => {
    const one = session();
    const grant = allow(await one.go('http://localhost:3000/'));
    expect(await session(undefined, undefined, 's2').go('http://localhost:3000/')).toMatch(/^id-/);
    grants.revoke('acme', grant?.id ?? '', 'vera');
    await expect(one.reach('http://localhost:3000/')).rejects.toThrow('blocked');
    allow(await one.go('http://localhost:3000/'), 'always');
    expect(await session(undefined, undefined, 's3').go('http://localhost:3000/')).toBe('reached');
  });

  it('always opens it in sessions that are already open', async () => {
    const open = session(undefined, undefined, 's2');
    await expect(open.reach('http://localhost:3000/')).rejects.toThrow('blocked');
    allow(await session().go('http://localhost:3000/'), 'always');
    await expect(open.reach('http://localhost:3000/')).resolves.toBeUndefined();
  });

  it('holds a denial', async () => {
    const { go } = session();
    grants.decide('acme', await go('http://localhost:3000/'), { outcome: 'deny' }, 'vera');
    expect(await go('http://localhost:3000/')).toBe('POLICY_DENIED');
  });

  it('opens nothing else while it checks whether to ask', async () => {
    const { access, reach } = session();
    const url = 'http://localhost:3000/';
    let meanwhile: Promise<void> | undefined;
    const outside = new Promise<void>((resolve) => {
      setTimeout(() => {
        meanwhile = reach(url);
        meanwhile.catch(() => undefined);
        resolve();
      }, 5);
    });
    const refusal = await reach(url).catch((error) => error);
    await access
      .ask(
        refusal,
        url,
        async () => {
          await reach(url);
          await outside;
        },
        refuse
      )
      .catch(() => undefined);
    await expect(meanwhile).rejects.toThrow('blocked');
  });

  it('supposes only the address that was asked for', async () => {
    const { access, reach } = session();
    const url = 'http://localhost:3000/';
    const refusal = await reach(url).catch((error) => error);
    for (const other of ['http://localhost:3001/', 'http://127.0.0.1:3000/'])
      await access.ask(refusal, url, () => reach(other), refuse);
    expect(grants.listRequests('acme')).toEqual([]);
  });

  it('covers the addresses a name of this machine resolves to, and no others', async () => {
    const { go, policy } = session();
    const at = { hostname: 'localhost', port: 3000 };
    const resolved = (addresses: string[], to = at) =>
      policy.checkResolvedAddresses?.(addresses, to);
    await expect(resolved(['127.0.0.1'])).rejects.toThrow();
    allow(await go('http://localhost:3000/'));
    await expect(resolved(['::1', '127.0.0.1'])).resolves.toBeUndefined();
    await expect(resolved(['192.168.1.9'])).rejects.toThrow();
    allow(await go('http://192.168.1.9:3000/'));
    const lan = { hostname: '192.168.1.9', port: 3000 };
    await expect(resolved(['192.168.1.9'], lan)).resolves.toBeUndefined();
    await expect(resolved(['192.168.1.10'], lan)).rejects.toThrow();
  });

  it('does not ask about a name that only DNS says is private', async () => {
    const { access, policy } = session();
    const url = 'http://intranet.example/';
    const check = async () =>
      policy.checkResolvedAddresses?.(['10.0.0.5'], { hostname: 'intranet.example', port: 80 });
    const refusal = await check().catch((error) => error);
    await access.ask(refusal, url, check, refuse);
    expect(grants.listRequests('acme')).toEqual([]);
  });
});
