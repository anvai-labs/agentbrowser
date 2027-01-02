/** ADR-026: a policy that changes while the operator's sign-in is copied or used. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CedarAuthorizer } from '@agentbrowser/policy-engine';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { policyEdition } from './policy-session.js';
import { AgentBrowserService } from './service.js';
import { refused } from './test-support/local-profile.js';

const rule = (effect: 'permit' | 'forbid', action: string) =>
  `${effect}(principal, action == AgentBrowser::Action::"${action}", resource);`;
const edition = (...rules: string[]) => {
  const authorizer = new CedarAuthorizer({
    document: {
      version: 'agentbrowser-policy/v1',
      unknownRisk: 'allow',
      approvalRules: [],
      policies: rules.map((cedar, i) => ({
        key: `operator.r${i}#1`,
        ruleId: `operator.r${i}`,
        cedar: `@rule("operator.r${i}") ${cedar}`,
      })),
    },
  });
  return policyEdition(
    { authorizer, version: authorizer.version, limits: {} },
    { extractMaxBytes: 1000 }
  );
};
const ACTS = [rule('permit', 'act'), rule('permit', 'act.unattended')];
const COPIES = [
  rule('permit', 'session.headed'),
  rule('permit', 'cookie.handoff'),
  rule('permit', 'cookie.seed'),
];
const FORBIDS = edition(
  ...ACTS,
  rule('permit', 'session.headed'),
  rule('forbid', 'cookie.handoff'),
  rule('forbid', 'cookie.seed')
);
const SIGN_IN = {
  name: 's',
  value: 'a-long-secret-value',
  domain: 'example.com',
  path: '/',
  expires: -1,
  httpOnly: false,
  secure: true,
  sameSite: 'Lax',
};

/** A session with an approved handoff. `onRead` runs at each look into the login browser. */
async function approved(onRead: (service: AgentBrowserService, reads: number) => Promise<unknown>) {
  let reads = 0;
  const engine = new FakeEngine();
  const service: AgentBrowserService = new AgentBrowserService({
    engine,
    tenantsConfigured: true,
    policy: edition(...ACTS, ...COPIES),
    loginBrowser: {
      isEnabled: true,
      isOpen: true,
      status: () => ({ open: true }),
      read: async () => {
        reads += 1;
        await onRead(service, reads);
        return { cookies: [SIGN_IN], skipped: { partitioned: 0, expired: 0 } };
      },
    } as never,
  });
  const { sessionId } = await service.createSession({
    tenantId: 'owner',
    allowedHosts: ['example.com'],
  });
  const handOff = (approvalToken?: string) =>
    refused(
      service.handoffCookies(sessionId, {
        domains: ['example.com'],
        ...(approvalToken ? { approvalToken } : {}),
      })
    );
  const token = (await handOff()).details?.tokenId as string;
  await service.decideNonActApproval(sessionId, token, 'approve', {
    hosts: ['example.com'],
    expiresInMs: 60_000,
    maxActions: 10,
  });
  return { engine, service, sessionId, copied: await handOff(token) };
}

it('does not copy a sign-in that a new policy forbids before it is written', async () => {
  const { service, sessionId, copied } = await approved(async (running, reads) => {
    if (reads === 3) await running.replacePolicy(FORBIDS);
  });
  expect(copied).toMatchObject({ code: 'POLICY_DENIED', details: { rule: 'policy.reloaded' } });
  expect(service.getSession(sessionId)?.credentialSource).toBeUndefined();
  await service.shutdown();
});

it('ends a lease, and counts a sign-in that is already there', async () => {
  const { engine, service, sessionId, copied } = await approved(async () => {});
  expect(copied.code).toBe('reached');
  const { pageId } = await service.createPage(sessionId);
  await service.navigate(sessionId, pageId, { url: 'https://example.com/' });
  const [owner = ''] = engine.getSessionIds();
  engine.getFakePage(owner, pageId)?.setElements([{ role: 'button', name: 'Go' } as never]);
  const click = async () => {
    const { elements, revision } = await service.observe(sessionId, pageId, {});
    const ref = elements.find(({ name }) => name === 'Go')?.ref;
    const request = { action: 'click', target: { ref }, expectedRevision: revision };
    return (await refused(service.act(sessionId, pageId, request as never))).code;
  };
  expect(await click()).toBe('reached');
  expect(await service.replacePolicy(FORBIDS)).toMatchObject({ outdated: { 'cookie.handoff': 1 } });
  expect(service.getSession(sessionId)?.actionLease).toBeUndefined();
  expect(await click()).not.toBe('reached');
  await service.shutdown();
});

it('does not copy a sign-in into an evidence session that started too late', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reload-evidence-'));
  const engine = new FakeEngine();
  const create = engine.createSession.bind(engine);
  const seedEvidenceState = vi.fn(async () => {});
  let starts = 0;
  let change = false;
  vi.spyOn(engine, 'createSession').mockImplementation(async (options) => {
    const session = await create(options);
    starts += 1;
    if (change) await service.replacePolicy(FORBIDS);
    const captureEvidenceState = async () => ({ cookies: [], origins: [] });
    return Object.assign(session, { captureEvidenceState, seedEvidenceState }) as never;
  });
  const service: AgentBrowserService = new AgentBrowserService({
    engine,
    engagement: { directory, maxBytes: 2 ** 20 },
    tenantsConfigured: true,
    policy: edition(...COPIES),
  });
  const source = await service.createSession({ tenantId: 'one' });
  const pass = () =>
    refused(
      service.createEvidenceSession(
        source.sessionId,
        { scope: { allowedHosts: ['app.test'], ledger: true }, origins: ['https://app.test'] },
        { actor: 'human-operator', tenant: 'one' }
      )
    );
  expect((await pass()).code).toBe('reached');
  expect(seedEvidenceState).toHaveBeenCalledTimes(1);
  change = true;
  expect(await pass()).toMatchObject({ code: 'POLICY_DENIED' });
  expect([starts, seedEvidenceState.mock.calls.length]).toEqual([3, 1]);
  await service.shutdown();
  await rm(directory, { recursive: true });
});
