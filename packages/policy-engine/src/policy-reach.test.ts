import { ActionRiskPolicy } from '@agentbrowser/core';
import { NetworkPolicy } from '@agentbrowser/policy';
import { CEDAR_SCHEMA, type PolicyDocument } from '@agentbrowser/protocol';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import { describe, expect, it, vi } from 'vitest';
import {
  type AuthorizationRequest,
  type Authorizer,
  approvalModeOf,
  egressExceptionsOf,
} from './authorizer.js';
import { CedarAuthorizer } from './cedar-authorizer.js';
import { policyCheck } from './check.js';
import { LegacyAuthorizer } from './legacy-authorizer.js';
import { TenantBindingAuthorizer } from './tenant-binding.js';

// Observed, not replaced: the real engine still decides.
vi.mock('@cedar-policy/cedar-wasm/nodejs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cedar-policy/cedar-wasm/nodejs')>();
  return { ...actual, statefulIsAuthorized: vi.fn(actual.statefulIsAuthorized) };
});

// A rule an operator writes must reach the decision it names. Each case here
// loaded cleanly and then silently never applied.

const ACTION = 'AgentBrowser::Action::';
const PERMIT_ACT = `permit(principal, action in [${ACTION}"act", ${ACTION}"act.unattended"], resource);`;

function load(...cedarTexts: string[]): CedarAuthorizer {
  const document: PolicyDocument = {
    version: 'agentbrowser-policy/v1',
    baseline: 'none',
    unknownRisk: 'allow',
    approvalRules: [],
    policies: cedarTexts.map((text, index) => ({
      key: `operator.rule-${index}`,
      ruleId: `operator.rule-${index}`,
      cedar: `@rule("operator.rule-${index}") ${text}`,
    })),
  };
  return new CedarAuthorizer({ document });
}

const networkPolicyFor = (authorizer: Authorizer) =>
  new NetworkPolicy({
    blockLoopback: true,
    blockPrivateIPs: true,
    blockMetadata: true,
    exceptions: egressExceptionsOf(authorizer),
  });

const visit = async (authorizer: Authorizer, url: string, addresses: string[]) => {
  const { hostname, port } = new URL(url);
  const policy = networkPolicyFor(authorizer);
  await policy.checkRequest({ hostname, url });
  await policy.checkResolvedAddresses(addresses, { hostname, port: Number(port || 443) });
};

describe('request rules', () => {
  const forbidEvil = `forbid(principal, action == ${ACTION}"request", resource) when { context.target == "evil.example" };`;

  it('enforces a forbid on a public host, and policy check agrees', async () => {
    const authorizer = load(forbidEvil);
    await expect(visit(authorizer, 'https://evil.example/', ['93.184.216.34'])).rejects.toThrow();
    await expect(
      visit(authorizer, 'https://good.example/', ['93.184.216.34'])
    ).resolves.toBeUndefined();

    const answer = (target: string) => policyCheck(authorizer, { action: 'request', target })[0];
    expect(answer('evil.example')?.answer).toMatchObject({
      decision: { allowed: false, ruleMatched: 'operator.rule-0' },
    });
    expect(answer('good.example')?.answer).toMatchObject({ decision: { allowed: true } });
  });

  it('keeps public egress open when no rule speaks about it', async () => {
    for (const authorizer of [load(PERMIT_ACT), new LegacyAuthorizer({})])
      await expect(
        visit(authorizer, 'https://good.example/', ['93.184.216.34'])
      ).resolves.toBeUndefined();
  });

  it('denies every request once the engine has failed', () => {
    const authorizer = load(PERMIT_ACT);
    authorizer.decide({ action: 'act', context: { effect: 7 } } as unknown as AuthorizationRequest);
    expect(authorizer.healthy).toBe(false);
    expect(egressExceptionsOf(authorizer).allowRequest?.(egressContext())).toBe(false);
  });
});

describe('loopback rules', () => {
  const onlyPort3000 = `permit(principal, action == ${ACTION}"request.loopback", resource) when { context has port && context.port == 3000 };`;

  it('opens one port, on dual-stack localhost, and nothing else', async () => {
    const authorizer = load(onlyPort3000);
    const dualStack = ['::1', '127.0.0.1'];
    await expect(visit(authorizer, 'http://localhost:3000/', dualStack)).resolves.toBeUndefined();
    for (const port of [5432, 5709])
      await expect(visit(authorizer, `http://localhost:${port}/`, dualStack)).rejects.toMatchObject(
        { details: { rule: 'blockLoopback' } }
      );
  });

  it('can name the requested host for a resolved address', async () => {
    const authorizer = load(
      `permit(principal, action == ${ACTION}"request.loopback", resource) when { context has host && context.host == "app.test" };`
    );
    await expect(visit(authorizer, 'http://app.test:80/', ['127.0.0.1'])).resolves.toBeUndefined();
    await expect(visit(authorizer, 'http://other.test:80/', ['127.0.0.1'])).rejects.toThrow();
  });

  it('answers policy check for a port as enforcement would', () => {
    const authorizer = load(onlyPort3000);
    const check = (port?: number) =>
      policyCheck(authorizer, {
        action: 'request',
        target: '127.0.0.1',
        ...(port !== undefined ? { port } : {}),
      })[0]?.answer;
    expect(check(3000)).toMatchObject({ decision: { allowed: true } });
    expect(check(5432)).toMatchObject({ decision: { allowed: false } });
    expect(check()).toMatchObject({ decision: { allowed: false } });
  });
});

