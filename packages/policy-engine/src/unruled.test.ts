import type { EgressExceptionContext } from '@agentbrowser/policy';
import { expect, it } from 'vitest';
import { egressExceptionsOf } from './authorizer.js';
import { CedarAuthorizer } from './cedar-authorizer.js';
import { policyDocumentFromEnvironment } from './index.js';
import { LegacyAuthorizer } from './legacy-authorizer.js';

const at = (type: 'loopback' | 'private', ...addresses: string[]): EgressExceptionContext => ({
  phase: 'hostname',
  target: addresses[0] ?? 'localhost',
  addressClasses: [type],
  privateSources: addresses.map((address) => ({ address, type: 'ipv4' })),
});
const cedar = (text: string) =>
  new CedarAuthorizer({
    defaultTenant: 'local',
    document: {
      schemaVersion: 1,
      policies: [{ key: 'k', ruleId: 'r', cedar: `@rule("r") ${text}` }],
    },
  });

it('counts a forbid whatever it is called, and next to an exported default', () => {
  const own = {
    key: 'own',
    ruleId: 'operator.no-loopback',
    cedar:
      '@rule("operator.no-loopback") forbid(principal, action == AgentBrowser::Action::"request.loopback", resource);',
  };
  const exported = policyDocumentFromEnvironment({});
  for (const policies of [exported.policies, [...exported.policies, own], [own]]) {
    const authorizer = new CedarAuthorizer({
      defaultTenant: 'local',
      document: { ...exported, policies },
    });
    expect(egressExceptionsOf(authorizer).mayAsk?.(at('loopback'), true)).toBe(false);
  }
});

it('tells a missing rule from a rule that forbids', () => {
  const unruled = (
    authorizer: CedarAuthorizer | LegacyAuthorizer,
    context: EgressExceptionContext
  ) => egressExceptionsOf(authorizer).mayAsk?.(context, true);
  const other = 'permit(principal, action == AgentBrowser::Action::"downloads", resource);';
  const forbid = (action: string) =>
    `forbid(principal, action == AgentBrowser::Action::"${action}", resource);`;
  for (const authorizer of [new LegacyAuthorizer({}), cedar(other)]) {
    expect(unruled(authorizer, at('loopback'))).toBe(true);
    expect(unruled(authorizer, at('private', '10.0.0.1'))).toBe(true);
  }
  expect(unruled(cedar(forbid('request.loopback')), at('loopback'))).toBe(false);
  expect(unruled(cedar(forbid('request.private')), at('private', '10.0.0.1'))).toBe(false);
  // A forbid on any one source counts, even after a source that no rule covers.
  const second = `forbid(principal, action == AgentBrowser::Action::"request.private", resource)
    when { context has ip && context.ip.isInRange(ip("10.9.0.0/16")) };`;
  expect(unruled(cedar(second), at('private', '192.168.1.1', '10.9.0.1'))).toBe(false);
  expect(unruled(cedar(second), at('private', '10.9.0.1', '192.168.1.1'))).toBe(false);
});
