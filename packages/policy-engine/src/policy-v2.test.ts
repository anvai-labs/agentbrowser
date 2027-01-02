/** ADR-037: version 2 of the policy. Every action can be allowed, asked about or refused. */
import { readFileSync } from 'node:fs';
import { NetworkPolicy } from '@agentbrowser/policy';
import {
  CEDAR_SCHEMA_V2,
  type PolicyDocumentV2,
  parsePolicyDocument,
} from '@agentbrowser/protocol';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import { describe, expect, it } from 'vitest';
import { type AuthorizationRequest, approvalModeOf, egressExceptionsOf } from './authorizer.js';
import { CedarAuthorizer, documentVersion } from './cedar-authorizer.js';
import { operatorCheck } from './operator-check.js';

const rule = (effect: 'permit' | 'forbid', action: string, when = '') =>
  `${effect}(principal, action == AgentBrowser::Action::"${action}", resource)${when ? ` when { ${when} }` : ''};`;
const allow = (action: string, when = '') => [
  rule('permit', action, when),
  rule('permit', `${action}.unattended`, when),
];
const host = (name: string) => `context has host && context.host == "${name}"`;
const document = (
  unlistedSites: PolicyDocumentV2['unlistedSites'],
  ...rules: string[]
): PolicyDocumentV2 => ({
  version: 'agentbrowser-policy/v2',
  unlistedSites,
  approvalRules: [],
  policies: rules.map((text, i) => ({
    key: `r${i}`,
    ruleId: `r${i}`,
    cedar: `@rule("r${i}") ${text}`,
  })),
});
const load = (...args: Parameters<typeof document>) =>
  new CedarAuthorizer({ document: document(...args) });

/** What a session gets to hear about one destination, without and with the operator's yes. */
async function reach(authorizer: CedarAuthorizer, url: string, ...addresses: string[]) {
  const exceptions = egressExceptionsOf(authorizer);
  const visit = async (answered: boolean) => {
    const policy = new NetworkPolicy({
      blockLoopback: true,
      blockPrivateIPs: true,
      blockMetadata: true,
      exceptions: {
        allowLoopback: (c) =>
          exceptions.allowLoopback(c) || (answered && exceptions.mayAsk?.(c, false) === true),
        allowPrivate: (c) =>
          exceptions.allowPrivate(c) || (answered && exceptions.mayAsk?.(c, false) === true),
        allowRequest: (c) =>
          exceptions.allowRequest?.(c) === true ||
          (answered && exceptions.mayAsk?.(c, false) === true),
      },
    });
    const { hostname, port } = new URL(url);
    await policy.checkRequest({ hostname, url });
    await policy.checkResolvedAddresses(addresses, { hostname, port: Number(port || 443) });
  };
  for (const answered of [false, true])
    if (
      await visit(answered).then(
        () => true,
        () => false
      )
    )
      return answered ? 'ask' : 'allow';
  return 'deny';
}
const PUBLIC = '93.184.216.34';

