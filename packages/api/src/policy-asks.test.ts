/** ADR-037: a policy file that wants the operator asked, in and outside the `local` profile. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadPolicyFile } from '@agentbrowser/policy-engine';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { serverPolicyOption } from './policy-option.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

const all = (action: string, when = '') =>
  `(principal, action == AgentBrowser::Action::"${action}", resource)${when ? ` when { ${when} }` : ''};`;

async function startWith(unlistedSites: string, rules: readonly string[], profile = '') {
  await writeFile(
    join(local.dir, 'policy.json'),
    JSON.stringify({
      version: 'agentbrowser-policy/v2',
      unlistedSites,
      approvalRules: [],
      policies: rules.map((cedar, i) => ({
        key: `operator.r${i}`,
        ruleId: `operator.r${i}`,
        cedar: `@rule("operator.r${i}") ${cedar}`,
      })),
    })
  );
  const loaded = await loadPolicyFile(join(local.dir, 'policy.json'), { apiKeysConfigured: true });
  vi.stubEnv('AGENTBROWSER_PROFILE', profile);
  const engine = new FakeEngine();
  await local.start({
    engine,
    policy: serverPolicyOption({ kind: 'file', ...loaded }),
  });
  return engine;
}
const approve = ({ details }: { details?: Record<string, string> }) =>
  local.operator.grants.decide(details?.requestId ?? '', { decision: 'approve' });
const page = async (allowDownloads = true) => {
  const { sessionId } = await local.agent.sessions.create({ policy: { allowDownloads } });
  const { pageId } = await local.agent.sessions.createPage(sessionId);
  return { sessionId, pageId };
};

it('opens an unlisted site once the operator said yes, for that site only', async () => {
  await startWith('ask', [
    `forbid${all('connect', 'context has host && context.host == "bad.test"')}`,
    `permit${all('downloads')}`,
  ]);
  const { sessionId, pageId } = await page();
  const go = (host: string) =>
    refused(local.agent.sessions.navigate(sessionId, pageId, { url: `https://${host}/` }));
  const first = await go('a.test');
  expect(first.code).toBe('APPROVAL_REQUIRED');
  const [open] = await local.operator.grants.requests();
  expect(open?.summary.facts).toBe('connect to a.test:443, from any page');
  await approve(first);
  expect((await go('a.test')).code).toBe('reached');
  expect((await go('b.test')).code).toBe('APPROVAL_REQUIRED');
  expect((await go('bad.test')).code).toBe('POLICY_DENIED');
  // Outside the local profile nobody is asked about what no rule speaks of.
  expect((await go('localhost')).code).toBe('POLICY_DENIED');
});

it('asks before a download that a rule holds back', async () => {
  const site = await serve((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('text');
  });
  await startWith('allow', [
    `permit${all('downloads')}`,
    `permit${all('connect.loopback')}`,
    `permit${all('connect.loopback.unattended')}`,
  ]);
  const { sessionId, pageId } = await page();
  const download = () =>
    refused(local.agent.sessions.download(sessionId, pageId, { url: `${site.url}/a.txt` }));
  const first = await download();
  expect(first.code).toBe('APPROVAL_REQUIRED');
  await approve(first);
  expect((await download()).code).toBe('reached');
});

it('asks for each new session that wants what a rule holds back', async () => {
  await startWith('allow', [`permit${all('cookie.seed')}`, `permit${all('session.headed')}`]);
  const cookies = [{ name: 'a', value: 'b', domain: 'a.test', path: '/' }];
  const create = () => refused(local.agent.sessions.create({ cookies } as never));
  const first = await create();
  expect(first.code).toBe('APPROVAL_REQUIRED');
  await approve(first);
  expect((await create()).code).toBe('reached');
  expect((await create()).code).toBe('APPROVAL_REQUIRED');
  const view = await local.agent.sessions.create({});
  expect(view.sessionId).toBeTruthy();
});

it('refuses, and says why, where nobody can be asked', async () => {
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', '');
  await startWith('ask', [`permit${all('downloads')}`]);
  const create = local.agent.sessions.create({ policy: { allowDownloads: true } });
  expect(await refused(create)).toMatchObject({
    code: 'POLICY_DENIED',
    message: expect.stringContaining('AGENTBROWSER_GRANTS_FILE'),
  });
  const { sessionId } = await local.agent.sessions.create({});
  const { pageId } = await local.agent.sessions.createPage(sessionId);
  const go = local.agent.sessions.navigate(sessionId, pageId, { url: 'https://a.test/' });
  expect((await refused(go)).code).toBe('POLICY_DENIED');
});

it('answers policy questions under the names of both versions', async () => {
  await startWith('deny', [`permit${all('connect.loopback')}`], 'local');
  for (const action of ['connect', 'request'])
    expect(await local.agent.policyCheck({ action, target: '127.0.0.1' } as never)).toMatchObject({
      answers: [{ answer: { decision: { allowed: false, approval: 'operator' } } }],
    });
});

it('exports no cookies of a session that ended before the operator was asked', async () => {
  const engine = await startWith('allow', [`permit${all('cookie.export')}`]);
  const create = vi.spyOn(engine, 'createSession');
  const { sessionId } = await page(false);
  const session = await create.mock.results[0]?.value;
  let release = () => {};
  const read = vi.spyOn(session, 'cookies').mockImplementation(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return [{ name: 'sid', value: 'private', domain: 'a.test', path: '/' }];
  });
  const exported = refused(local.agent.sessions.cookies(sessionId));
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  await local.agent.sessions.close(sessionId);
  release();
  expect((await exported).code).toBe('SESSION_NOT_FOUND');
});

it('asks about an unlisted site before a file is downloaded from it', async () => {
  await startWith('ask', [`permit${all('downloads')}`, `permit${all('downloads.unattended')}`]);
  const { sessionId, pageId } = await page();
  const download = () =>
    refused(local.agent.sessions.download(sessionId, pageId, { url: 'https://a.invalid/x.txt' }));
  const first = await download();
  expect(first.code).toBe('APPROVAL_REQUIRED');
  await approve(first);
  expect((await download()).code).not.toBe('APPROVAL_REQUIRED');
});

it('says that a name which always means this machine does', async () => {
  await startWith('ask', [
    `permit${all('connect', 'context has host && context.host == "app.localhost"')}`,
    `permit${all('connect.loopback')}`,
    `permit${all('connect.loopback.unattended')}`,
  ]);
  const { sessionId, pageId } = await page(false);
  const url = 'http://app.localhost:3999/';
  await refused(local.agent.sessions.navigate(sessionId, pageId, { url }));
  const [open] = await local.operator.grants.requests();
  expect(open?.summary.facts).toContain('app.localhost:3999, on this machine');
});
