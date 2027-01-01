/** ADR-033 and ADR-036: an approval is for the account that the session had when it was given. */
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrantService } from '@agentbrowser/grants';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AgentBrowserService } from './service.js';

const signIn = (value: string) => [
  { name: 's', value, domain: 'example.com', path: '/', httpOnly: true, secure: true },
];
let directory = '';
let service: AgentBrowserService;
let grants: GrantService;
let sessionId = '';
let pay: () => Promise<{ code: string; details?: { requestId?: string } }>;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'grant-sign-in-')));
  const engine = new FakeEngine();
  let ids = 0;
  grants = new GrantService({ now: Date.now, newId: () => `id-${++ids}` });
  service = new AgentBrowserService({
    engine,
    grants,
    engagement: { directory, maxBytes: 64 * 1024 * 1024 },
  });
  ({ sessionId } = await service.createSession({
    tenantId: 'acme',
    cookies: signIn('first-account'),
    scope: { allowedHosts: ['example.com'], ledger: true, requestBudget: 100 },
  }));
  const { pageId } = await service.createPage(sessionId);
  const page = engine.getFakePage(engine.getSessionIds()[0] ?? '', pageId);
  await page?.navigate({ url: 'https://example.com/start' });
  page?.setElements([{ role: 'button', name: 'Pay now', risk: 'transaction' }]);
  const { elements } = await service.observe(sessionId, pageId, {});
  const target = { ref: elements[0]?.ref ?? '' };
  pay = () =>
    service.act(sessionId, pageId, { action: 'click', target }).then(
      () => ({ code: 'reached' }),
      (error) => error
    );
});
afterEach(async () => {
  await service.shutdown();
  await rm(directory, { recursive: true, force: true });
});

const changeAccount = (value: string) =>
  service.reseedSession(
    sessionId,
    {
      expectedRevision: service.getScopeStatus(sessionId).revision ?? 0,
      cookies: signIn(value),
    } as never,
    { actor: 'human-operator', tenant: 'acme' }
  );
const approve = (id = '') => grants.decide('acme', id, { outcome: 'approve', reach: 'once' }, 'op');

it.each([0, 1])(
  'ends an approval when the account changes, after %i earlier changes',
  async (n) => {
    for (let i = 0; i < n; i++) await changeAccount(`account-${i}`);
    const { details } = await pay();
    approve(details?.requestId);
    expect((await changeAccount('another-account')).invalidated).toMatchObject({ approvals: 1 });
    expect((await pay()).code).toBe('APPROVAL_REQUIRED');
  }
);

it('does not accept an answer to a question from before the change', async () => {
  const { details } = await pay();
  await changeAccount('another-account');
  expect(() => approve(details?.requestId)).toThrow('No such request');
  expect((await pay()).code).toBe('APPROVAL_REQUIRED');
  expect(grants.listRequests('acme')[0]?.summary.facts).toContain('signed in as you');
});
