import { expect, it } from 'vitest';
import { navigationFailureDetail } from './navigation-failure.js';
import { refusalFacts } from './refusal.js';

it('names the rule and what would help', () => {
  expect(refusalFacts({ rule: 'blockLoopback', hostname: 'localhost' })).toEqual({
    rule: 'blockLoopback',
    remedy: expect.stringContaining('request.loopback'),
  });
  expect(refusalFacts({ rule: 'floor.metadata' }).remedy).toContain('never');
  expect(refusalFacts({ rule: 'resolvedPrivate' }).remedy).toContain('without one, AGENTBROWSER_');
  expect(refusalFacts({ rule: 'operator.no-banks' })).toEqual({ rule: 'operator.no-banks' });
});

it.each([
  undefined,
  null,
  'x',
  {},
  { rule: 7 },
  { rule: '' },
  { rule: 'a b' },
  { rule: 'a'.repeat(200) },
  { rule: 'constructor()' },
])('takes no rule from %j', (details) => {
  expect(refusalFacts(details)).toEqual({});
});

it('tells a blocked navigation apart by its rule, and nothing more', () => {
  const error = {
    code: 'POLICY_DENIED',
    message: 'secret',
    details: { reason: 'egress_policy', rule: 'blockPrivateIPs', hostname: '10.0.0.5' },
  };
  expect(navigationFailureDetail(error)).toEqual({
    code: 'POLICY_DENIED',
    message: 'Navigation failed: egress_policy',
    retryable: false,
    details: {
      reason: 'egress_policy',
      rule: 'blockPrivateIPs',
      remedy: expect.stringContaining('request.private'),
    },
  });
  const other = { ...error, details: { ...error.details, reason: 'dns_unresolved' } };
  expect(navigationFailureDetail(other)?.details).toEqual({ reason: 'dns_unresolved' });
});
