import { describe, expect, it } from 'vitest';
import { NetworkPolicy, NetworkPolicyError } from './network-policy.js';
import { CHAIN_SPENT_BOUND, EngagementScopePolicy } from './scope-policy.js';

const permissiveBase = () => new NetworkPolicy({ blockLoopback: false });
const req = (url: string, method = 'GET') => ({
  hostname: new URL(url).hostname,
  url,
  method,
});
const denied = (scope: string) => ({ code: 'POLICY_DENIED', details: { scope } });

describe('EngagementScopePolicy (T7 slice 2)', () => {
  it('allows in-scope hosts and denies everything else (exhaustive allowlist)', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['api.testhost.example', '.cdn.testhost.example', 'example.com'],
    });
    await scope.checkRequest({
      hostname: 'api.testhost.example',
      url: 'https://api.testhost.example/',
    });
    await scope.checkRequest({
      hostname: 'assets.cdn.testhost.example',
      url: 'https://assets.cdn.testhost.example/a.js',
    });
    await expect(
      scope.checkRequest({ hostname: 'offscope.example', url: 'https://offscope.example/' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // A lookalike suffix is not a suffix match.
    await expect(
      scope.checkRequest({
        hostname: 'apitesthost.example',
        url: 'https://apitesthost.example/',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // A bare bounded registrable domain covers its subtree (aligned with
    // the session host policy's #588 semantics; unregistrable test TLDs
    // stay exact-only).
    await scope.checkRequest({ hostname: 'www.example.com', url: 'https://www.example.com/' });
  });

  it('denies non-matching pathnames on in-scope hosts', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['app.testhost.example'],
      pathRules: [{ prefix: '/api/' }],
    });
    await scope.checkRequest({
      hostname: 'app.testhost.example',
      url: 'https://app.testhost.example/api/users',
    });
    await expect(
      scope.checkRequest({
        hostname: 'app.testhost.example',
        url: 'https://app.testhost.example/admin',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // Host-scoped rules only bind their own host.
    const scoped = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['app.testhost.example', 'other.testhost.example'],
      pathRules: [{ hostSuffix: 'app.testhost.example', prefix: '/api/' }],
    });
    await scoped.checkRequest({
      hostname: 'other.testhost.example',
      url: 'https://other.testhost.example/anything',
    });
  });

  it('enforces the method allowlist (uppercase-compared)', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['api.testhost.example'],
      allowedMethods: ['get', 'POST'],
    });
    await scope.checkRequest({
      hostname: 'api.testhost.example',
      url: 'https://api.testhost.example/x',
      method: 'GET',
    });
    await expect(
      scope.checkRequest({
        hostname: 'api.testhost.example',
        url: 'https://api.testhost.example/x',
        method: 'DELETE',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // Absent method (callers that do not pass one) cannot bypass the list.
    await expect(
      scope.checkRequest({
        hostname: 'api.testhost.example',
        url: 'https://api.testhost.example/x',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('blocks identity-marked requests to unbound hosts before they leak', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['app.testhost.example', 'offscope.example'],
      identityBindings: [
        {
          header: 'x-test-identity',
          value: 'admin-session',
          allowedHosts: ['app.testhost.example'],
        },
      ],
    });
    await scope.checkRequest({
      hostname: 'app.testhost.example',
      url: 'https://app.testhost.example/',
      headers: { 'x-test-identity': 'admin-session' },
    });
    await expect(
      scope.checkRequest({
        hostname: 'offscope.example',
        url: 'https://offscope.example/',
        headers: { 'x-test-identity': 'admin-session' },
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // A different identity value is not bound by the rule and rides the
    // host rules alone.
    await scope.checkRequest({
      hostname: 'offscope.example',
      url: 'https://offscope.example/',
      headers: { 'x-test-identity': 'someone-else' },
    });
  });

  it('denies every check once the scope has expired (injected clock)', async () => {
    let now = 1_000_000;
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['api.testhost.example'],
      expiresAt: 1_000_500,
      now: () => now,
    });
    await scope.checkRequest({
      hostname: 'api.testhost.example',
      url: 'https://api.testhost.example/',
    });
    now = 1_000_499;
    await scope.checkRequest({
      hostname: 'api.testhost.example',
      url: 'https://api.testhost.example/x',
    });
    now = 1_000_500;
    await expect(
      scope.checkRequest({
        hostname: 'api.testhost.example',
        url: 'https://api.testhost.example/y',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // Expiry wins even over hosts/paths that would otherwise be allowed,
    // and no verdict was cached from before the boundary.
    now = 1_000_499;
    await expect(
      scope.checkRequest({
        hostname: 'api.testhost.example',
        url: 'https://api.testhost.example/z',
      })
    ).resolves.toBeUndefined();
  });

  it('counts every request including redirect hops and denies past the budget', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['a.testhost.example', 'b.testhost.example'],
      requestBudget: 3,
    });
    await scope.checkRequest({
      hostname: 'a.testhost.example',
      url: 'https://a.testhost.example/',
    });
    // Hop 2 and 3 (the walker checks each hop through checkRequest).
    await scope.checkRequest({
      hostname: 'b.testhost.example',
      url: 'https://b.testhost.example/next',
    });
    await scope.checkRequest({
      hostname: 'a.testhost.example',
      url: 'https://a.testhost.example/end',
    });
    await expect(
      scope.checkRequest({ hostname: 'a.testhost.example', url: 'https://a.testhost.example/more' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // A spent budget is spent: even redirect hops and previously-allowed
    // hosts are denied, and checkRedirectChain cannot ride around it.
    await expect(
      scope.checkRedirectChain([{ url: 'https://b.testhost.example/again' }])
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('never weakens the base policy: both run, either may deny', async () => {
    const scope = new EngagementScopePolicy(new NetworkPolicy({ blockLoopback: true }), {
      allowedHosts: ['api.testhost.example', 'localhost'],
    });
    await scope.checkRequest({
      hostname: 'api.testhost.example',
      url: 'https://api.testhost.example/',
    });
    // In scope by host rules, denied by the base SSRF policy.
    await expect(
      scope.checkRequest({ hostname: 'localhost', url: 'https://localhost/' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    // Base delegates response/body checks through the scope wrapper.
    await scope.checkResponse({ headers: { 'content-length': '10' } });
    await scope.checkBodySize(10);
  });

  it('carries scope sub-codes in the denial details for typed refusals', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['api.testhost.example'],
    });
    const expired = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['api.testhost.example'],
      expiresAt: 1,
    });
    for (const [probe, expected] of [
      [
        () =>
          scope.checkRequest({ hostname: 'offscope.example', url: 'https://offscope.example/' }),
        'SCOPE_HOST_DENIED',
      ],
      [
        () =>
          expired.checkRequest({
            hostname: 'api.testhost.example',
            url: 'https://api.testhost.example/',
          }),
        'SCOPE_EXPIRED',
      ],
    ] as Array<[() => Promise<void>, string]>) {
      const error = await probe().then(
        () => null,
        (e: NetworkPolicyError) => e
      );
      expect(error).toBeInstanceOf(NetworkPolicyError);
      expect(error?.code).toBe('POLICY_DENIED');
      expect(String(error?.message)).toContain(expected);
      expect(error?.details?.reason).toBe('egress_policy');
      expect(error?.details?.scope).toBe(expected);
    }
  });

  it('matches path prefixes on segment boundaries so a bare prefix cannot expand scope', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['app.testhost.example'],
      pathRules: [{ prefix: '/api' }],
    });
    await scope.checkRequest({
      hostname: 'app.testhost.example',
      url: 'https://app.testhost.example/api',
    });
    await scope.checkRequest({
      hostname: 'app.testhost.example',
      url: 'https://app.testhost.example/api/users',
    });
    // Sibling spellings that share the string prefix are OUT of scope.
    await expect(
      scope.checkRequest({
        hostname: 'app.testhost.example',
        url: 'https://app.testhost.example/apix',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(
      scope.checkRequest({
        hostname: 'app.testhost.example',
        url: 'https://app.testhost.example/apiary',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('matches ".suffix" host entries on subdomains only, like SessionHostPolicy', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['.testhost.example'],
    });
    await scope.checkRequest({
      hostname: 'app.testhost.example',
      url: 'https://app.testhost.example/',
    });
    // The apex is NOT covered by the suffix entry — aligning with
    // SessionHostPolicy so the two host policies authorize identically.
    await expect(
      scope.checkRequest({ hostname: 'testhost.example', url: 'https://testhost.example/' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    const withApex = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['testhost.example', '.testhost.example'],
    });
    await withApex.checkRequest({
      hostname: 'testhost.example',
      url: 'https://testhost.example/',
    });
  });

  it('preflightCheck runs every denial without spending the budget', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['a.testhost.example'],
      requestBudget: 1,
    });
    // The preflight is non-spending: the wire check is the only spender.
    await scope.preflightCheck({
      hostname: 'a.testhost.example',
      url: 'https://a.testhost.example/x',
      method: 'GET',
    });
    await scope.checkRequest({
      hostname: 'a.testhost.example',
      url: 'https://a.testhost.example/x',
      method: 'GET',
    });
    // The preflight still denies on a spent budget (fail-fast at the
    // surface) and on out-of-scope hosts.
    await expect(
      scope.preflightCheck({
        hostname: 'a.testhost.example',
        url: 'https://a.testhost.example/y',
        method: 'GET',
      })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(
      scope.preflightCheck({ hostname: 'offscope.example', url: 'https://offscope.example/' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('charges a redirect hop once no matter how often the chain is re-validated', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['a.testhost.example', 'b.testhost.example'],
      requestBudget: 2,
    });
    const chain = [
      { url: 'https://a.testhost.example/start' },
      { url: 'https://b.testhost.example/hop' },
    ];
    // The download transport re-submits the ACCUMULATED chain per
    // redirect: the second call re-validates both hops but may only
    // spend the NEW one.
    await scope.checkRedirectChain([chain[0] as { url: string }]);
    await scope.checkRedirectChain(chain as Array<{ url: string }>);
    // Two distinct hops spent, not three (1 + 2).
    await expect(
      scope.checkRequest({ hostname: 'a.testhost.example', url: 'https://a.testhost.example/x' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('bounds hop memory: an evicted hop is re-charged, never under-charged (#447)', async () => {
    const budget = CHAIN_SPENT_BOUND + 3;
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['a.testhost.example'],
      requestBudget: budget,
    });
    const hops = Array.from({ length: CHAIN_SPENT_BOUND + 1 }, (_, i) => ({
      url: `https://a.testhost.example/h${i}`,
    }));
    await scope.checkRedirectChain(hops); // the last hop evicts h0: bound + 1 spent
    // h0 has been evicted by newer hops, so re-submitting it charges again —
    // over-charging only: the budget can end sooner, never later.
    await scope.checkRedirectChain([{ url: 'https://a.testhost.example/h0' }]);
    // One fresh hop still fits (spending the budget exactly)...
    await scope.checkRedirectChain([{ url: 'https://a.testhost.example/fresh1' }]);
    // ...and the next is denied: the re-charge above consumed one unit.
    await expect(
      scope.checkRedirectChain([{ url: 'https://a.testhost.example/fresh2' }])
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('constructs with an empty allowlist only as an explicit deny-all', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), { allowedHosts: [] });
    await expect(
      scope.checkRequest({ hostname: 'api.testhost.example', url: 'https://api.testhost.example/' })
    ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });
});

describe('scope/session host-matcher alignment (#588 consolidation)', () => {
  it('trailing-dot session entries match dot-free hostnames like the shared matcher', async () => {
    const { NetworkPolicy, SessionHostPolicy } = await import('./network-policy.js');
    const base = new NetworkPolicy({ blockLoopback: false });
    const session = new SessionHostPolicy(base, { allowedHosts: ['app.example.com.'] });
    await session.checkRequest({ hostname: 'app.example.com', url: 'https://app.example.com/' });
    const scope = new EngagementScopePolicy(base, { allowedHosts: ['app.example.com.'] });
    await scope.checkRequest({
      hostname: 'app.example.com',
      url: 'https://app.example.com/',
      method: 'GET',
    });
  });
  it('a bare allowed host matches the subtree in BOTH matchers', async () => {
    const { NetworkPolicy, SessionHostPolicy } = await import('./network-policy.js');
    const { EngagementScopePolicy } = await import('./scope-policy.js');
    // The REAL session host policy (set-based enforcement) — a bare base with
    // no allowlist would allow every host and prove nothing.
    const base = new NetworkPolicy({ blockLoopback: false });
    const session = new SessionHostPolicy(base, { allowedHosts: ['app.example.com'] });
    const scope = new EngagementScopePolicy(base, { allowedHosts: ['app.example.com'] });
    // Both matchers: bare bounded domain covers the subtree.
    await session.checkRequest({
      hostname: 'www.app.example.com',
      url: 'https://www.app.example.com/',
    });
    // Engagement scope: same semantics after the consolidation.
    await scope.checkRequest({
      hostname: 'www.app.example.com',
      url: 'https://www.app.example.com/',
      method: 'GET',
    });
    // The apex itself stays in scope.
    await scope.checkRequest({
      hostname: 'app.example.com',
      url: 'https://app.example.com/',
      method: 'GET',
    });
  });

  it('excludeHosts: the excluded host and its subtree are denied; the parent chain is not', async () => {
    const scope = new EngagementScopePolicy(permissiveBase(), {
      allowedHosts: ['app.example.com'],
      excludeHosts: ['admin.app.example.com'],
    });
    await scope.checkRequest(req('https://app.example.com/')); // parent chain stays allowed
    await expect(scope.checkRequest(req('https://admin.app.example.com/'))).rejects.toMatchObject(
      denied('SCOPE_HOST_DENIED')
    );
    await expect(
      scope.checkRequest(req('https://db.admin.app.example.com/'))
    ).rejects.toMatchObject(denied('SCOPE_HOST_DENIED'));
  });
});

it('decides connections by what some request there could be allowed, and spends nothing', async () => {
  const asked: unknown[] = [];
  const scope = new EngagementScopePolicy(
    {
      checkRequest: async () => {},
      checkDestination: async (destination) => void asked.push(destination),
    },
    {
      allowedHosts: ['.app.test'],
      assetHosts: [{ host: 'cdn.test', class: 'asset' }],
      excludeHosts: ['admin.app.test'],
      allowedPorts: [443],
      allowedMethods: ['GET'],
      requestBudget: 1,
    } as never
  );
  const to = (hostname: string, port = 443) => scope.checkDestination({ hostname, port });
  for (const hostname of ['www.app.test', 'WWW.app.test', 'cdn.test']) await to(hostname);
  expect(asked).toHaveLength(3);
  for (const hostname of ['other.test', 'admin.app.test'])
    await expect(to(hostname)).rejects.toThrow();
  await expect(to('www.app.test', 8443)).rejects.toThrow();
  await scope.checkRequest({
    hostname: 'www.app.test',
    url: 'https://www.app.test/',
    method: 'GET',
  });
  // The last request of a budget still needs its connection.
  await to('www.app.test');
  scope.stop('test');
  await expect(to('www.app.test')).rejects.toThrow();
  expect(asked).toHaveLength(4);
});

it('completes an asset change whose budget the page spends while it is recorded', async () => {
  const base = { checkRequest: async () => {}, checkResolvedAddresses: async () => {} };
  const scope = new EngagementScopePolicy(base, {
    allowedHosts: ['app.test'],
    requestBudget: 1,
  });
  const url = 'https://app.test/';
  const added = [{ host: 'cdn.test', class: 'asset' as const }];
  await scope.appendAssets(added, 0, () =>
    scope.checkRequest({ url, hostname: 'app.test', method: 'GET' })
  );
  expect(scope.status()).toMatchObject({ revision: 1, budget: { remaining: 0 } });
});
