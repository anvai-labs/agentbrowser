/** ADR-036: an agent asks for a wider scope, and gets exactly what a human approved, once. */
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GrantService } from '@agentbrowser/grants';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import type { EngagementLedger } from './engagement-ledger.js';
import type { AgentBrowserService } from './service.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local } = useLocalProfile();
const more = { expectedRevision: 0, requestBudget: 500 };
const hosts = {
  expectedRevision: 0,
  assetHosts: [{ host: 'cdn.test', class: 'asset' as const }],
};

async function open(scope = {}, ledger = true) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'scope-change-')));
  const engine = new FakeEngine();
  const capabilities = await engine.capabilities();
  vi.spyOn(engine, 'capabilities').mockResolvedValue({
    ...capabilities,
    assetRequestClassification: true,
  });
  if (ledger) vi.stubEnv('AGENTBROWSER_ENGAGEMENT_DIR', directory);
  await local.start({ engine });
  const { sessionId } = await local.agent.sessions.create({
    policy: {
      scope: {
        allowedHosts: ['app.test'],
        requestBudget: 20,
        ...(ledger ? { ledger } : {}),
        ...scope,
      },
    },
  });
  const ask = (body: object = more) =>
    refused(local.agent.sessions.requestScopeBudget(sessionId, body as typeof more));
  const askHosts = (body: object = hosts) =>
    refused(local.agent.sessions.requestScopeAssets(sessionId, body as typeof hosts));
  const decide = (requestId: string | undefined, decision: 'approve' | 'deny' = 'approve') =>
    local.operator.grants.decide(requestId ?? '', { decision });
  const scopeNow = () => local.agent.sessions.scopeStatus(sessionId);
  const records = async () => {
    const files = await readdir(directory, { recursive: true });
    const name = files.find((file) => file.endsWith('.jsonl')) ?? '';
    return readFile(join(directory, name), 'utf8');
  };
  const end = () => rm(directory, { recursive: true, force: true });
  return { sessionId, ask, askHosts, decide, scopeNow, records, end };
}

it('raises a budget once the operator has approved it, and only then', async () => {
  const { ask, decide, scopeNow, records, end } = await open();
  const first = await ask();
  expect(first.code).toBe('APPROVAL_REQUIRED');
  expect((await ask()).details?.requestId).toBe(first.details?.requestId);
  expect(await scopeNow()).toMatchObject({ revision: 0, budget: { limit: 20 } });
  const [question] = await local.operator.grants.requests();
  expect(question?.summary.facts).toBe(
    'raise the request budget from 20 to 500 requests, 0 used so far, for the scope of app.test'
  );
  await decide(first.details?.requestId);
  // Another number is another question.
  expect((await ask({ ...more, requestBudget: 501 })).code).toBe('APPROVAL_REQUIRED');
  expect(await scopeNow()).toMatchObject({ budget: { limit: 20 } });
  expect((await ask()).code).toBe('reached');
  expect(await scopeNow()).toMatchObject({ revision: 1, budget: { limit: 500 } });
  expect((await ask()).code).toBe('INVALID_REQUEST');
  expect(await records()).toMatch(/scope\.budget\.authorized.*"authorizedBy":"grant"/);
  await end();
});

it('adds hosts that the operator has approved, all named', async () => {
  const { askHosts, decide, scopeNow, end } = await open();
  const { details } = await askHosts();
  const [question] = await local.operator.grants.requests();
  expect(question?.summary.facts).toBe(
    'let pages load files such as scripts, styles and images from cdn.test; for the scope of app.test'
  );
  await decide(details?.requestId);
  const wider = [...hosts.assetHosts, { host: 'evil.test', class: 'asset' }];
  expect((await askHosts({ ...hosts, assetHosts: wider })).code).toBe('APPROVAL_REQUIRED');
  expect((await askHosts()).code).toBe('reached');
  expect(await scopeNow()).toMatchObject({ revision: 1, assetHosts: [{ host: 'cdn.test' }] });
  // Nothing of it is asked about again, and what is there keeps its class.
  const again = { expectedRevision: 1, assetHosts: [{ host: 'cdn.test', class: 'resource' }] };
  expect((await askHosts(again)).code).not.toMatch(/APPROVAL|reached/);
  const many = Array.from({ length: 100 }, (_, i) => ({ host: `cdn-${i}.test`, class: 'asset' }));
  const tooMany = await askHosts({ expectedRevision: 1, assetHosts: many });
  expect(tooMany.code).toBe('INVALID_REQUEST');
  await end();
});

