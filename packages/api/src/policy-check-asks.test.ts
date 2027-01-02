/** ADR-036: a policy answer says where the operator is asked, and that is where they are asked. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadPolicyFile } from '@agentbrowser/policy-engine';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local } = useLocalProfile();

const ask = async (action: string, more: object = {}) => {
  const { answers } = await local.agent.policyCheck({ action, ...more });
  return answers.map(({ answer: { decision } }) =>
    decision ? [decision.allowed, decision.approval ?? null] : 'depends'
  );
};
const policy = (...rules: string[]) => ({
  version: 'agentbrowser-policy/v1',
  unknownRisk: 'allow',
  approvalRules: [],
  policies: rules.map((cedar, i) => ({
    key: `operator.r${i}#1`,
    ruleId: `operator.r${i}`,
    cedar: `@rule("operator.r${i}") ${cedar}`,
  })),
});
const startWith = async (...rules: string[]) => {
  const path = join(local.dir, 'policy.json');
  await writeFile(path, JSON.stringify(policy(...rules)), { mode: 0o600 });
  const { authorizer } = await loadPolicyFile(path, { apiKeysConfigured: true });
  await local.start({
    engine: new FakeEngine(),
    policy: { authorizer, version: authorizer.version, limits: {} },
  });
};
const all = (action: string, when = '') =>
  `(principal, action == AgentBrowser::Action::"${action}", resource)${when ? ` when { ${when} }` : ''};`;

it('agrees with what happens when a page is opened', async () => {
  await local.start({ engine: new FakeEngine() });
  const { sessions } = local.agent;
  const { sessionId } = await sessions.create({});
  const { pageId } = await sessions.createPage(sessionId);
  const own = (local.app.server.address() as { port: number }).port;
  for (const [target, port, code] of [
    ['localhost', 3000, 'APPROVAL_REQUIRED'],
    ['127.0.0.1', 3000, 'APPROVAL_REQUIRED'],
    ['10.1.2.3', 80, 'APPROVAL_REQUIRED'],
    ['localhost', own, 'POLICY_DENIED'],
    ['169.254.169.254', 80, 'POLICY_DENIED'],
    ['8.8.8.8', 80, 'reached'],
  ] as const) {
    const visit = sessions.navigate(sessionId, pageId, { url: `http://${target}:${port}/` });
    expect((await refused(visit)).code, target).toBe(code);
    expect(await ask('request', { target, port }), target).toEqual([
      [code === 'reached', code === 'APPROVAL_REQUIRED' ? 'operator' : null],
    ]);
  }
  expect(await ask('request', { target: 'example.com' })).toEqual([
    [true, null],
    'depends',
    'depends',
    'depends',
  ]);
}, 30_000);

it('says so for what the local profile asks about', async () => {
  await local.start({ engine: new FakeEngine() });
  for (const action of ['downloads', 'serviceWorkers', 'cookie.export'])
    expect(await ask(action), action).toEqual([[true, 'operator']]);
  expect(await ask('cookie.seed')).toEqual([[true, null]]);
  expect(await ask('act', { context: { effect: 'transaction' } })).toEqual([[true, 'operator']]);
  expect(await ask('act.unattended', { context: { effect: 'transaction' } })).toEqual([
    [false, 'operator'],
  ]);
  expect(await ask('act', { context: { effect: 'read' } })).toEqual([[true, null]]);
  for (const action of ['clickAt', 'uploadAt', 'upload'])
    expect(await ask('act', { context: { action, effect: 'read' } })).toEqual([[true, 'operator']]);
  // No sign-in can be copied without a login browser.
  expect(await ask('cookie.handoff', { target: 'app.example.com' })).toEqual([[true, null]]);
  // These are about one rule, and nobody is asked about a rule.
  expect(await ask('request.loopback', { target: 'localhost', port: 3000 })).toEqual([
    [false, null],
  ]);
  for (const target of ['127.1', '2130706433', '0x7f.1'])
    expect(await ask('request', { target, port: 3000 }), target).toEqual([[false, 'operator']]);
  const long = `${'a.'.repeat(130)}localhost`;
  expect(await ask('request', { target: long, port: 3000 })).toEqual([[false, null]]);
  const { capabilities } = await local.agent.policy();
  expect(capabilities.downloads).toMatchObject({ allowed: true, approval: 'operator' });
  expect(capabilities['cookie.seed']).not.toHaveProperty('approval');
});

it('says nothing about the operator where a rule decides', async () => {
  await startWith(
    `permit${all('request.loopback', 'context has port && context.port == 3000')}`,
    `forbid${all('request.loopback', 'context has port && context.port == 4000')}`,
    `forbid${all('request', 'context has port && context.port == 5432')}`,
    `permit${all('downloads')}`,
    `forbid${all('serviceWorkers')}`
  );
  const at = (port: number) => ask('request', { target: 'localhost', port });
  expect(await at(3000)).toEqual([[true, null]]);
  expect(await at(4000)).toEqual([[false, null]]);
  // An approval would lift one refusal, and the other one stays.
  expect(await at(5432)).toEqual([[false, null]]);
  expect(await at(8080)).toEqual([[false, 'operator']]);
  expect(await ask('downloads')).toEqual([[true, null]]);
  expect(await ask('serviceWorkers')).toEqual([[false, null]]);
});

it('mentions the operator only where somebody is asked', async () => {
  vi.stubEnv('AGENTBROWSER_PROFILE', undefined);
  await local.start({ engine: new FakeEngine() });
  expect(await ask('request', { target: 'localhost', port: 3000 })).toEqual([[false, null]]);
  expect(await ask('downloads')).toEqual([[true, null]]);
  expect(await ask('act', { context: { effect: 'transaction' } })).toEqual([[true, 'operator']]);
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', undefined);
  await local.start({ engine: new FakeEngine() });
  expect(await ask('act', { context: { effect: 'transaction' } })).toEqual([[true, null]]);
});

it('applies the rules for actions that are not in a policy file', async () => {
  const rule = { effect: 'transaction' as const, action: 'click' as const };
  await local.start({
    engine: new FakeEngine(),
    approvalPolicy: {
      rules: [
        { ...rule, id: 'pay', name: 'Pay', decision: 'allow' },
        { id: 'hello', name: 'Hello', action: 'click', effect: 'read', decision: 'required' },
      ],
    },
  });
  const about = (matchedRule: string, effect: string) =>
    ask('act', { context: { matchedRule, effect } });
  expect(await about('pay', 'transaction')).toEqual([[true, null]]);
  expect(await about('hello', 'read')).toEqual([[true, 'operator']]);
});

it('asks about each sign-in copy where there is a login browser', async () => {
  await local.start({ engine: new FakeEngine(), loginBrowser: true });
  expect(await ask('cookie.handoff', { target: 'app.example.com' })).toEqual([[true, 'operator']]);
  const { capabilities } = await local.agent.policy();
  expect(capabilities['cookie.handoff']).toMatchObject({ allowed: true, approval: 'operator' });
});