describe('act rules', () => {
  const classify = (url: string, name = 'Pay') =>
    new ActionRiskPolicy().classify({
      action: 'click',
      url,
      element: { ref: 'e1_1', role: 'button', name },
    });

  it.each([
    ['hostname', 'context has hostname && context.hostname == "bank.example"'],
    ['action', 'context has action && context.action == "click"'],
    ['role', 'context has role && context.role == "button"'],
    ['name', 'context has name && context.name == "Pay"'],
  ])('enforces a forbid keyed on %s', (_field, condition) => {
    const authorizer = load(
      PERMIT_ACT,
      `forbid(principal, action == ${ACTION}"act", resource) when { ${condition} };`
    );
    for (const url of ['https://bank.example/x', 'https://bank.example./x'])
      expect(approvalModeOf(authorizer, classify(url))).toBe('deny');
  });

  it('leaves other hosts alone', () => {
    const authorizer = load(
      PERMIT_ACT,
      `forbid(principal, action == ${ACTION}"act", resource) when { context has hostname && context.hostname == "bank.example" };`
    );
    expect(approvalModeOf(authorizer, classify('https://shop.example/'))).toBe('allow');
  });
});

describe('text from a page cannot disable the policy engine', () => {
  it('decides on malformed Unicode instead of failing for every later request', () => {
    const authorizer = load(PERMIT_ACT);
    for (const name of ['\ud800', 'Pay\udc00', '\0']) {
      const decision = authorizer.decide({
        action: 'act',
        context: { effect: 'read', hostname: 'h.example', action: 'click', role: name, name },
      });
      expect(decision.allowed).toBe(true);
    }
    policyCheck(authorizer, { action: 'act', context: { effect: '\ud800' } });
    expect(authorizer.healthy).toBe(true);
  });
});

describe('policy check answers as enforcement does', () => {
  it('spells an act hostname as enforcement does', () => {
    const authorizer = load(
      PERMIT_ACT,
      `forbid(principal, action == ${ACTION}"act", resource) when { context has hostname && ["bank.example", "::1"].contains(context.hostname) };`
    );
    for (const hostname of ['BANK.example', 'bank.example.', '[::1]'])
      expect(
        policyCheck(authorizer, { action: 'act', context: { effect: 'read', hostname } })[0]?.answer
      ).toMatchObject({ decision: { allowed: false } });
    expect(
      approvalModeOf(
        authorizer,
        new ActionRiskPolicy().classify({ action: 'click', url: 'http://[::1]/' })
      )
    ).toBe('deny');
  });

  it('refuses a bracketed IPv4 address, as enforcement does', async () => {
    const authorizer = load(PERMIT_ACT);
    await expect(
      networkPolicyFor(authorizer).checkRequest({ hostname: '[8.8.8.8]' })
    ).rejects.toThrow();
    expect(policyCheck(authorizer, { action: 'request', target: '[8.8.8.8]' })[0]).toMatchObject({
      classSet: 'invalid',
    });
  });

  const forbid = (condition: string) =>
    `forbid(principal, action == ${ACTION}"request", resource) when { ${condition} };`;
  const permit = (condition: string) =>
    `permit(principal, action == ${ACTION}"request.loopback", resource) when { ${condition} };`;

  it.each([
    ['EVIL.example', forbid('context has host && context.host == "evil.example"'), false],
    ['evil.example.', forbid('context.target == "evil.example"'), false],
    ['good.example', forbid('context.phase == "resolved"'), false],
    ['93.184.216.34', forbid('context.phase == "resolved"'), false],
    ['LOCALHOST', permit('context has host && context.host == "localhost"'), true],
    ['localhost', permit('context.target == "localhost"'), false],
    ['::1', permit('context has host && context.host == "::1"'), true],
    ['[::1]', permit('context.target == "[::1]"'), false],
    [
      'bücher.example',
      forbid('context has host && context.host == "xn--bcher-kva.example"'),
      false,
    ],
    [
      '[2606:4700:0:0:0:0:0:1111]',
      forbid('context has host && context.host == "2606:4700::1111"'),
      false,
    ],
    ['[::ffff:8.8.8.8]', forbid('context has host && context.host == "::ffff:808:808"'), false],
    ['good.example', forbid('!(context has port)'), true],
  ])('%s under %s', async (target, rule, allowed) => {
    const authorizer = load(rule);
    // Enforcement always sees what a URL carries: a normalized host and a port.
    const { hostname } = new URL(`https://${target === '::1' ? '[::1]' : target}/`);
    const destination = { hostname, port: 443 };
    const resolved = /localhost/i.test(target)
      ? ['::1', '127.0.0.1']
      : target.includes('::1')
        ? ['::1']
        : [hostname.startsWith('[') ? hostname.slice(1, -1) : '93.184.216.34'];
    const policy = networkPolicyFor(authorizer);
    const enforced = await policy
      .checkRequest({ hostname, url: `https://${hostname}/` })
      .then(() => policy.checkResolvedAddresses(resolved, destination))
      .then(
        () => true,
        () => false
      );
    expect(enforced).toBe(allowed);
    expect(policyCheck(authorizer, { action: 'request', target })[0]?.answer).toMatchObject({
      decision: { allowed },
    });
  });
});

