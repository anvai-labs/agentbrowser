import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGate, SecretManager } from '@agentbrowser/core';
import { GrantService } from '@agentbrowser/grants';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from './server.js';
import { AgentBrowserService, type ServiceDependencies } from './service.js';

/**
 * TD-BROWSER-16 phase 6 (ADR-025 §3): the cookie handoff. The login browser
 * is a fake seam (isEnabled/isOpen/read with mutable cookie state); the
 * session side runs on FakeEngine, whose addCookies/addInitScript record the
 * real writes the handoff makes.
 */

type LoginCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
};

function fakeLoginBrowser() {
  const state = {
    open: true,
    cookies: [] as LoginCookie[],
    skipped: { partitioned: 0, expired: 0 },
  };
  const browser: NonNullable<ServiceDependencies['loginBrowser']> = {
    isEnabled: true,
    get isOpen() {
      return state.open;
    },
    read: async () => ({
      cookies: structuredClone(state.cookies),
      skipped: { ...state.skipped },
    }),
  };
  return { browser, state };
}

const cookie = (overrides: Partial<LoginCookie> = {}): LoginCookie => ({
  name: 'session',
  value: 'operator-secret-value',
  domain: 'example.com',
  path: '/',
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  ...overrides,
});

const services: AgentBrowserService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.shutdown()));
});

interface Fixture {
  service: AgentBrowserService;
  gate: ApprovalGate;
  secrets: SecretManager;
  engine: FakeEngine;
  sessionId: string;
  login: ReturnType<typeof fakeLoginBrowser>;
}

async function handoffFixture(
  options: {
    create?: Parameters<AgentBrowserService['createSession']>[0];
    authorizer?: ServiceDependencies['authorizer'];
    login?: ReturnType<typeof fakeLoginBrowser>;
    grants?: GrantService;
  } = {}
): Promise<Fixture> {
  const engine = new FakeEngine();
  const gate = new ApprovalGate();
  const secrets = new SecretManager();
  const login = options.login ?? fakeLoginBrowser();
  const service = new AgentBrowserService({
    engine,
    approvalGate: gate,
    secretManager: secrets,
    loginBrowser: login.browser,
    ...(options.authorizer ? { authorizer: options.authorizer } : {}),
    ...(options.grants ? { grants: options.grants } : {}),
  });
  services.push(service);
  const { sessionId } = await service.createSession({
    tenantId: 'owner',
    ...(options.create ?? {}),
  });
  return { service, gate, secrets, engine, sessionId, login };
}

const refused = async (promise: Promise<unknown>): Promise<{ code: string; details: unknown }> => {
  try {
    await promise;
  } catch (error) {
    const typed = error as { code?: string; details?: unknown };
    if (typed.code === undefined) throw error;
    return { code: typed.code, details: typed.details ?? {} };
  }
  throw new Error('Expected a typed refusal');
};

const ruleOf = (refusal: { details: unknown }): string =>
  (refusal.details as { rule?: string }).rule ?? '';