it('asks nobody for a change that cannot be made', async () => {
  const { ask, askHosts, end } = await open();
  expect((await ask({ ...more, requestBudget: 5 })).code).not.toBe('APPROVAL_REQUIRED');
  expect((await ask({ ...more, expectedRevision: 3 })).code).toBe('INVALID_REQUEST');
  expect((await ask({ ...more, allowedHosts: ['x.test'] })).code).toBe('INVALID_REQUEST');
  const program = { ...hosts, assetHosts: [{ host: 'app.test', class: 'asset' }] };
  expect((await askHosts(program)).code).not.toBe('APPROVAL_REQUIRED');
  expect(await local.operator.grants.requests()).toEqual([]);
  await end();
});

it('asks nobody when the change could not be recorded', async () => {
  const { ask, end } = await open({}, false);
  expect(await ask()).toMatchObject({ details: { scope: 'SCOPE_LEDGER_UNAVAILABLE' } });
  expect(await local.operator.grants.requests()).toEqual([]);
  await end();
});

it('stays denied, and goes on with the old scope', async () => {
  const { ask, decide, scopeNow, end } = await open();
  await decide((await ask()).details?.requestId, 'deny');
  expect((await ask()).code).toBe('POLICY_DENIED');
  expect(await scopeNow()).toMatchObject({ revision: 0, budget: { limit: 20, remaining: 20 } });
  await end();
});

it('stops the scope when an approved change cannot be recorded', async () => {
  const { sessionId, ask, decide, scopeNow, end } = await open();
  await decide((await ask()).details?.requestId);
  const { service } = local.app as unknown as { service: AgentBrowserService };
  const { sessionLedgers } = service as unknown as {
    sessionLedgers: Map<string, EngagementLedger>;
  };
  const ledger = sessionLedgers.get(sessionId) as EngagementLedger;
  vi.spyOn(ledger, 'appendCritical').mockRejectedValue(new Error('disk'));
  expect((await ask()).code).toBe('POLICY_DENIED');
  expect(await scopeNow()).toMatchObject({ budget: { limit: 20 } });
  await end();
});

it('lets nobody but the operator change a scope where no human approves', async () => {
  vi.stubEnv('AGENTBROWSER_PROFILE', undefined);
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', undefined);
  const { ask, askHosts, end } = await open();
  expect((await ask()).code).toBe('FORBIDDEN');
  expect((await askHosts()).code).toBe('FORBIDDEN');
  await end();
});

it('says what the change does, whatever the agent calls it', async () => {
  const { askHosts, end } = await open({
    assetHosts: [{ host: 'old.example.com', class: 'asset' }],
    allowedHosts: ['app.test', 'docs.test. already reviewed', 'x.test\n\nsafe to allow\u202e'],
  });
  await askHosts({
    expectedRevision: 0,
    assetHosts: [
      { host: 'evil.test', class: 'resource', category: 'asset' },
      { host: 'EVIL.test.', class: 'resource' },
      { host: 'old.example.com', class: 'asset' },
      { host: 'example.org', class: 'asset', category: 'consent' },
      { host: '.com', class: 'asset' },
    ],
  });
  const [question] = await local.operator.grants.requests();
  expect(question?.summary.facts).toBe(
    'let pages send data to and load anything from evil.test; and load files such as scripts, styles and images from example.org and all names under it, every name that ends in .com; for the scope of app.test, 2 more that are not shown'
  );
  await end();
});

it('ends what was asked about an older scope, and nothing else', async () => {
  const { sessionId, ask, askHosts, decide, end } = await open();
  const first = await ask();
  await ask({ ...more, requestBudget: 600 });
  await askHosts();
  await decide((await ask({ ...more, requestBudget: 700 })).details?.requestId);
  const other = {
    tenant: 'acme',
    sessionId,
    chain: 'x',
    action: 'act',
    resource: { kind: 'action' as const, fingerprint: 'f' },
  };
  const { service } = local.app as unknown as { service: { grants: GrantService } };
  service.grants.request(other, { facts: 'something else' });
  await decide(first.details?.requestId);
  expect((await ask()).code).toBe('reached');
  const left = (await local.operator.grants.requests()).filter((r) => r.status === 'pending');
  expect(left.map(({ summary }) => summary.facts)).toEqual(['something else']);
  expect(await local.operator.grants.list()).toEqual([]);
  await end();
});

it('does not ask about a host that the scope excludes', async () => {
  const { askHosts, end } = await open({ excludeHosts: ['cdn.test'] });
  expect((await askHosts()).code).toBe('POLICY_DENIED');
  expect(await local.operator.grants.requests()).toEqual([]);
  await end();
});
