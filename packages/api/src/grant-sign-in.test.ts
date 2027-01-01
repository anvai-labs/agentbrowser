/** ADR-033 and ADR-036: an approval is for the account that the session had when it was given. */
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrantService } from '@agentbrowser/grants';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentBrowserService } from './service.js';

const signIn = (value: string) => [
  { name: 's', value, domain: 'example.com', path: '/', httpOnly: true, secure: true },
];
let directory = '';
let service: AgentBrowserService;
let grants: GrantService;
let sessionId = '';
let dispatched: () => unknown[];
let type: (meanwhile: number) => Promise<unknown>;
let upload: () => Promise<{ code: string }>;
let fill: () => Promise<unknown>;
let goTo: (url: string) => Promise<unknown>;
let pay: (button?: string) => Promise<{ code: string; details?: { requestId?: string } }>;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'grant-sign-in-')));
  const engine = new FakeEngine();
  let ids = 0;
  grants = new GrantService({ now: Date.now, newId: () => `id-${++ids}` });
  service = new AgentBrowserService({
    engine,
    grants,
    // Even a rule that allows payments does not, with the operator's own sign-in.
    approvalPolicy: {
      rules: [{ decision: 'allow', effect: 'transaction', name: 'Renew', action: 'click' }],
    },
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
  const attributes = {
    tag: 'input',
    type: 'text',
    'autofill-node': 'company',
    'autofill-block': '',
  };
  page?.setElements([
    { role: 'button', name: 'Pay now', risk: 'transaction' },
    { role: 'button', name: 'Renew' },
    { role: 'textbox', name: 'Company', attributes },
  ]);
  pay = async (button = 'Pay now') => {
    const { elements } = await service.observe(sessionId, pageId, {});
    const target = { ref: elements.find(({ name }) => name === button)?.ref ?? '' };
    return service.act(sessionId, pageId, { action: 'click', target }).then(
      () => ({ code: 'reached' }),
      (error) => error
    );
  };
  const sent = vi.spyOn(page ?? ({} as never), 'act');
  dispatched = () => sent.mock.calls.map(([action]) => action);
  const file = { action: 'upload', paths: ['/tmp/a.txt'] } as never;
  upload = () =>
    service.act(sessionId, pageId, file).then(
      () => ({ code: 'reached' }),
      (error) => error
    );
  type = async (meanwhile) => {
    const { elements } = await service.observe(sessionId, pageId, {});
    const target = { ref: elements.find(({ name }) => name === 'Company')?.ref ?? '' };
    const dialog = service.act(sessionId, pageId, { action: 'dismissDialog' } as never);
    const settled = dialog.catch(() => undefined);
    for (let i = 0; i < meanwhile; i++) await null;
    await service.act(sessionId, pageId, { action: 'typeText', value: 'x', target });
    return settled;
  };
  goTo = async (url) => page?.navigate({ url });
  const field = { match: { label: 'Company' }, value: 'Anvai Labs' };
  const form = { fields: [field, field], policy: { settleMs: 0 } } as never;
  fill = () => service.autofill(sessionId, pageId, form);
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
const approve = (id = '', reach: 'once' | 'session' = 'once') =>
  grants.decide('acme', id, { outcome: 'approve', reach }, 'op');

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

it('counts each filled field, and covers neither a payment nor another site', async () => {
  await changeAccount('another-account');
  const question = () => fill().catch((error) => error);
  const { code, details } = await question();
  expect(code).toBe('APPROVAL_REQUIRED');
  approve(details.requestId, 'session');
  expect(await fill()).toMatchObject({ receipts: [{}, {}] });
  expect(grants.listGrants('acme')).toMatchObject([{ usesLeft: 98 }]);
  for (const action of dispatched())
    expect(action).toMatchObject({ onOrigin: 'https://example.com' });
  for (const other of [() => pay('Renew'), pay, upload])
    expect((await other()).code).toBe('APPROVAL_REQUIRED');
  await goTo('https://other.example.com/');
  expect((await question()).code).toBe('APPROVAL_REQUIRED');
  await goTo('https://example.com/next');
  await changeAccount('third-account');
  expect((await question()).code).toBe('APPROVAL_REQUIRED');
});

it('keeps an action on its site while another one runs beside it', async () => {
  // A dialog that had to ask would never run beside the other action.
  await changeAccount('another-account');
  service.actionRiskPolicy.classify = ({ action }) => ({
    effect: action === 'dismissDialog' ? 'read' : 'unknown',
  });
  approve((await fill().catch((error) => error)).details.requestId, 'session');
  for (let meanwhile = 0; meanwhile < 12; meanwhile++) await type(meanwhile);
  const typed = dispatched().filter((action) => (action as { type: string }).type === 'typeText');
  expect(typed).toHaveLength(12);
  for (const action of typed) expect(action).toMatchObject({ onOrigin: 'https://example.com' });
});