describe('the handoff floors (ADR-025 s3 step 1)', () => {
  it('refuses when the login browser is closed or disabled', async () => {
    const f = await handoffFixture();
    f.login.state.open = false;
    const closed = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    expect(closed.code).toBe('FORBIDDEN');
    expect(ruleOf(closed)).toBe('floor.handoff.login-browser');
  });

  it('refuses a delegated session, service workers, and committed navigation', async () => {
    const delegated = await handoffFixture({ create: { controlMode: 'delegated' } });
    const refusal = await refused(
      delegated.service.handoffCookies(delegated.sessionId, { domains: ['example.com'] })
    );
    expect(ruleOf(refusal)).toBe('floor.handoff.session');

    const sw = await handoffFixture({ create: { allowServiceWorkers: true } });
    const swRefusal = await refused(
      sw.service.handoffCookies(sw.sessionId, { domains: ['example.com'] })
    );
    expect(ruleOf(swRefusal)).toBe('floor.handoff.service-workers');

    const nav = await handoffFixture();
    const page = await nav.service.createPage(nav.sessionId);
    const raw = nav.engine.getFakePage(nav.engine.getSessionIds()[0] ?? '', page.pageId);
    if (!raw) throw new Error('Expected an engine page');
    await raw.navigate({ url: 'https://example.com/start' });
    const navRefusal = await refused(
      nav.service.handoffCookies(nav.sessionId, { domains: ['example.com'] })
    );
    expect(ruleOf(navRefusal)).toBe('floor.handoff.navigation');
  });

  it('refuses a session that already holds cookies for a requested domain', async () => {
    const f = await handoffFixture({
      create: {
        cookies: [
          {
            name: 'agent-seed',
            value: 'x',
            domain: 'example.com',
            path: '/',
            httpOnly: false,
            secure: false,
            sameSite: 'Lax',
          },
        ],
      },
    });
    const refusal = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    expect(ruleOf(refusal)).toBe('floor.handoff.existing-cookies');
  });

  it('refuses ".com", and allowlist entries outside the requested domains', async () => {
    const suffix = await handoffFixture();
    const suffixRefusal = await refused(
      suffix.service.handoffCookies(suffix.sessionId, { domains: ['.com'] })
    );
    expect(ruleOf(suffixRefusal)).toBe('floor.handoff.domains');

    const split = await handoffFixture({
      create: { allowedHosts: ['github.com', 'evil.org'] },
    });
    const splitRefusal = await refused(
      split.service.handoffCookies(split.sessionId, { domains: ['github.com'] })
    );
    expect(ruleOf(splitRefusal)).toBe('floor.handoff.allowlist');

    // A scope whose path rule binds a host outside allowedHosts can no longer be created
    // (scope.unbound), so the handoff floor's check for it is defense in depth.
    await expect(
      handoffFixture({
        create: {
          scope: {
            allowedHosts: ['example.com'],
            pathRules: [{ hostSuffix: 'evil.org', prefix: '/' }],
          },
        },
      })
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', details: { rule: 'scope.unbound' } });

    // Defense in depth: a path rule whose suffix is broader than the allowed host
    // (it binds, so creation succeeds) still trips the handoff allowlist floor.
    const wide = await handoffFixture({
      create: {
        scope: {
          allowedHosts: ['a.example.com'],
          pathRules: [{ hostSuffix: '.example.com', prefix: '/' }],
        },
      },
    });
    wide.login.state.cookies = [cookie({ domain: 'a.example.com' })];
    const wideRefusal = await refused(
      wide.service.handoffCookies(wide.sessionId, { domains: ['a.example.com'] })
    );
    expect(ruleOf(wideRefusal)).toBe('floor.handoff.allowlist');
  });

  it('a policy deny for one domain fails the whole handoff', async () => {
    const denyHandoff = {
      version: 'test-deny-handoff',
      decide: (request: { action: string; context: { domain?: string } }) =>
        request.action === 'cookie.handoff' && request.context.domain === 'evil.org'
          ? { allowed: false, reason: 'test deny', rulesMatched: ['rule.deny-evil'] }
          : { allowed: true, reason: 'test allow', rulesMatched: [] },
    };
    const f = await handoffFixture({ authorizer: denyHandoff });
    f.login.state.cookies = [cookie({ domain: 'example.com' }), cookie({ domain: 'evil.org' })];
    const refusal = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com', 'evil.org'] })
    );
    expect(refusal.code).toBe('POLICY_DENIED');
    expect(refusal.details).toMatchObject({ domain: 'evil.org' });
  });
});

