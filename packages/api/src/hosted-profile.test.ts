/** ADR-037, `hosted`: what the `local` profile asks about is refused unless a rule allows it. */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadPolicyFile, UnruledRefusedAuthorizer } from '@agentbrowser/policy-engine';
import { beforeEach, expect, it, vi } from 'vitest';
import { deploymentModeFromEnvironment } from './cdp-config.js';
import { serverPolicyOption } from './policy-option.js';
import { requireFittingSettings } from './setting-rules.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();
const PAGE =
  '<input type="password" aria-label="Password"><input type="file" aria-label="File" style="position:absolute;top:200px;left:0;width:200px;height:40px"><button>Go</button><button>Pay</button>';
const REFUSED = { code: 'POLICY_DENIED', details: { rule: 'profile.hosted' } };
const APPROVALS = { rules: [{ name: 'Pay', effect: 'transaction' as const }] };
let url: string;
beforeEach(async () => {
  url = (
    await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    })
  ).url;
  vi.stubEnv('AGENTBROWSER_PROFILE', 'hosted');
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', 'true');
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', '');
});

async function open(request: object = {}) {
  const { sessionId } = await local.agent.sessions.create(request);
  const { pageId } = await local.agent.sessions.createPage(sessionId);
  await local.agent.sessions.navigate(sessionId, pageId, { url });
  const act = async (name: string, more: object = { action: 'click' }) => {
    const { elements } = await local.agent.sessions.observe(sessionId, pageId, {
      include: ['fileInputs'],
    } as never);
    const ref = elements.find((element) => element.name === name)?.ref;
    return refused(
      local.agent.sessions.executeAction(sessionId, pageId, { target: { ref }, ...more } as never)
    );
  };
  return { sessionId, pageId, act };
}

it('refuses what the session asks for by default, with and without an operator', async () => {
  for (const grants of ['', join(local.dir, 'grants')]) {
    vi.stubEnv('AGENTBROWSER_GRANTS_FILE', grants);
    await local.start();
    for (const policy of [{ allowDownloads: true }, { allowServiceWorkers: true }])
      expect(await refused(local.agent.sessions.create({ policy }))).toMatchObject({
        code: 'POLICY_DENIED',
        details: { rule: 'profile.hosted' },
      });
    const { sessionId, act } = await open();
    expect(await refused(local.agent.sessions.cookies(sessionId))).toMatchObject(REFUSED);
    const file = join(local.dir, 'cv.txt');
    await writeFile(file, 'text');
    expect(await act('File', { action: 'upload', paths: [file] })).toMatchObject(REFUSED);
    expect(
      await local.agent.policyCheck({ action: 'act', context: { action: 'upload' } } as never)
    ).toMatchObject({ answers: [{ answer: { decision: { allowed: false } } }] });
  }
});

it('refuses changes only once the session may be signed in', async () => {
  await local.start();
  const { act } = await open();
  expect((await act('Go')).code).toBe('reached');
  await act('Password', { action: 'fill', value: 'pw' });
  expect(await act('Go')).toMatchObject(REFUSED);
});

it('lets no agent approve itself, and asks an operator who can answer', async () => {
  await local.start({ approvalPolicy: APPROVALS });
  expect(await (await open()).act('Pay')).toMatchObject(REFUSED);
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', join(local.dir, 'grants'));
  await local.start({ approvalPolicy: APPROVALS });
  expect((await (await open()).act('Pay')).code).toBe('APPROVAL_REQUIRED');
});

it('takes a detailed review only from an operator key, and refuses where there is none', async () => {
  const request = { controlMode: 'delegated', policy: { approval: { review: 'operator' } } };
  const file = join(local.dir, 'cv.txt');
  await writeFile(file, 'text');
  const sha256 = createHash('sha256').update('text').digest('hex');
  const attempts = async () => {
    const { sessionId, pageId, act } = await open(request);
    const at = (more: object) =>
      refused(
        local.agent.sessions.executeAction(sessionId, pageId, {
          at: { unit: 'css', x: 50, y: 220 },
          ...more,
        } as never)
      );
    return {
      sessionId,
      answers: [
        await act('Pay'),
        await at({ action: 'clickAt' }),
        await at({ action: 'uploadAt', paths: [file], sha256 }),
      ],
    };
  };
  await local.start({ approvalPolicy: APPROVALS });
  const { sessionId, answers } = await attempts();
  for (const { code, details } of answers) {
    expect(code).toBe('APPROVAL_REQUIRED');
    const token = (details as { tokenId?: string })?.tokenId ?? '';
    const decide = (who: typeof local.agent) =>
      refused(who.sessions.decideApproval(sessionId, token, 'approve'));
    expect((await decide(local.agent)).code).toBe('FORBIDDEN');
  }
  vi.stubEnv('AGENTBROWSER_OPERATOR_KEYS_FILE', '');
  await local.start({ approvalPolicy: APPROVALS });
  for (const answer of (await attempts()).answers) expect(answer).toMatchObject(REFUSED);
});

it('still reports a shadow that failed', async () => {
  const shadow = { version: 's', shadowHealthy: false, decide: () => ({ allowed: true }) };
  expect(new UnruledRefusedAuthorizer(shadow as never).shadowHealthy).toBe(false);
});

it('allows what a rule in the policy file allows, also after a reload', async () => {
  const path = join(local.dir, 'policy.json');
  const names = ['downloads', 'act', 'act.unattended'].map((n) => `AgentBrowser::Action::"${n}"`);
  await writeFile(
    path,
    JSON.stringify({
      version: 'agentbrowser-policy/v1',
      unknownRisk: 'allow',
      approvalRules: [],
      policies: [
        {
          key: 'operator.files',
          ruleId: 'operator.files',
          cedar: `@rule("operator.files") permit(principal, action in [${names}], resource);`,
        },
      ],
    })
  );
  vi.stubEnv('AGENTBROWSER_ALLOW_LOOPBACK', undefined);
  const loaded = await loadPolicyFile(path, { apiKeysConfigured: true });
  await local.start({ policy: serverPolicyOption({ kind: 'file', ...loaded }) });
  const session = await local.agent.sessions.create({ policy: { allowDownloads: true } });
  expect(session.sessionId).toBeTruthy();
});

it('is a hosted deployment, and needs API keys', () => {
  const hosted = { AGENTBROWSER_PROFILE: 'hosted' };
  expect(deploymentModeFromEnvironment(hosted)).toBe('hosted');
  expect(() => deploymentModeFromEnvironment({ ...hosted, AGENTBROWSER_HOSTED: 'false' })).toThrow(
    'contradicts'
  );
  const fitting = (apiKeys: boolean) => () =>
    requireFittingSettings(hosted, {
      bindHost: '0.0.0.0',
      apiKeys,
      operatorKeys: false,
      gateway: false,
      loginBrowser: false,
    });
  expect(fitting(false)).toThrow('requires AGENTBROWSER_API_KEYS');
  expect(fitting(true)).not.toThrow();
});
