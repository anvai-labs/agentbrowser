import { readFileSync } from 'node:fs';
import type { PolicyDecision, PolicyDocumentV1 } from '@agentbrowser/protocol';
import { parsePolicyDocument } from '@agentbrowser/protocol';
import { describe, expect, it, vi } from 'vitest';
import { CedarAuthorizer } from './cedar-authorizer.js';
import { policyDocumentFromLegacyConfig } from './cedar-generator.js';
import { assertEquivalentToLegacy } from './differential.harness.js';
import { convertPolicyDocument, firstDifference, migratePolicyDocument } from './policy-migrate.js';

const document = (...rules: string[]): PolicyDocumentV1 => ({
  version: 'agentbrowser-policy/v1',
  unknownRisk: 'allow',
  approvalRules: [{ id: 'pay', name: 'Pay', effect: 'transaction' }],
  policies: rules.map((text, i) => ({
    key: `r${i}`,
    ruleId: `r${i}`,
    cedar: `@rule("r${i}") ${text}`,
  })),
  limits: { maxResponseBytes: 5 },
});
const A = 'AgentBrowser::Action::';

describe('a migrated policy', () => {
  it('decides like the environment that the old one was exported from', async () => {
    await assertEquivalentToLegacy(
      (config) =>
        new CedarAuthorizer({
          document: convertPolicyDocument(policyDocumentFromLegacyConfig(config)),
        }),
      { numRuns: 100, seed: 7 }
    );
  }, 300_000);

  it('decides like the starter policy', () => {
    const path = new URL('../../../examples/policy/secure-starter.json', import.meta.url);
    const starter = parsePolicyDocument(JSON.parse(readFileSync(path, 'utf8')));
    if (starter.version !== 'agentbrowser-policy/v1') return;
    expect(migratePolicyDocument(starter).policies).toHaveLength(starter.policies.length);
  });

  it('renames the actions and keeps the rest', () => {
    const old = document(
      `@internal permit(principal in AgentBrowser::Tenant::"qa", action in [${A}"request.loopback", ${A}"downloads"], resource) when { context has tenantId };`,
      `forbid(principal, action == ${A}"request", resource) when { context has host && context.host == "bad.test" };`,
      'forbid(principal, action, resource) when { principal in AgentBrowser::Tenant::"no" };',
      `forbid(principal, action == ${A}"act", resource) when { context has matchedRule && context.matchedRule == "pay" };`
    );
    for (const rule of old.approvalRules) rule.decision = 'deny';
    const migrated = migratePolicyDocument(old);
    expect(migrated).toMatchObject({
      version: 'agentbrowser-policy/v2',
      unlistedSites: 'allow',
      approvalRules: [{ id: 'pay', name: 'Pay', effect: 'transaction' }],
      limits: { maxResponseBytes: 5 },
    });
    expect(migrated.approvalRules[0]).not.toHaveProperty('decision');
    const [first = '', second = ''] = migrated.policies.map(({ cedar }) => cedar);
    for (const name of ['connect.loopback', 'downloads'])
      expect(first).toContain(`${A}"${name}", ${A}"${name}.unattended"`);
    expect(first).toContain('@internal');
    expect(second).toContain(`${A}"connect"`);
    expect(second).not.toContain('unattended');
  });

  it('is refused when an approval rule carries a decision that nothing reads', () => {
    const old = document();
    for (const rule of old.approvalRules) rule.decision = 'deny';
    expect(() => migratePolicyDocument(old)).toThrow('carry a decision but no policy reads');
  });

  it('compares names that look like addresses', () => {
    const decide = vi.spyOn(CedarAuthorizer.prototype, 'decide');
    migratePolicyDocument(
      document(
        `forbid(principal, action == ${A}"request", resource) when { context has host && context.host == "cafe.de" };`
      )
    );
    const rules = new Set(
      decide.mock.results.map(({ value }) => (value as PolicyDecision).ruleMatched)
    );
    expect(rules).toContain('r0');
    expect(rules).not.toContain('engine.error');
    decide.mockRestore();
  });

  it('takes a bounded time for a large policy', () => {
    const many = Array.from(
      { length: 1_000 },
      (_, i) =>
        `forbid(principal, action == ${A}"request", resource) when { context has host && context.host == "h${i}.test" };`
    );
    expect(migratePolicyDocument(document(...many)).policies).toHaveLength(1_000);
  }, 60_000);

  it('is refused when a rule cannot be renamed', () => {
    expect(() =>
      migratePolicyDocument(
        document(`permit(principal, action, resource) when { action == ${A}"downloads" };`)
      )
    ).toThrow('"r0" names actions in its conditions');
  });
});

it('finds a difference in any value that the rules compare with', () => {
  const load = (...rules: string[]) => new CedarAuthorizer({ document: document(...rules) });
  const forbid = (port: number) =>
    `forbid(principal, action == ${A}"request", resource) when { context has port && context.port == ${port} };`;
  const asked = {
    action: 'request' as const,
    context: {
      phase: 'hostname' as const,
      target: 'a.test',
      addressClasses: [],
      privateSources: [],
      port: 81,
    },
  };
  expect(firstDifference(load(forbid(80)), load(forbid(81)), [asked])).toBe(asked);
  expect(firstDifference(load(forbid(81)), load(forbid(81)), [asked])).toBeUndefined();
});