describe('the handoff approval and completion (ADR-025 s3 steps 3-8)', () => {
  let keysDir: string | undefined;
  afterEach(async () => {
    if (keysDir !== undefined) await rm(keysDir, { recursive: true, force: true });
    keysDir = undefined;
    delete process.env.AGENTBROWSER_OPERATOR_KEYS_FILE;
    delete process.env.AGENTBROWSER_API_KEYS;
  });

  it('needs the operator decision; the retry with the decided token completes the handoff', async () => {
    const f = await handoffFixture();
    const capturedOwner = f.secrets.captureRegisteredScopedRedactor(f.sessionId);
    expect(capturedOwner).toBeTypeOf('function');
    f.login.state.cookies = [
      cookie({ name: 'session', value: 'operator-secret-value' }),
      cookie({ name: 'other', value: 'another-operator-value', domain: 'example.com' }),
    ];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    expect(first.code).toBe('APPROVAL_REQUIRED');
    expect(first.details).toMatchObject({
      kind: 'cookie.handoff',
      sessionId: f.sessionId,
      domains: ['example.com'],
      counts: { cookies: 2, partitioned: 0, expired: 0 },
    });
    const tokenId = (first.details as { tokenId: string }).tokenId;

    // The operator approves through the non-act decide path (human-operator
    // only at the route; the service method is the same seam).
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');

    const result = await f.service.handoffCookies(f.sessionId, {
      domains: ['example.com'],
      approvalToken: tokenId,
    });
    expect(result).toMatchObject({
      sessionId: f.sessionId,
      credentialSource: 'operator',
      domains: ['example.com'],
    });
    expect(f.service.getSession(f.sessionId)?.credentialSource).toBe('operator');
    // The write landed, and both operator values are registered secrets.
    const fakeSession = f.engine.getSession(f.engine.getSessionIds()[0] ?? '');
    if (!fakeSession) throw new Error('Expected an engine session');
    const sessionCookies = await fakeSession.cookies();
    expect(sessionCookies.map((c) => c.name).sort()).toEqual(['other', 'session']);
    const operatorValues = ['operator-secret-value', 'another-operator-value'];
    for (const value of operatorValues) {
      expect(f.secrets.redactScoped(value, f.sessionId)).toBe('***');
      expect(capturedOwner?.(value)).toBe('***');
      expect(f.secrets.redactScoped(value, 'unrelated-owner')).toBe(value);
      expect(f.secrets.redact(value)).toBe(value);
    }
    // The RTC-removal init script is installed on the live session.
    expect(fakeSession.initScripts.join('\n')).toContain('RTCPeerConnection');
    // The single-use token cannot drive a second handoff (the session now
    // holds cookies, so the floor refuses first — use a fresh session to
    // prove token reuse alone fails).
    const second = await handoffFixture({ login: f.login });
    const reuse = await refused(
      second.service.handoffCookies(second.sessionId, {
        domains: ['example.com'],
        approvalToken: tokenId,
      })
    );
    expect(reuse.code).toBe('APPROVAL_REQUIRED');
    await f.service.closeSession(f.sessionId);
    for (const value of operatorValues) {
      // Teardown removes live owner lookup without exposing late callbacks.
      expect(f.secrets.redactScoped(value, f.sessionId)).toBe(value);
      expect(capturedOwner?.(value)).toBe('***');
    }
  });

  it('the binding survives count changes and fails when a domain goes some-to-none', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie({ name: 'session', value: 'v1' })];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    const tokenId = (first.details as { tokenId: string }).tokenId;
    // MORE cookies after the mint: the binding is kind+session+domains+policy
    // version, never the counts — the retry still succeeds.
    f.login.state.cookies.push(cookie({ name: 'extra', value: 'v2' }));
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    const result = await f.service.handoffCookies(f.sessionId, {
      domains: ['example.com'],
      approvalToken: tokenId,
    });
    expect(result.counts).toMatchObject({ cookies: 2 });

    // some -> none between mint and retry: refused, never an empty write.
    const g = await handoffFixture();
    g.login.state.cookies = [cookie({ name: 'session', value: 'v1' })];
    const mint = await refused(g.service.handoffCookies(g.sessionId, { domains: ['example.com'] }));
    const tok = (mint.details as { tokenId: string }).tokenId;
    g.login.state.cookies = [];
    await g.service.decideNonActApproval(g.sessionId, tok, 'approve');
    const gone = await refused(
      g.service.handoffCookies(g.sessionId, { domains: ['example.com'], approvalToken: tok })
    );
    expect(gone.code).toBe('FORBIDDEN');
    expect(ruleOf(gone)).toBe('floor.handoff.freshness');
    expect(g.service.getSession(g.sessionId)?.credentialSource).toBeUndefined();
  });

  it('a decided lease is applied with the marking', async () => {
    const f = await handoffFixture({ create: { allowedHosts: ['example.com'] } });
    f.login.state.cookies = [cookie({ name: 'session', value: 'v1' })];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve', {
      hosts: ['example.com'],
      expiresInMs: 60_000,
      maxActions: 10,
    });
    const result = await f.service.handoffCookies(f.sessionId, {
      domains: ['example.com'],
      approvalToken: tokenId,
    });
    expect(result.lease).toMatchObject({ hosts: ['example.com'], maxActions: 10 });
    expect(f.service.getSession(f.sessionId)?.actionLease).toMatchObject({
      remainingActions: 10,
    });
  });

  it('the marked session refuses cookie, HTML and download export', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie()];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    await f.service.handoffCookies(f.sessionId, {
      domains: ['example.com'],
      approvalToken: tokenId,
    });
    // A racing or later cookie export is refused — the mark preceded the write.
    const cookies = await refused(f.service.getSessionCookies(f.sessionId));
    expect(cookies.code).toBe('HANDOFF_COOKIES_NOT_EXPORTABLE');
    const page = await f.service.createPage(f.sessionId);
    const html = await refused(f.service.exportHtml(f.sessionId, page.pageId));
    expect(html.code).toBe('HANDOFF_COOKIES_NOT_EXPORTABLE');
    const download = await refused(
      f.service.collectDownload(f.sessionId, page.pageId, 'report.csv')
    );
    expect(download.code).toBe('HANDOFF_COOKIES_NOT_EXPORTABLE');
  });

  it('the route and the human-operator decide over HTTP; an API key cannot decide', async () => {
    keysDir = await mkdtemp(join(tmpdir(), 'handoff-keys-'));
    const file = join(keysDir, 'operator.keys');
    const operatorKey = 'operator-key-handoff-01';
    await writeFile(file, `${operatorKey}:owner\n`, 'utf8');
    process.env.AGENTBROWSER_OPERATOR_KEYS_FILE = file;
    process.env.AGENTBROWSER_API_KEYS = 'api-key-aaaaaaaaaaaa:owner';
    const login = fakeLoginBrowser();
    login.state.cookies = [cookie()];
    const engine = new FakeEngine();
    const server = await buildServer({ engine, loginBrowserPort: login.browser });
    try {
      const created = await server.inject({
        method: 'POST',
        url: '/v1/sessions',
        headers: { authorization: 'Bearer api-key-aaaaaaaaaaaa' },
        payload: { tenantId: 'owner', policy: { allowedHosts: ['example.com'] } },
      });
      expect(created.statusCode).toBe(201);
      const sessionId = created.json().sessionId as string;
      const url = `/v1/sessions/${sessionId}/cookies/handoff`;
      const pre = await server.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer api-key-aaaaaaaaaaaa' },
        payload: { domains: ['example.com'] },
      });
      expect(pre.statusCode).toBe(403);
      expect(pre.json().error.code).toBe('APPROVAL_REQUIRED');
      const tokenId = pre.json().error.details.tokenId as string;

      // An API-key operator cannot decide the handoff approval.
      const agentDecide = await server.inject({
        method: 'POST',
        url: `/v1/sessions/${sessionId}/approvals/${tokenId}`,
        headers: { authorization: 'Bearer api-key-aaaaaaaaaaaa' },
        payload: { decision: 'approve' },
      });
      expect(agentDecide.statusCode).toBe(403);

      // The human operator decides (with a lease), the agent retry completes.
      const decide = await server.inject({
        method: 'POST',
        url: `/v1/sessions/${sessionId}/approvals/${tokenId}`,
        headers: { authorization: `Bearer ${operatorKey}` },
        payload: {
          decision: 'approve',
          lease: { hosts: ['example.com'], expiresInMs: 1000, maxActions: 5 },
        },
      });
      expect(decide.statusCode).toBe(200);
      const done = await server.inject({
        method: 'POST',
        url,
        headers: { authorization: 'Bearer api-key-aaaaaaaaaaaa' },
        payload: { domains: ['example.com'], approvalToken: tokenId },
      });
      expect(done.statusCode).toBe(200);
      expect(done.json()).toMatchObject({ credentialSource: 'operator' });
      const view = await server.inject({
        method: 'GET',
        url: `/v1/sessions/${sessionId}`,
        headers: { authorization: 'Bearer api-key-aaaaaaaaaaaa' },
      });
      expect(view.json().credentialSource).toBe('operator');
      expect(view.json().actionLease).toMatchObject({ remainingActions: 5 });
      // And the cookies are no longer exportable.
      const exportAttempt = await server.inject({
        method: 'GET',
        url: `/v1/sessions/${sessionId}/cookies`,
        headers: { authorization: 'Bearer api-key-aaaaaaaaaaaa' },
      });
      expect(exportAttempt.statusCode).toBe(403);
      expect(exportAttempt.json().error.code).toBe('HANDOFF_COOKIES_NOT_EXPORTABLE');
    } finally {
      await server.close();
    }
  });

  it('the pre-approval read is quota-limited by the approval gate capacity', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie()];
    // Each pre-approval call mints a token; the gate's global capacity bounds
    // the loop (default 1000). A tight gate proves the limit engages.
    const tight = new AgentBrowserService({
      engine: new FakeEngine(),
      approvalGate: new ApprovalGate({ maxTokens: 2 }),
      loginBrowser: f.login.browser,
    });
    services.push(tight);
    const { sessionId } = await tight.createSession({ tenantId: 'owner' });
    const first = await refused(tight.handoffCookies(sessionId, { domains: ['example.com'] }));
    expect(first.code).toBe('APPROVAL_REQUIRED');
    const second = await refused(tight.handoffCookies(sessionId, { domains: ['example.com'] }));
    expect(second.code).toBe('APPROVAL_REQUIRED');
    const third = await refused(tight.handoffCookies(sessionId, { domains: ['example.com'] }));
    expect(third.code).toBe('QUOTA_EXCEEDED');
  });
});