describe('sites', () => {
  const rules = [
    ...allow('connect', host('good.test')),
    rule('permit', 'connect', host('ask.test')),
    rule('forbid', 'connect.unattended', host('held.test')),
    rule('forbid', 'connect', host('bad.test')),
  ];

  it.each([
    ['allow', ['allow', 'ask', 'ask', 'deny', 'allow']],
    ['ask', ['allow', 'ask', 'ask', 'deny', 'ask']],
    ['deny', ['allow', 'ask', 'deny', 'deny', 'deny']],
  ] as const)('unlisted sites: %s', async (unlisted, expected) => {
    const authorizer = load(unlisted, ...rules);
    const names = ['good', 'ask', 'held', 'bad', 'other'];
    const answers = await Promise.all(
      names.map((name) => reach(authorizer, `https://${name}.test/`, PUBLIC))
    );
    expect(answers).toEqual(expected);
  });

  it('never lets the rule for a name lead to this machine or the local network', async () => {
    const authorizer = load('deny', ...allow('connect', host('good.test')));
    for (const address of ['127.0.0.1', '::1', '10.0.0.1', '169.254.169.254'])
      expect(await reach(authorizer, 'https://good.test/', address)).toBe('deny');
    // Nor does a rule for everything.
    expect(await reach(load('allow', ...allow('connect')), 'https://x.test/', '10.0.0.1')).toBe(
      'deny'
    );
  });

  it('decides about local addresses with rules of their own, also where sites are listed', async () => {
    const authorizer = load(
      'deny',
      ...allow('connect.loopback', 'context has port && context.port == 3000'),
      rule('permit', 'connect.loopback', 'context has port && context.port == 4000'),
      ...allow('connect.private', 'context has ip && context.ip.isInRange(ip("10.1.0.0/16"))'),
      rule('permit', 'connect.private', 'context has ip && context.ip.isInRange(ip("10.2.0.0/16"))')
    );
    const both = ['::1', '127.0.0.1'];
    expect(await reach(authorizer, 'http://localhost:3000/', ...both)).toBe('allow');
    expect(await reach(authorizer, 'http://localhost:4000/', ...both)).toBe('ask');
    expect(await reach(authorizer, 'http://localhost:5000/', ...both)).toBe('deny');
    for (const [address, answer] of [
      ['10.1.0.1', 'allow'],
      ['10.2.0.1', 'ask'],
      ['10.3.0.1', 'deny'],
    ] as const)
      expect(await reach(authorizer, `http://${address}/`, address)).toBe(answer);
  });

  it('refuses an address with several private parts when one of them is refused', () => {
    const ask = rule(
      'permit',
      'connect.private',
      'context has ip && context.ip.isInRange(ip("10.0.0.0/8"))'
    );
    const decide = (...addresses: string[]) =>
      load(
        'allow',
        ask,
        rule('forbid', 'connect.private', 'context has ip && context.ip == ip("10.9.9.9")')
      ).decide({
        action: 'request.private',
        context: {
          phase: 'resolved',
          target: addresses[0] ?? '',
          addressClasses: ['private'],
          privateSources: addresses.map((address) => ({ address, type: 'ipv4' })),
        },
      });
    expect(decide('10.0.0.1', '10.0.0.2')).toMatchObject({ allowed: false, approval: 'operator' });
    for (const other of ['192.168.0.1', '10.9.9.9']) {
      expect(decide('10.0.0.1', other)).not.toHaveProperty('approval');
      expect(decide(other, '10.0.0.1')).not.toHaveProperty('approval');
    }
  });
});

describe('everything else', () => {
  const capabilities = [
    'cdp.attach',
    'downloads',
    'serviceWorkers',
    'cookie.seed',
    'cookie.export',
    'session.headed',
  ] as const;

  it.each(capabilities)('can allow, ask about and refuse %s', (action) => {
    const decide = (...rules: string[]) => load('allow', ...rules).decide({ action, context: {} });
    expect(decide(...allow(action))).toMatchObject({ allowed: true, ruleMatched: 'r0' });
    expect(decide(...allow(action))).not.toHaveProperty('approval');
    expect(decide(rule('permit', action))).toMatchObject({
      allowed: false,
      approval: 'operator',
      ruleMatched: 'r0',
    });
    expect(decide(...allow(action), rule('forbid', `${action}.unattended`))).toMatchObject({
      approval: 'operator',
      ruleMatched: 'r2',
    });
    for (const refused of [
      decide(),
      decide(rule('permit', `${action}.unattended`)),
      decide(...allow(action), rule('forbid', action)),
    ]) {
      expect(refused.allowed).toBe(false);
      expect(refused).not.toHaveProperty('approval');
    }
  });

  it('keeps the pair for page actions, and the operator decides every copied sign-in', () => {
    const authorizer = load('allow', rule('permit', 'act'), rule('permit', 'cookie.handoff'));
    expect(approvalModeOf(authorizer, { effect: 'read' })).toBe('required');
    expect(
      authorizer.decide({ action: 'cookie.handoff', context: { domain: 'a.test' } }).allowed
    ).toBe(true);
  });

  it('asks nobody once the engine has failed', () => {
    const authorizer = load('ask', rule('permit', 'downloads'));
    authorizer.decide({ action: 'act', context: { effect: 7 } } as unknown as AuthorizationRequest);
    expect(authorizer.healthy).toBe(false);
    expect(authorizer.decide({ action: 'downloads', context: {} })).toMatchObject({
      allowed: false,
      ruleMatched: 'engine.error',
    });
    const c = {
      phase: 'hostname' as const,
      target: 'a.test',
      addressClasses: [],
      privateSources: [],
    };
    expect(egressExceptionsOf(authorizer).mayAsk?.(c, true)).toBe(false);
  });
});

