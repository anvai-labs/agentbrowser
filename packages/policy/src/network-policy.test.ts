/**
 * Network Policy Tests
 *
 * Following TDD principles, these tests define the expected security behavior
 * for network egress policy enforcement with SSRF defense.
 */

import { describe, expect, it } from 'vitest';
import { NetworkPolicy, NetworkPolicyError, SessionHostPolicy } from './network-policy';

describe('Network Policy', () => {
  it('captures fixed rules without multiplying retained raw request logs', async () => {
    const policy = new NetworkPolicy({ blockLoopback: true, enableLogging: true });
    const snapshot = policy.snapshot();
    policy.updateConfig({ blockLoopback: false });
    await policy.checkRequest({ hostname: '127.0.0.1' });
    await expect(snapshot.checkRequest({ hostname: '127.0.0.1' })).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
    expect(() => snapshot.updateConfig({ blockLoopback: false })).toThrow();
    await snapshot.checkRequest({ hostname: 'example.com' });
    expect(snapshot.getLogs()).toEqual([]);
  });

  it('refuses config-only snapshots that would discard custom policy restrictions', () => {
    class CustomPolicy extends NetworkPolicy {
      override async checkRequest() {
        throw new Error('custom deny');
      }
    }
    expect(() => new CustomPolicy().snapshot()).toThrow(/immutable snapshot/);
    const policy = new NetworkPolicy();
    policy.checkRequest = async () => {
      throw new Error('custom deny');
    };
    expect(() => policy.snapshot()).toThrow(/immutable snapshot/);
  });
  describe('loopback protection', () => {
    it('should block localhost hostname', async () => {
      const policy = new NetworkPolicy({ blockLoopback: true });

      try {
        await policy.checkRequest({ hostname: 'localhost' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
        expect((error as NetworkPolicyError).details?.rule).toBe('blockLoopback');
      }
    });

    it('should block 127.0.0.1', async () => {
      const policy = new NetworkPolicy({ blockLoopback: true });

      try {
        await policy.checkRequest({ hostname: '127.0.0.1' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should block 127.0.0.2', async () => {
      const policy = new NetworkPolicy({ blockLoopback: true });

      try {
        await policy.checkRequest({ hostname: '127.0.0.2' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should block 0.0.0.0', async () => {
      const policy = new NetworkPolicy({ blockLoopback: true });

      try {
        await policy.checkRequest({ hostname: '0.0.0.0' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should allow external hostnames when loopback blocking enabled', async () => {
      const policy = new NetworkPolicy({ blockLoopback: true });

      await expect(policy.checkRequest({ hostname: 'example.com' })).resolves.toBeUndefined();
    });

    it('should allow loopback when disabled', async () => {
      const policy = new NetworkPolicy({ blockLoopback: false });

      await expect(policy.checkRequest({ hostname: 'localhost' })).resolves.toBeUndefined();
    });
  });

  describe('private IP protection', () => {
    it('should block 10.0.0.0/8', async () => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });

      try {
        await policy.checkRequest({ hostname: '10.0.0.1' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
        expect((error as NetworkPolicyError).details?.rule).toBe('blockPrivateIPs');
      }
    });

    // Hygiene C3 (Phase 3): these ranges were previously ALLOWED through
    // blockPrivateIPs - each was a live SSRF bypass.
    it.each(
      [
        ['169.254.170.2', '169.254.0.0/16 link-local (ECS task metadata)'],
        ['169.254.0.1', '169.254.0.0/16 link-local'],
        ['100.64.0.1', '100.64.0.0/10 CGNAT'],
        ['100.127.255.254', '100.64.0.0/10 CGNAT upper bound'],
        ['0.1.2.3', '0.0.0.0/8 "this network" (non-zero)'],
        ['198.18.0.5', '198.18.0.0/15 benchmarking'],
        ['198.19.255.1', '198.18.0.0/15 benchmarking upper bound'],
        ['fe80::1', 'IPv6 link-local'],
        ['fc00::1', 'IPv6 unique-local'],
        ['fd12:3456:789a::1', 'IPv6 unique-local fd'],
      ].map(([hostname]) => hostname)
    )('should block previously-allowed non-routable address %s', async (hostname: string) => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });
      await expect(policy.checkRequest({ hostname })).rejects.toThrow(/private/i);
    });

    it.each(['127.0.0.1', '::1', '[::1]', '::', '0.0.0.0'])(
      'leaves loopback %s to blockLoopback, in either family',
      async (hostname) => {
        await expect(
          new NetworkPolicy({ blockPrivateIPs: true }).checkRequest({ hostname })
        ).resolves.toBeUndefined();
        await expect(
          new NetworkPolicy({ blockPrivateIPs: true, blockLoopback: true }).checkRequest({
            hostname,
          })
        ).rejects.toMatchObject({ details: { rule: 'blockLoopback' } });
      }
    );

    it('still allows public addresses', async () => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });
      await expect(policy.checkRequest({ hostname: '93.184.216.34' })).resolves.toBeUndefined();
      await expect(policy.checkRequest({ hostname: 'example.com' })).resolves.toBeUndefined();
    });

    it('should block 172.16.0.0/12', async () => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });

      try {
        await policy.checkRequest({ hostname: '172.16.0.1' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should block 192.168.0.0/16', async () => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });

      try {
        await policy.checkRequest({ hostname: '192.168.1.1' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should allow public IPs when private IP blocking enabled', async () => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });

      await expect(policy.checkRequest({ hostname: '8.8.8.8' })).resolves.toBeUndefined();
    });
  });

  describe('cloud metadata protection', () => {
    it('should block AWS metadata service', async () => {
      const policy = new NetworkPolicy({ blockMetadata: true });

      try {
        await policy.checkRequest({ hostname: '169.254.169.254' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
        expect((error as NetworkPolicyError).details?.rule).toBe('blockMetadata');
      }
    });

    it('should block GCP metadata service', async () => {
      const policy = new NetworkPolicy({ blockMetadata: true });

      try {
        await policy.checkRequest({ hostname: 'metadata.google.internal' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should block Azure metadata service', async () => {
      const policy = new NetworkPolicy({ blockMetadata: true });

      try {
        await policy.checkRequest({ hostname: '169.254.169.254' });
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
      }
    });

    it('should allow regular services when metadata blocking enabled', async () => {
      const policy = new NetworkPolicy({ blockMetadata: true });

      await expect(policy.checkRequest({ hostname: 'example.com' })).resolves.toBeUndefined();
    });
  });

  describe('redirect validation', () => {
    it('should enforce redirect limit', async () => {
      const policy = new NetworkPolicy({ maxRedirects: 3 });

      const requests = Array(5)
        .fill(null)
        .map((_, i) => ({
          url: `https://example.com/redirect${i}`,
        }));

      try {
        await policy.checkRedirectChain(requests);
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('MAX_REDIRECTS');
      }
    });

    it('should allow redirect chains within limit', async () => {
      const policy = new NetworkPolicy({ maxRedirects: 3 });

      const requests = Array(3)
        .fill(null)
        .map((_, i) => ({
          url: `https://example.com/redirect${i}`,
        }));

      await expect(policy.checkRedirectChain(requests)).resolves.toBeUndefined();
    });

    it('should detect redirect loops', async () => {
      const policy = new NetworkPolicy({ maxRedirects: 3 });

      const requests = [
        { url: 'https://example.com/page1' },
        { url: 'https://example.com/page2' },
        { url: 'https://example.com/page1' }, // Loop back to page1
      ];

      try {
        await policy.checkRedirectChain(requests);
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('REDIRECT_LOOP');
      }
    });
  });

  describe('response size limits', () => {
    it('should enforce max response size', async () => {
      const policy = new NetworkPolicy({ maxResponseSize: 1024 * 1024 }); // 1MB

      const response = {
        headers: { 'content-length': '2097152' }, // 2MB
      };

      try {
        await policy.checkResponse(response);
        fail('Should have thrown NetworkPolicyError');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('RESPONSE_TOO_LARGE');
      }
    });

    it('should allow responses within size limit', async () => {
      const policy = new NetworkPolicy({ maxResponseSize: 1024 * 1024 }); // 1MB

      const response = {
        headers: { 'content-length': '512000' }, // 500KB
      };

      await expect(policy.checkResponse(response)).resolves.toBeUndefined();
    });

    it('should handle missing content-length header', async () => {
      const policy = new NetworkPolicy({ maxResponseSize: 1024 });

      const response = {
        headers: {},
      };

      // Should allow when size is unknown
      await expect(policy.checkResponse(response)).resolves.toBeUndefined();
    });
  });

  describe('request logging', () => {
    it('should log all requests', async () => {
      const policy = new NetworkPolicy({
        blockLoopback: true,
        enableLogging: true,
      });

      const request = {
        hostname: 'example.com',
        url: 'https://example.com/page',
        timestamp: Date.now(),
      };

      // Log the request
      policy.logRequest(request);

      // Check that it was logged
      const logs = policy.getLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        hostname: 'example.com',
        url: 'https://example.com/page',
      });
    });

    it('should include timestamps in logs', async () => {
      const policy = new NetworkPolicy({ enableLogging: true });

      const before = Date.now();
      policy.logRequest({ hostname: 'example.com' });
      const after = Date.now();

      const logs = policy.getLogs();
      expect(logs[0].timestamp).toBeGreaterThanOrEqual(before);
      expect(logs[0].timestamp).toBeLessThanOrEqual(after);
    });

    it('should clear logs when requested', async () => {
      const policy = new NetworkPolicy({ enableLogging: true });

      policy.logRequest({ hostname: 'example.com' });
      expect(policy.getLogs()).toHaveLength(1);

      policy.clearLogs();
      expect(policy.getLogs()).toHaveLength(0);
    });

    it('should cap retained logs at the configured maxLogEntries (TD-BROWSER-9, A4)', () => {
      const policy = new NetworkPolicy({ enableLogging: true, maxLogEntries: 3 });

      for (let i = 0; i < 10; i++) {
        policy.logRequest({ hostname: `host-${i}.example.com` });
      }

      const logs = policy.getLogs();
      expect(logs).toHaveLength(3);
      // Oldest entries evicted first: the retained set is the most recent three.
      expect(logs.map((entry) => entry.hostname)).toEqual([
        'host-7.example.com',
        'host-8.example.com',
        'host-9.example.com',
      ]);
    });

    it('should default maxLogEntries rather than growing without bound', () => {
      const policy = new NetworkPolicy({ enableLogging: true });

      for (let i = 0; i < 10_005; i++) {
        policy.logRequest({ hostname: `host-${i}.example.com` });
      }

      expect(policy.getLogs().length).toBeLessThanOrEqual(10_000);
    });
  });

  describe('policy configuration', () => {
    it('should use default configuration', () => {
      const policy = new NetworkPolicy();

      expect(policy).toBeDefined();
      // Should have safe defaults
      expect(() => policy.checkRequest({ hostname: 'localhost' })).not.toThrow();
    });

    it('should allow custom configuration', () => {
      const policy = new NetworkPolicy({
        blockLoopback: true,
        blockPrivateIPs: true,
        blockMetadata: true,
        maxRedirects: 5,
        maxResponseSize: 2048,
        enableLogging: true,
      });

      expect(policy).toBeDefined();
    });

    it('should validate redirect limit is positive', () => {
      expect(() => new NetworkPolicy({ maxRedirects: 0 })).not.toThrow();
      expect(() => new NetworkPolicy({ maxRedirects: -1 })).toThrow();
    });
  });

  describe('error handling', () => {
    it('should provide detailed error messages', async () => {
      const policy = new NetworkPolicy({ blockLoopback: true });

      try {
        await policy.checkRequest({ hostname: 'localhost' });
        fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(NetworkPolicyError);
        expect((error as NetworkPolicyError).code).toBe('POLICY_DENIED');
        expect((error as NetworkPolicyError).message).toContain('localhost');
        expect((error as NetworkPolicyError).retryable).toBe(false);
      }
    });

    it('should include hostname in error details', async () => {
      const policy = new NetworkPolicy({ blockPrivateIPs: true });

      try {
        await policy.checkRequest({ hostname: '192.168.1.1' });
        fail('Should have thrown');
      } catch (error) {
        expect((error as NetworkPolicyError).details).toEqual(
          expect.objectContaining({
            hostname: '192.168.1.1',
          })
        );
      }
    });
  });
});

describe('SessionHostPolicy (per-session composite)', () => {
  it('should allow only listed hosts when an allow-list is set', async () => {
    const base = new NetworkPolicy({ blockLoopback: true, blockMetadata: true });
    const chain = new SessionHostPolicy(base, {
      allowedHosts: ['api.example.com', '.trusted.example.com'],
    });

    await expect(
      chain.checkRequest({ hostname: 'api.example.com', url: 'https://api.example.com/' })
    ).resolves.toBeUndefined();
    await expect(
      chain.checkRequest({
        hostname: 'sub.trusted.example.com',
        url: 'https://sub.trusted.example.com/',
      })
    ).resolves.toBeUndefined();

    // A globally public host is denied: the allow-list is exhaustive.
    await expect(
      chain.checkRequest({ hostname: 'other.example.com', url: 'https://other.example.com/' })
    ).rejects.toThrow(/not in the session allow-list/);
  });

  it('should deny blocked hosts on top of the base policy', async () => {
    const base = new NetworkPolicy({ blockLoopback: false });
    const chain = new SessionHostPolicy(base, { blockedHosts: ['ads.example.com'] });

    await expect(
      chain.checkRequest({ hostname: 'ok.example.com', url: 'https://ok.example.com/' })
    ).resolves.toBeUndefined();
    await expect(
      chain.checkRequest({ hostname: 'ads.example.com', url: 'https://ads.example.com/' })
    ).rejects.toThrow(/blocked by the session/);
  });

  it('should still enforce the base SSRF policy', async () => {
    const base = new NetworkPolicy({ blockLoopback: true, blockMetadata: true });
    const chain = new SessionHostPolicy(base, { allowedHosts: ['localhost', '169.254.169.254'] });

    // The session allow-list cannot weaken the base SSRF defenses.
    await expect(
      chain.checkRequest({ hostname: 'localhost', url: 'http://localhost/' })
    ).rejects.toThrow();
    await expect(
      chain.checkRequest({ hostname: '169.254.169.254', url: 'http://169.254.169.254/' })
    ).rejects.toThrow();
  });

  it('should be a no-op wrapper with no session lists', async () => {
    const base = new NetworkPolicy({});
    const chain = new SessionHostPolicy(base, {});

    await expect(
      chain.checkRequest({ hostname: 'any.example.com', url: 'https://any.example.com/' })
    ).resolves.toBeUndefined();
  });
});

describe('SessionHostPolicy bare-domain subtree semantics (smart default)', () => {
  it('a bare registrable domain covers the apex and its subdomains', async () => {
    const base = new NetworkPolicy({});
    const chain = new SessionHostPolicy(base, { allowedHosts: ['anvaiops.com'] });

    await expect(
      chain.checkRequest({ hostname: 'anvaiops.com', url: 'https://anvaiops.com/' })
    ).resolves.toBeUndefined();
    await expect(
      chain.checkRequest({ hostname: 'id.anvaiops.com', url: 'https://id.anvaiops.com/' })
    ).resolves.toBeUndefined();
    await expect(
      chain.checkRequest({
        hostname: 'static.assets.anvaiops.com',
        url: 'https://static.assets.anvaiops.com/',
      })
    ).resolves.toBeUndefined();
  });

  it('the subtree match is label-boundary, never a raw suffix', async () => {
    const base = new NetworkPolicy({});
    const chain = new SessionHostPolicy(base, { allowedHosts: ['example.com'] });

    await expect(
      chain.checkRequest({ hostname: 'badexample.com', url: 'https://badexample.com/' })
    ).rejects.toThrow(/not in the session allow-list/);
  });

  it('a public suffix stays exact-only: no sibling-tenant widening', async () => {
    const base = new NetworkPolicy({});
    const chain = new SessionHostPolicy(base, { allowedHosts: ['github.io'] });

    await expect(
      chain.checkRequest({ hostname: 'github.io', url: 'https://github.io/' })
    ).resolves.toBeUndefined();
    // github.io is a public suffix — its "subdomains" are other peoples sites.
    await expect(
      chain.checkRequest({ hostname: 'someone.github.io', url: 'https://someone.github.io/' })
    ).rejects.toThrow(/not in the session allow-list/);
    // A registrable under it must be listed by its own name (and then covers
    // its own subtree).
    const scoped = new SessionHostPolicy(base, { allowedHosts: ['anvai-labs.github.io'] });
    await expect(
      scoped.checkRequest({
        hostname: 'anvai-labs.github.io',
        url: 'https://anvai-labs.github.io/',
      })
    ).resolves.toBeUndefined();
    await expect(
      scoped.checkRequest({
        hostname: 'assets.anvai-labs.github.io',
        url: 'https://assets.anvai-labs.github.io/',
      })
    ).resolves.toBeUndefined();
  });

  it('IP literals and unlisted internal names stay exact-only', async () => {
    const base = new NetworkPolicy({ blockLoopback: false, blockPrivateIPs: false });
    const chain = new SessionHostPolicy(base, {
      allowedHosts: ['192.0.2.10', 'buildbox.internal'],
    });

    await expect(
      chain.checkRequest({ hostname: '192.0.2.10', url: 'http://192.0.2.10/' })
    ).resolves.toBeUndefined();
    // No subtree for an IP; an unlisted TLD cannot be bounded, so it does not
    // expand either — both keep today's exact-only behavior.
    await expect(
      chain.checkRequest({ hostname: 'buildbox.internal', url: 'http://buildbox.internal/' })
    ).resolves.toBeUndefined();
  });

  it('a bare blocked domain denies its whole subtree (symmetric hardening)', async () => {
    const base = new NetworkPolicy({});
    const chain = new SessionHostPolicy(base, { blockedHosts: ['tracker.example.com'] });

    await expect(
      chain.checkRequest({ hostname: 'tracker.example.com', url: 'https://tracker.example.com/' })
    ).rejects.toThrow(/blocked by the session/);
    await expect(
      chain.checkRequest({
        hostname: 'cdn.tracker.example.com',
        url: 'https://cdn.tracker.example.com/',
      })
    ).rejects.toThrow(/blocked by the session/);
    await expect(
      chain.checkRequest({ hostname: 'ok.example.com', url: 'https://ok.example.com/' })
    ).resolves.toBeUndefined();
  });

  it('explicit dot entries still mean subdomains-only (apex excluded)', async () => {
    const base = new NetworkPolicy({});
    const chain = new SessionHostPolicy(base, { allowedHosts: ['.corp.example.com'] });

    await expect(
      chain.checkRequest({ hostname: 'vpn.corp.example.com', url: 'https://vpn.corp.example.com/' })
    ).resolves.toBeUndefined();
    await expect(
      chain.checkRequest({ hostname: 'corp.example.com', url: 'https://corp.example.com/' })
    ).rejects.toThrow(/not in the session allow-list/);
  });
});

it('stamps genuine policy failures with the shared egress reason', async () => {
  await expect(
    new NetworkPolicy({ blockLoopback: true }).checkRequest({ hostname: '127.0.0.1' })
  ).rejects.toMatchObject({ code: 'POLICY_DENIED', details: { reason: 'egress_policy' } });
});

describe('limitsResponses', () => {
  it('tells a chosen limit from the default', () => {
    expect(new NetworkPolicy().limitsResponses).toBe(false);
    expect(new NetworkPolicy({ maxResponseSize: 10 * 1024 * 1024 }).limitsResponses).toBe(true);
    const policy = new NetworkPolicy();
    policy.updateConfig({ maxResponseSize: 5 });
    expect(policy.limitsResponses).toBe(true);
  });
});