describe('handoff input validation', () => {
  it('rejects bodies that are not the strict handoff shape', async () => {
    const engine = new FakeEngine();
    const login = fakeLoginBrowser();
    const server = await buildServer({ engine, loginBrowserPort: login.browser });
    try {
      const created = await server.inject({
        method: 'POST',
        url: '/v1/sessions',
        payload: { tenantId: 'owner' },
      });
      expect(created.statusCode).toBe(201);
      const bad = await server.inject({
        method: 'POST',
        url: `/v1/sessions/${created.json().sessionId}/cookies/handoff`,
        payload: { domains: [] },
      });
      expect(bad.statusCode).toBe(400);
      const worse = await server.inject({
        method: 'POST',
        url: `/v1/sessions/${created.json().sessionId}/cookies/handoff`,
        payload: { domains: ['example.com'], credentialSource: 'operator' },
      });
      expect(worse.statusCode).toBe(400);
    } finally {
      await server.close();
    }
  });
});

describe('review round 1: domain matching, canonicalization, races, binding', () => {
  it('requesting an apex takes the subtree: .github.com AND host-only gist.github.com both transfer, with per-domain evidence', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [
      cookie({ name: 'site', value: 'site-login', domain: '.github.com' }),
      cookie({ name: 'gist', value: 'gist-login', domain: 'gist.github.com' }),
    ];
    const first = await refused(f.service.handoffCookies(f.sessionId, { domains: ['github.com'] }));
    expect(first.code).toBe('APPROVAL_REQUIRED');
    // The operator's evidence names BOTH per-domain counts — nothing
    // transfers invisibly.
    expect(first.details).toMatchObject({
      counts: { cookies: 2, 'github.com': 2 },
    });
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    const result = await f.service.handoffCookies(f.sessionId, {
      domains: ['github.com'],
      approvalToken: tokenId,
    });
    expect(result.counts).toMatchObject({ cookies: 2 });
    const fakeSession = f.engine.getSession(f.engine.getSessionIds()[0] ?? '');
    const written = await fakeSession?.cookies();
    expect(written?.map((c) => c.name).sort()).toEqual(['gist', 'site']);
  });

  it('requesting a deep host NEVER pulls the parent site-wide cookie (ADR s3 matching)', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [
      cookie({ name: 'site', value: 'site-login', domain: '.github.com' }),
      cookie({ name: 'gist', value: 'gist-login', domain: 'gist.github.com' }),
    ];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['gist.github.com'] })
    );
    expect(first.code).toBe('APPROVAL_REQUIRED');
    // Only the gist cookie is in scope; the parent is not in the evidence.
    expect(first.details).toMatchObject({ counts: { cookies: 1, 'gist.github.com': 1 } });
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    await f.service.handoffCookies(f.sessionId, {
      domains: ['gist.github.com'],
      approvalToken: tokenId,
    });
    const fakeSession = f.engine.getSession(f.engine.getSessionIds()[0] ?? '');
    const written = await fakeSession?.cookies();
    expect(written?.map((c) => c.name)).toEqual(['gist']);
  });

  it('the existing-cookies floor covers subtree cookies: a seeded gist cookie refuses an apex handoff', async () => {
    const f = await handoffFixture({
      create: {
        cookies: [
          {
            name: 'seed',
            value: 'x',
            domain: 'gist.github.com',
            path: '/',
            httpOnly: false,
            secure: false,
            sameSite: 'Lax',
          },
        ],
      },
    });
    const refusal = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['github.com'] })
    );
    expect(ruleOf(refusal)).toBe('floor.handoff.existing-cookies');
  });

  it('operator input is canonicalized: case and a trailing dot do not fork identities (review F3)', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie({ name: 'session', value: 'v1' })];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['Example.Com.'] })
    );
    expect(first.code).toBe('APPROVAL_REQUIRED');
    expect(first.details).toMatchObject({
      domains: ['example.com'],
      counts: { cookies: 1, 'example.com': 1 },
    });
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    // Every cookie disappears: the retry must refuse freshness — case must
    // not defeat the some-to-none guard.
    f.login.state.cookies = [];
    const gone = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'], approvalToken: tokenId })
    );
    expect(gone.code).toBe('FORBIDDEN');
    expect(ruleOf(gone)).toBe('floor.handoff.freshness');
    expect(f.service.getSession(f.sessionId)?.credentialSource).toBeUndefined();
  });

  it('a racing cookie export DURING the write is refused — the mark precedes the write (review F5a)', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie({ name: 'session', value: 'operator-secret-value' })];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    const fakeSession = f.engine.getSession(f.engine.getSessionIds()[0] ?? '');
    if (!fakeSession) throw new Error('Expected an engine session');
    const original = fakeSession.addCookies.bind(fakeSession);
    let raced = false;
    fakeSession.addCookies = async (cookies) => {
      // Mid-write: the mark must already be in force.
      const mid = await refused(f.service.getSessionCookies(f.sessionId));
      expect(mid.code).toBe('HANDOFF_COOKIES_NOT_EXPORTABLE');
      raced = true;
      return original(cookies);
    };
    const result = await f.service.handoffCookies(f.sessionId, {
      domains: ['example.com'],
      approvalToken: tokenId,
    });
    expect(raced).toBe(true);
    expect(result.credentialSource).toBe('operator');
  });

  it('an approval minted under a different policy version is not consumed (review F5c)', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie()];
    // A token minted by a service running a DIFFERENT policy version, shared
    // into this gate: the retry must refuse it and mint afresh.
    const foreign = await f.gate.generateApprovalToken({
      sessionId: f.sessionId,
      kind: 'cookie.handoff',
      action: { type: 'cookie.handoff' },
      domains: ['example.com'],
      counts: { cookies: 1, 'example.com': 1 },
      policyVersion: 'v-other',
    });
    await f.service.decideNonActApproval(f.sessionId, foreign.tokenId, 'approve');
    const refusal = await refused(
      f.service.handoffCookies(f.sessionId, {
        domains: ['example.com'],
        approvalToken: foreign.tokenId,
      })
    );
    expect(refusal.code).toBe('APPROVAL_REQUIRED');
    expect((refusal.details as { tokenId: string }).tokenId).not.toBe(foreign.tokenId);
    expect(f.service.getSession(f.sessionId)?.credentialSource).toBeUndefined();
  });

  it('a lease the session allowlist refuses aborts BEFORE the mark (review F2)', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie()];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    const tokenId = (first.details as { tokenId: string }).tokenId;
    // The session has NO allowlist: the lease cannot lie within it.
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve', {
      hosts: ['example.com'],
      expiresInMs: 1000,
      maxActions: 1,
    });
    const refusal = await refused(
      f.service.handoffCookies(f.sessionId, {
        domains: ['example.com'],
        approvalToken: tokenId,
      })
    );
    expect(refusal.code).toBe('INVALID_REQUEST');
    expect(f.service.getSession(f.sessionId)?.credentialSource).toBeUndefined();
    const fakeSession = f.engine.getSession(f.engine.getSessionIds()[0] ?? '');
    expect(await fakeSession?.cookies()).toEqual([]);
  });

  it('an engine without the live cookie API refuses BEFORE the mark (review F2)', async () => {
    const f = await handoffFixture();
    f.login.state.cookies = [cookie()];
    const first = await refused(
      f.service.handoffCookies(f.sessionId, { domains: ['example.com'] })
    );
    const tokenId = (first.details as { tokenId: string }).tokenId;
    await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
    const fakeSession = f.engine.getSession(f.engine.getSessionIds()[0] ?? '');
    if (!fakeSession) throw new Error('Expected an engine session');
    // Strip the optional methods, as an engine like safari would be.
    const session = fakeSession as unknown as Record<string, unknown>;
    // Shadow the prototype methods (delete would be a no-op on them).
    session.addCookies = undefined;
    session.addInitScript = undefined;
    const refusal = await refused(
      f.service.handoffCookies(f.sessionId, {
        domains: ['example.com'],
        approvalToken: tokenId,
      })
    );
    expect(refusal.code).toBe('ENGINE_UNSUPPORTED');
    expect(f.service.getSession(f.sessionId)?.credentialSource).toBeUndefined();
  });
});

