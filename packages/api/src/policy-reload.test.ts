/** ADR-026: the policy changes while the service runs, and open sessions only lose by it. */
import { writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { join } from 'node:path';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { loadPolicyFile } from '@agentbrowser/policy-engine';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { AgentBrowserClient } from '../../sdk-typescript/src/client.js';
import { serverPolicyOption } from './policy-option.js';
import type { ServerOptions } from './server.js';
import { refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

const write = (rules: readonly string[], more: object = {}) =>
  writeFile(
    join(local.dir, 'policy.json'),
    JSON.stringify({
      version: 'agentbrowser-policy/v1',
      unknownRisk: 'allow',
      approvalRules: [],
      policies: rules.map((cedar, i) => ({
        key: `operator.r${i}#1`,
        ruleId: `operator.r${i}`,
        cedar: `@rule("operator.r${i}") ${cedar}`,
      })),
      ...more,
    }),
    { mode: 0o600 }
  );
const load = async () =>
  serverPolicyOption({
    kind: 'file',
    ...(await loadPolicyFile(join(local.dir, 'policy.json'), { apiKeysConfigured: true })),
  });
const startWith = async (rules: readonly string[], options: ServerOptions = {}) => {
  await write(rules);
  await local.start({
    engine: new FakeEngine(),
    policy: { ...(await load()), reload: load },
    ...options,
  });
};
const all = (action: string, when = '') =>
  `(principal, action == AgentBrowser::Action::"${action}", resource)${when ? ` when { ${when} }` : ''};`;
const noHost = (host: string) =>
  `forbid${all('request', `context has host && context.host == "${host}"`)}`;
const open = async () => {
  const { sessionId } = await local.agent.sessions.create({});
  const { pageId } = await local.agent.sessions.createPage(sessionId);
  return async (host: string) =>
    (await refused(local.agent.sessions.navigate(sessionId, pageId, { url: `http://${host}/` })))
      .code;
};

it('reaches open sessions at once, and never gives them anything back', async () => {
  await startWith([]);
  const old = await open();
  expect([await old('a.test'), await old('b.test')]).toEqual(['reached', 'reached']);

  await write([noHost('a.test')]);
  expect(await local.operator.reloadPolicy()).toMatchObject({
    changed: true,
    sessions: 1,
    outdated: {},
  });
  expect([await old('a.test'), await old('b.test')]).toEqual(['POLICY_DENIED', 'reached']);

  // What one policy took away stays away, although the next one says nothing about it.
  await write([noHost('b.test')]);
  await local.operator.reloadPolicy();
  expect([await old('a.test'), await old('b.test')]).toEqual(['POLICY_DENIED', 'POLICY_DENIED']);
  const fresh = await open();
  expect([await fresh('a.test'), await fresh('b.test')]).toEqual(['reached', 'POLICY_DENIED']);

  const [first, second] = await local.agent.sessions.list();
  const chains = [first, second].map((view) => view?.policyChain?.length).sort();
  expect(chains).toEqual([1, 3]);
});

it('keeps the policy when the file is not usable', async () => {
  await startWith([noHost('a.test')]);
  const before = await local.agent.policy();
  for (const broken of ['{', '{"version":"agentbrowser-policy/v1"}']) {
    await writeFile(join(local.dir, 'policy.json'), broken);
    expect(await refused(local.operator.reloadPolicy())).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { rule: 'policy.reload.refused' },
    });
  }
  expect(await local.agent.policy()).toEqual(before);
  expect(await (await open())('a.test')).toBe('POLICY_DENIED');
});

it('does nothing when the file says the same, and notices a changed limit', async () => {
  await startWith([]);
  const { sessionId } = await local.agent.sessions.create({});
  const { pageId } = await local.agent.sessions.createPage(sessionId);
  const extract = () =>
    refused(
      local.agent.sessions.extract(sessionId, pageId, { format: 'text', maxBytes: 2000 } as never)
    );
  expect((await extract()).code).toBe('reached');
  expect(await local.operator.reloadPolicy()).toMatchObject({ changed: false });
  const before = await local.agent.policy();

  await write([], { limits: { extractMaxBytes: 1000 } });
  const change = await local.operator.reloadPolicy();
  expect(change).toMatchObject({
    changed: true,
    policyVersion: before.policyVersion,
    previousDocumentIdentity: before.documentIdentity,
  });
  expect(await local.agent.policy()).toMatchObject({
    documentIdentity: change.documentIdentity,
    limits: { extractMaxBytes: 1000 },
  });
  expect(await extract()).toMatchObject({
    code: 'INVALID_REQUEST',
    details: { serverMaxBytes: 1000 },
  });
});

it('tells how many sessions still have what the policy no longer allows', async () => {
  await startWith([`permit${all('serviceWorkers')}`]);
  const create = () =>
    local.agent.sessions.create({ policy: { allowServiceWorkers: true } }).catch(async (error) => {
      const { requestId } = error.details;
      await local.operator.grants.decide(requestId, { decision: 'approve' });
      return local.agent.sessions.create({ policy: { allowServiceWorkers: true } });
    });
  await create();
  await local.agent.sessions.create({});
  await write([]);
  expect(await local.operator.reloadPolicy()).toMatchObject({
    sessions: 2,
    outdated: { serviceWorkers: 1 },
  });
});

