/** ADR-026: what an open session may do after several policies. */
import { ActionRiskPolicy, type ActionRiskPolicyOptions } from '@agentbrowser/core';
import { CedarAuthorizer } from '@agentbrowser/policy-engine';
import { expect, it } from 'vitest';
import { type PolicyEdition, PolicyEditions } from './session-rules.js';

const edition = (
  id: string,
  rules: readonly string[] = [],
  more: Partial<PolicyEdition> & { approval?: ActionRiskPolicyOptions } = {}
): PolicyEdition => {
  const { approval, ...rest } = more;
  const authorizer = new CedarAuthorizer({
    document: {
      version: 'agentbrowser-policy/v1',
      unknownRisk: approval?.unknownRisk ?? 'allow',
      approvalRules: [],
      policies: rules.map((cedar, i) => ({
        key: `operator.r${i}#1`,
        ruleId: `operator.r${i}`,
        cedar: `@rule("operator.r${i}") ${cedar}`,
      })),
    },
  });
  return {
    id,
    version: authorizer.version,
    authorizer,
    risk: new ActionRiskPolicy(approval),
    extractMaxBytes: 1000,
    ...rest,
  };
};
const rule = (effect: string, action: string, when = '') =>
  `${effect}(principal, action == AgentBrowser::Action::"${action}", resource)${when ? ` when { ${when} }` : ''};`;
const click = { action: 'click', url: 'https://a.test/' };

it('takes the strictest answer about an action from all policies', () => {
  const attended = [rule('permit', 'act')];
  const acts = [...attended, rule('permit', 'act.unattended')];
  const editions = new PolicyEditions(edition('a', acts), false);
  const rules = editions.begin(undefined);
  expect(rules.actionDecision(click, undefined)).toMatchObject({
    risk: 'unknown',
    decision: 'allow',
    unruled: true,
  });
  editions.replace(
    edition('b', attended, { approval: { rules: [{ action: 'click', effect: 'transaction' }] } })
  );
  expect(rules.actionDecision(click, undefined)).toMatchObject({
    risk: 'transaction',
    decision: 'required',
    // The first policy still does not know what the click does.
    unruled: true,
  });
  editions.replace(edition('c', [...acts, rule('forbid', 'act', 'context.effect == "unknown"')]));
  expect(rules.actionDecision(click, undefined)).toMatchObject({
    risk: 'transaction',
    decision: 'deny',
  });
  editions.replace(edition('d', acts));
  expect(rules.actionDecision(click, undefined).decision).toBe('deny');
  expect(editions.begin(undefined).actionDecision(click, undefined).decision).toBe('allow');
});

it('has the smallest limit, where a missing one means the usual one', async () => {
  const editions = new PolicyEditions(edition('a', [], { maxResponseBytes: 50 * 2 ** 20 }), false);
  const rules = editions.begin(undefined);
  const network = rules.networkPolicy();
  await network.checkBodySize(40 * 2 ** 20);
  editions.replace(edition('b', [], { extractMaxBytes: 10 }));
  await expect(network.checkBodySize(40 * 2 ** 20)).rejects.toThrow();
  await network.checkBodySize(9 * 2 ** 20);
  editions.replace(edition('c', [], { maxResponseBytes: 100 }));
  await expect(network.checkBodySize(101)).rejects.toMatchObject({ details: { max: 100 } });
  expect(rules.extractMaxBytes).toBe(10);
});

it('counts a sign-in that could not be copied any more, and a limit nobody can apply', () => {
  const copies = rule('permit', 'cookie.handoff');
  const editions = new PolicyEditions(edition('a', [copies], { maxResponseBytes: 100 }), false);
  const rules = editions.begin(undefined);
  rules.noteHandoff(['a.test']);
  rules.noteUnmeasured();
  expect(rules.outdated).toEqual([]);
  editions.replace(
    edition('b', [copies, rule('forbid', 'cookie.handoff', 'context.domain == "a.test"')], {
      maxResponseBytes: 10,
    })
  );
  expect(rules.outdated).toEqual(['cookie.handoff', 'maxResponseBytes']);
});

it('counts what a new session would have to ask for, unless the operator said yes', () => {
  const editions = new PolicyEditions(edition('a', [rule('permit', 'session.headed')]), false);
  const rules = editions.begin(undefined);
  rules.granted.add('session.headed');
  const decide = () => ({ allowed: false, approval: 'operator' as const, reason: 'ask' });
  const asking = { ...edition('b'), authorizer: { version: 'b', decide } };
  expect(editions.replace(asking).outdated).toEqual({ 'session.headed': 1 });
  rules.approved.add('session.headed');
  expect(rules.outdated).toEqual([]);
});

it('asks again about an address after a change', async () => {
  const permit = rule('permit', 'request.loopback');
  const editions = new PolicyEditions(edition('a', [permit]), false);
  const network = editions.begin(undefined).networkPolicy();
  const visit = () => network.checkRequest({ hostname: 'localhost' });
  await visit();
  editions.replace(edition('b'));
  await expect(visit()).rejects.toThrow();
  editions.replace(edition('a', [permit]));
  await expect(visit()).rejects.toThrow();
});

it('tells its approvals which policies they were given under', () => {
  const first = edition('a');
  const editions = new PolicyEditions(first, false);
  const rules = editions.begin(undefined);
  expect(rules.identity).toBe(first.version);
  editions.replace(edition('b', [], { extractMaxBytes: 1 }));
  const second = rules.identity;
  expect(second).not.toBe(first.version);
  // Going back adds nothing new.
  editions.replace(first);
  expect(rules.identity).toBe(second);
  expect(rules.chain).toEqual(['a', 'b']);
});

it('refuses a change that a session could not follow, for all of them', () => {
  const editions = new PolicyEditions(edition('0'), false);
  const old = editions.begin(undefined);
  for (let i = 1; i < 16; i += 1) editions.replace(edition(String(i)));
  const fresh = editions.begin(undefined);
  expect(() => editions.replace(edition('16'))).toThrow(/Close the oldest sessions/);
  expect([editions.current.id, fresh.chain.length]).toEqual(['15', 1]);
  expect(editions.replace(edition('3')).changed).toBe(true);
  old.end();
  expect(editions.replace(edition('16'))).toMatchObject({ changed: true, sessions: 1 });
});