describe('the schema promises only what enforcement supplies', () => {
  it('does not mistake a key or a string for an impossible policy', () => {
    const document: PolicyDocument = {
      version: 'agentbrowser-policy/v1',
      unknownRisk: 'allow',
      approvalRules: [],
      policies: [
        {
          key: 'operator.impossible',
          ruleId: 'operator.impossible',
          cedar: `@rule("operator.impossible") forbid(principal, action == ${ACTION}"act", resource) when { context has name && context.name == "impossible \u0440aypal" };`,
        },
      ],
    };
    expect(() => new CedarAuthorizer({ document })).not.toThrow();
  });

  it('refuses a policy that can never apply', () => {
    for (const condition of [
      'principal has headless && principal.headless',
      'context has portNumber && context.portNumber == 1',
    ])
      expect(() =>
        load(`forbid(principal, action == ${ACTION}"act", resource) when { ${condition} };`)
      ).toThrow('can never apply');
  });

  it('supplies every declared context attribute on the real paths', async () => {
    const sent = new Map<string, Set<string>>();
    const asked = vi.mocked(cedar.statefulIsAuthorized);
    asked.mockClear();
    const authorizer = load(PERMIT_ACT, ...PERMIT_EGRESS);
    const bound = new TenantBindingAuthorizer(authorizer, 'qa');
    await visit(bound, 'http://localhost:3000/', ['127.0.0.1']);
    await visit(bound, 'http://10.0.0.1:3000/', ['10.0.0.1']);
    approvalModeOf(
      bound,
      new ActionRiskPolicy().classify({
        action: 'click',
        url: 'https://bank.example/',
        element: { ref: 'e1_1', role: 'button', name: 'Pay' },
      })
    );
    for (const action of CAPABILITIES) bound.decide({ action, context: {} });
    bound.decide({ action: 'cookie.handoff', context: { domain: 'bank.example' } });
    for (const [call] of asked.mock.calls) {
      const keys = sent.get(call.action.id) ?? new Set<string>();
      for (const key of Object.keys(call.context)) keys.add(key);
      sent.set(call.action.id, keys);
    }

    const parsed = cedar.schemaToJson(CEDAR_SCHEMA);
    if (parsed.type !== 'success') throw new Error('schema does not parse');
    const namespace = parsed.json.AgentBrowser;
    for (const [action, declaration] of Object.entries(namespace?.actions ?? {})) {
      const context = declaration.appliesTo?.context as { attributes: Record<string, unknown> };
      expect([action, Object.keys(context.attributes).sort()]).toEqual([
        action,
        [...(sent.get(action) ?? [])].sort(),
      ]);
    }
    for (const entity of Object.values(namespace?.entityTypes ?? {}))
      expect(
        Object.keys((entity as { shape?: { attributes?: object } }).shape?.attributes ?? {})
      ).toEqual([]);
  });
});

const CAPABILITIES = [
  'cdp.attach',
  'downloads',
  'serviceWorkers',
  'cookie.seed',
  'cookie.export',
  'session.headed',
] as const;
const PERMIT_EGRESS = ['request.loopback', 'request.private'].map(
  (action) => `permit(principal, action == ${ACTION}"${action}", resource);`
);
function egressContext() {
  return {
    phase: 'hostname' as const,
    target: 'good.example',
    addressClasses: [],
    privateSources: [],
  };
}