describe('the document', () => {
  it('has its own fields and its own names', () => {
    const good = document('deny');
    expect(parsePolicyDocument(good)).toEqual(good);
    const { unlistedSites: _, ...without } = good;
    expect(() => parsePolicyDocument(without)).toThrow('unlistedSites');
    expect(() => parsePolicyDocument({ ...good, unknownRisk: 'allow' })).toThrow('unknownRisk');
    const decided = { id: 'pay', effect: 'transaction', decision: 'deny' };
    expect(() => parsePolicyDocument({ ...good, approvalRules: [decided] })).toThrow('decision');
    for (const old of ['request', 'request.loopback'])
      expect(() => load('allow', rule('permit', old))).toThrow('validation failed');
  });

  it('has another version when unlisted sites are treated differently', () => {
    expect(documentVersion(document('deny'))).not.toBe(documentVersion(document('ask')));
  });

  it('pairs every action but the copy of a sign-in', () => {
    const parsed = cedar.schemaToJson(CEDAR_SCHEMA_V2);
    if (parsed.type !== 'success') throw new Error('schema does not parse');
    const actions = Object.keys(parsed.json.AgentBrowser?.actions ?? {});
    const first = actions.filter((name) => !name.endsWith('.unattended'));
    expect(first.filter((name) => !actions.includes(`${name}.unattended`))).toEqual([
      'cookie.handoff',
    ]);
    expect(actions.length).toBe(2 * first.length - 1);
  });
});

it('the example refuses unlisted sites, and asks where it says so', async () => {
  const path = new URL('../../../examples/policy/listed-sites.json', import.meta.url);
  const authorizer = new CedarAuthorizer({
    document: parsePolicyDocument(JSON.parse(readFileSync(path, 'utf8'))),
  });
  for (const [url, address, answer] of [
    ['https://shop.example.com/', PUBLIC, 'allow'],
    ['https://mail.example.com/', PUBLIC, 'ask'],
    ['https://other.example/', PUBLIC, 'deny'],
    ['http://localhost:3000/', '127.0.0.1', 'allow'],
    ['http://localhost:5432/', '127.0.0.1', 'deny'],
  ] as const)
    expect([url, await reach(authorizer, url, address)]).toEqual([url, answer]);
  expect(approvalModeOf(authorizer, { effect: 'unknown' })).toBe('allow');
  expect(approvalModeOf(authorizer, { effect: 'transaction' })).toBe('required');
  expect(authorizer.decide({ action: 'downloads', context: {} }).approval).toBe('operator');
});

it('promises no approval for a local address that another rule refuses', () => {
  const answer = (...rules: string[]) =>
    operatorCheck(
      load('allow', ...rules),
      { action: 'request.private', target: '10.0.0.5' },
      {
        approvals: true,
        onRisk: undefined,
        handoff: false,
      }
    )[0]?.answer;
  const held = rule('permit', 'connect.private');
  expect(answer(held)).toMatchObject({ decision: { approval: 'operator' } });
  expect(
    answer(held, rule('forbid', 'connect', 'context has host && context.host == "10.0.0.5"'))
  ).not.toMatchObject({ decision: { approval: 'operator' } });
});

describe('policy check', () => {
  const people = { approvals: true, onRisk: undefined, handoff: false };
  const ask = (
    authorizer: CedarAuthorizer,
    request: Parameters<typeof operatorCheck>[1],
    answers = people
  ) => operatorCheck(authorizer, request, answers)[0]?.answer;

  it('says where the operator has the last word, if anybody can be asked', () => {
    const authorizer = load(
      'ask',
      rule('permit', 'downloads'),
      rule('permit', 'connect.loopback'),
      rule('forbid', 'connect', host('127.0.0.2'))
    );
    for (const request of [
      { action: 'downloads' },
      { action: 'request', target: 'a.test' },
      { action: 'request', target: '127.0.0.1' },
      { action: 'request.loopback', target: '127.0.0.1' },
    ] as const) {
      expect(ask(authorizer, request)).toMatchObject({
        decision: { allowed: false, approval: 'operator' },
      });
      const alone = ask(authorizer, request, { ...people, approvals: false });
      expect(alone).toMatchObject({ decision: { allowed: false } });
      expect(alone).not.toHaveProperty('decision.approval');
    }
    // Another rule refuses this one, so a yes would not help.
    expect(ask(authorizer, { action: 'request', target: '127.0.0.2' })).not.toHaveProperty(
      'decision.approval'
    );
  });
});