it('refuses downloads from then on, and does not stop asking about them instead', async () => {
  const site = await serve((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('text');
  });
  // The rule that `policy export` writes: the local profile still asks.
  const exported = {
    key: 'env.capability.default#1',
    ruleId: 'env.capability.default',
    cedar: `@rule("env.capability.default") permit${all('downloads')}`,
  };
  const loopback = {
    key: 'operator.loopback#1',
    ruleId: 'operator.loopback',
    cedar: `@rule("operator.loopback") permit${all('request.loopback')}`,
  };
  const baseline = 'agentbrowser:baseline/v1';
  await write([], { baseline, policies: [exported, loopback] });
  await local.start({
    engine: new FakeEngine(),
    policy: { ...(await load()), reload: load },
  });
  const { sessions } = local.agent;
  const { sessionId } = await sessions.create({ policy: { allowDownloads: true } });
  const { pageId } = await sessions.createPage(sessionId);
  const download = async () =>
    (await refused(sessions.download(sessionId, pageId, { url: `${site.url}/a.txt` }))).code;
  expect(await download()).toBe('APPROVAL_REQUIRED');
  await write([], { baseline, policies: [loopback] });
  expect(await local.operator.reloadPolicy()).toMatchObject({ outdated: {} });
  expect(await download()).toBe('POLICY_DENIED');
});

it('does not finish a session that the new policy would not have allowed', async () => {
  const engine = new FakeEngine();
  let started = () => {};
  const starting = new Promise<void>((resolve) => {
    started = resolve;
  });
  let goOn = () => {};
  const create = engine.createSession.bind(engine);
  engine.createSession = async (options) => {
    started();
    await new Promise<void>((resolve) => {
      goOn = resolve;
    });
    return create(options);
  };
  await startWith([`permit${all('downloads')}`], { engine });
  const session = refused(local.agent.sessions.create({ policy: { allowDownloads: true } }));
  await starting;
  await write([]);
  await local.operator.reloadPolicy();
  goOn();
  expect(await session).toMatchObject({
    code: 'POLICY_DENIED',
    details: { rule: 'policy.reloaded', action: 'downloads' },
  });
  await write([noHost('a.test')]);
  expect(await local.operator.reloadPolicy()).toMatchObject({ sessions: 0 });
});

it('is not for agents, and says so where there is no file', async () => {
  await startWith([]);
  expect(await refused(local.agent.reloadPolicy())).toMatchObject({ code: 'FORBIDDEN' });
  await local.start({ engine: new FakeEngine() });
  expect(await refused(local.operator.reloadPolicy())).toMatchObject({ code: 'INVALID_REQUEST' });
});

it('asks for the admin key outside of the local profile, which does nothing else', async () => {
  const key = 'policy-admin-key-aaaa';
  await writeFile(join(local.dir, 'admin'), `${key}\n`, { mode: 0o600 });
  vi.stubEnv('AGENTBROWSER_PROFILE', '');
  await startWith([]);
  expect(await refused(local.operator.reloadPolicy())).toMatchObject({ code: 'FORBIDDEN' });

  vi.stubEnv('AGENTBROWSER_POLICY_ADMIN_KEY_FILE', join(local.dir, 'admin'));
  await expect(startWith([])).rejects.toThrow(/requires AGENTBROWSER_POLICY_FILE/);
  vi.stubEnv('AGENTBROWSER_POLICY_FILE', join(local.dir, 'policy.json'));
  await startWith([]);
  const admin = new AgentBrowserClient({ baseUrl: local.agent.baseUrl, apiKey: key });
  expect(await admin.reloadPolicy()).toMatchObject({ changed: false });
  expect(await refused(admin.policy())).toMatchObject({ code: 'FORBIDDEN' });
  expect(await refused(admin.sessions.create({}))).toMatchObject({ code: 'FORBIDDEN' });
  for (const other of [local.operator, local.agent])
    expect(await refused(other.reloadPolicy())).toMatchObject({ code: 'FORBIDDEN' });

  await writeFile(join(local.dir, 'admin'), 'api-key-aaaaaaaaaaaa');
  await expect(startWith([])).rejects.toThrow(/also an API or operator key/);
});

it('cuts open connections through the gateway', async () => {
  let closed = 0;
  const site = await serve((request, response) => {
    if (request.url !== '/stream') return void response.end('<title>site</title>');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: 1\n\n');
    response.on('close', () => {
      closed += 1;
    });
  });
  // The stream ends by itself only when the reader goes away.
  await new Promise<void>((resolve) =>
    get(`${site.url}/stream`, (answer) => answer.once('data', () => resolve(void answer.destroy())))
  );
  await vi.waitFor(() => expect(closed).toBe(1));

  vi.stubEnv('AGENTBROWSER_EGRESS_GATEWAY', 'on');
  const rule = `permit${all('request.loopback')}`;
  await startWith([rule], { engine: new PlaywrightChromiumEngine({ egressProxy: true }) });
  const { sessions } = local.agent;
  const view = await sessions.create({});
  expect(view).toMatchObject({ egressEnforcement: 'gateway' });
  const { pageId } = await sessions.createPage(view.sessionId);
  await sessions.navigate(view.sessionId, pageId, { url: site.url });
  const other = await sessions.createPage(view.sessionId);
  void sessions
    .navigate(view.sessionId, other.pageId, { url: `${site.url}/stream` })
    .catch(() => {});
  await vi.waitFor(
    async () =>
      expect(
        await new Promise((resolve) =>
          site.server.getConnections((_error, count) => resolve(count))
        )
      ).toBeGreaterThan(0),
    5000
  );

  await write([rule, `forbid${all('request')}`], { limits: { maxResponseBytes: 1000 } });
  expect(await local.operator.reloadPolicy()).toMatchObject({ outdated: { maxResponseBytes: 1 } });
  await vi.waitFor(() => expect(closed).toBe(2), 5000);
  const again = sessions.navigate(view.sessionId, pageId, { url: site.url });
  expect(await refused(again)).toMatchObject({ code: 'POLICY_DENIED' });
}, 60_000);