it('does not honour an operator decision after it expired', async () => {
  const f = await handoffFixture();
  f.login.state.cookies = [cookie()];
  const attempt = (approvalToken?: string) =>
    refused(
      f.service.handoffCookies(f.sessionId, {
        domains: ['example.com'],
        ...(approvalToken === undefined ? {} : { approvalToken }),
      })
    );
  const { tokenId } = (await attempt()).details as { tokenId: string };
  await f.service.decideNonActApproval(f.sessionId, tokenId, 'approve');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
  try {
    expect((await attempt(tokenId)).code).toBe('APPROVAL_REQUIRED');
  } finally {
    clock.mockRestore();
  }
});

describe('a handoff that the operator decides through a grant (ADR-036)', () => {
  async function asking(domains = ['example.com']) {
    let ids = 0;
    const grants = new GrantService({ now: Date.now, newId: () => `id-${++ids}` });
    const f = await handoffFixture({ grants });
    f.login.state.cookies = [cookie(), cookie({ domain: 'example.org' })];
    const ask = (more: object = {}) => f.service.handoffCookies(f.sessionId, { domains, ...more });
    const question = async () =>
      (await refused(ask())).details as { requestId: string; tokenId?: string };
    const approve = (id: string) =>
      grants.decide('owner', id, { outcome: 'approve', reach: 'once' }, 'op');
    const credentialSource = () => f.service.getSession(f.sessionId)?.credentialSource;
    return { ...f, grants, ask, question, approve, credentialSource };
  }

  it('copies the sign-in once, after the operator said yes', async () => {
    const f = await asking(['Example.com.', 'example.org']);
    const mint = vi.spyOn(f.gate, 'generateApprovalToken');
    const { requestId, tokenId } = await f.question();
    expect(tokenId).toBeUndefined();
    expect((await f.question()).requestId).toBe(requestId);
    expect(f.grants.getRequest('owner', requestId).summary).toEqual({
      facts:
        'copy your own sign-in into this session, for example.com (1 cookies), example.org (1 cookies)',
    });
    expect(f.credentialSource()).toBeUndefined();
    f.approve(requestId);
    expect(await f.ask()).toMatchObject({ credentialSource: 'operator', counts: { cookies: 2 } });
    expect(f.grants.listGrants('owner')).toEqual([]);
    expect(mint).not.toHaveBeenCalled();
  });

  it('asks again when a sign-in is gone, but not when only the number of cookies changed', async () => {
    const f = await asking(['example.com', 'example.org']);
    f.approve((await f.question()).requestId);
    const both = f.login.state.cookies;
    f.login.state.cookies = [cookie()];
    expect((await refused(f.ask())).code).toBe('APPROVAL_REQUIRED');
    expect(f.credentialSource()).toBeUndefined();
    f.login.state.cookies = [...both, cookie({ name: 'more' })];
    expect(await f.ask()).toMatchObject({ counts: { cookies: 3 } });
  });

  it('takes no approval token, and no answer meant for other domains or after a denial', async () => {
    const f = await asking();
    const { requestId } = await f.question();
    expect((await refused(f.ask({ approvalToken: requestId }))).code).toBe('APPROVAL_REQUIRED');
    f.approve(requestId);
    const other = await refused(f.ask({ domains: ['example.org'] }));
    expect(other.code).toBe('APPROVAL_REQUIRED');
    const { requestId: second } = other.details as { requestId: string };
    f.grants.decide('owner', second, { outcome: 'deny' }, 'op');
    expect((await refused(f.ask({ domains: ['example.org'] }))).code).toBe('POLICY_DENIED');
    expect(f.credentialSource()).toBeUndefined();
  });

  it('leaves the session alone until the answer, and stops when it is withdrawn meanwhile', async () => {
    const f = await asking();
    const session = f.engine.getFakeSession(f.engine.getSessionIds()[0] ?? '');
    if (!session) throw new Error('Expected an engine session');
    const prepare = vi.spyOn(session, 'addInitScript');
    const write = vi.spyOn(session, 'addCookies');
    const { requestId } = await f.question();
    expect(prepare).not.toHaveBeenCalled();
    const grant = f.approve(requestId);
    prepare.mockImplementationOnce(async () => {
      f.grants.revoke('owner', grant?.id ?? '', 'op');
    });
    expect((await refused(f.ask())).code).toBe('APPROVAL_REQUIRED');
    expect(f.credentialSource()).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a domain whose characters could change how the question reads', async () => {
    for (const domain of ['a\u00a0（0\u00a0cookies）.\u202emoc.example.net', 'ex\u0430mple.com']) {
      const f = await asking(['example.com', domain]);
      expect(ruleOf(await refused(f.ask()))).toBe('floor.handoff.domains');
      expect(f.grants.listRequests('owner')).toEqual([]);
    }
  });

  it('keeps the answer for another domain when one copy is made', async () => {
    const f = await asking();
    const other = { domains: ['example.org'] };
    const { requestId } = (await refused(f.ask(other))).details as { requestId: string };
    f.approve((await f.question()).requestId);
    f.approve(requestId);
    await f.ask();
    expect(await f.ask(other)).toMatchObject({ domains: ['example.org'] });
  });

  it('asks nothing for a session that closes, and copies nothing once a page has opened', async () => {
    const f = await asking();
    const session = f.engine.getFakeSession(f.engine.getSessionIds()[0] ?? '');
    if (!session) throw new Error('Expected an engine session');
    const prepare = vi.spyOn(session, 'addInitScript');
    const write = vi.spyOn(session, 'addCookies');
    const { pageId } = await f.service.createPage(f.sessionId);
    const page = f.engine.getFakePage(f.engine.getSessionIds()[0] ?? '', pageId);
    if (!page) throw new Error('Expected an engine page');
    f.approve((await f.question()).requestId);
    prepare.mockImplementationOnce(async () => {
      await page.navigate({ url: 'https://example.com/' });
    });
    expect(ruleOf(await refused(f.ask()))).toBe('floor.handoff.navigation');
    await page.navigate({ url: 'about:blank' });
    prepare.mockImplementationOnce(async () => {
      await f.service.closeSession(f.sessionId);
    });
    expect((await refused(f.ask())).code).toBe('SESSION_NOT_FOUND');
    expect(f.grants.listRequests('owner')).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  it('does not accept an approved token of the older kind', async () => {
    const f = await asking();
    const { tokenId } = await f.gate.generateApprovalToken({
      sessionId: f.sessionId,
      kind: 'cookie.handoff',
      action: { type: 'cookie.handoff' },
      domains: ['example.com'],
      counts: { 'example.com': 1 },
      policyVersion: 'legacy',
    });
    await f.gate.useApprovalTokenWithOutcome(tokenId, 'approve');
    expect((await refused(f.ask({ approvalToken: tokenId }))).code).toBe('APPROVAL_REQUIRED');
    expect(f.credentialSource()).toBeUndefined();
  });

  it('keeps the approval when the copy could not start, and never shows only some domains', async () => {
    const f = await asking();
    f.approve((await f.question()).requestId);
    const session = f.engine.getFakeSession(f.engine.getSessionIds()[0] ?? '');
    if (!session) throw new Error('Expected an engine session');
    vi.spyOn(session, 'addInitScript').mockRejectedValueOnce(new Error('not now'));
    await expect(f.ask()).rejects.toThrow('not now');
    expect(f.grants.listGrants('owner')).toHaveLength(1);
    const long = Array.from({ length: 16 }, (_, i) => `${`${i}`.padEnd(60, 'a')}.example.org`);
    f.login.state.cookies = [
      cookie({ domain: 'example.org' }),
      ...long.map((domain) => cookie({ domain })),
    ];
    expect((await refused(f.ask({ domains: long }))).code).toBe('INVALID_REQUEST');
  });
});
