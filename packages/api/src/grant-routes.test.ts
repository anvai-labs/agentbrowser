import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import type { SecretManager } from '@agentbrowser/core';
import { GrantListSchema, GrantRequestListSchema } from '@agentbrowser/protocol';
import { FakeEngine } from '@agentbrowser/testkit';
import { Ajv } from 'ajv';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer } from './server.js';
import type { AgentBrowserService } from './service.js';

const AGENT = 'api-key-aaaaaaaaaaaa';
const OPERATOR = 'operator-key-aaaaaaaaaa';
let dir = '';
let app: FastifyInstance;
let engine: FakeEngine;
const saved: Record<string, string | undefined> = {};

async function start(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    AGENTBROWSER_API_KEYS: `${AGENT}:acme`,
    AGENTBROWSER_OPERATOR_KEYS_FILE: join(dir, 'keys'),
    AGENTBROWSER_GRANTS_FILE: join(dir, 'grants'),
    AGENTBROWSER_APPROVAL_POLICY: JSON.stringify({ unknownRisk: 'required' }),
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    engine = new FakeEngine();
    return await startServer({ engine, port: 0 });
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

async function call(key: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  const response = await app.inject({
    method,
    url: `/v1${url}`,
    headers: key ? { authorization: `Bearer ${key}` } : {},
    ...(payload ? { payload } : {}),
  });
  return { status: response.statusCode, body: response.json() };
}

/** A page, and one action on it that policy says a human must approve. */
async function pendingAction() {
  const { sessionId } = (await call(AGENT, 'POST', '/sessions', {})).body;
  const { pageId } = (await call(AGENT, 'POST', `/sessions/${sessionId}/pages`, {})).body;
  const act = (key = 'Enter', more: object = {}) =>
    call(AGENT, 'POST', `/sessions/${sessionId}/pages/${pageId}/act`, {
      action: 'press',
      key,
      ...more,
    });
  return { sessionId: sessionId as string, pageId: pageId as string, act };
}
const approve = (id: string, more: object = {}) =>
  call(OPERATOR, 'POST', `/grant-requests/${id}/decision`, { decision: 'approve', ...more });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'grant-routes-'));
  await writeFile(join(dir, 'keys'), `${OPERATOR}:acme\n`, { mode: 0o600 });
});
afterEach(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('an action that a human decides', () => {
  it('runs once after the operator approves it, and then asks again', async () => {
    app = await start();
    const { act } = await pendingAction();
    const refused = await act();
    expect(refused).toMatchObject({
      status: 403,
      body: { error: { code: 'APPROVAL_REQUIRED', details: { review: 'operator' } } },
    });
    // No token: nothing in the answer lets the agent approve itself.
    expect(refused.body.error.details.tokenId).toBeUndefined();
    const id = refused.body.error.details.requestId as string;
    expect((await act()).body.error.details.requestId).toBe(id);

    const listed = await call(OPERATOR, 'GET', '/grant-requests');
    expect(new Ajv().validate(GrantRequestListSchema, listed.body)).toBe(true);
    expect(listed.body.requests).toMatchObject([{ id, status: 'pending' }]);
    expect(listed.body.requests[0].summary.facts).toMatch(/^press .*key Enter/);

    expect((await approve(id)).body).toMatchObject({
      request: { status: 'approved' },
      grant: { reach: 'once', decidedBy: expect.stringMatching(/^operator-key:[0-9a-f]{12}$/) },
    });
    const grants = await call(OPERATOR, 'GET', '/grants');
    expect(new Ajv().validate(GrantListSchema, grants.body)).toBe(true);
    expect(grants.body.grants).toHaveLength(1);

    // Another action does not use it.
    expect((await act('Tab')).status).toBe(403);
    expect((await act()).status).toBe(200);
    expect((await call(OPERATOR, 'GET', '/grants')).body.grants).toEqual([]);
    expect((await act()).body.error.details.requestId).not.toBe(id);
    expect(await readFile(join(dir, 'grants'), 'utf8')).not.toContain(OPERATOR);
  });

  it('stays refused after a denial, and after a revocation', async () => {
    app = await start();
    const { act } = await pendingAction();
    const id = (await act()).body.error.details.requestId;
    const other = (await act('Tab')).body.error.details.requestId;
    await call(OPERATOR, 'POST', `/grant-requests/${id}/decision`, { decision: 'deny' });
    expect((await act()).body.error).toMatchObject({
      code: 'POLICY_DENIED',
      details: { requestId: id },
    });
    const grant = (await approve(other)).body.grant.id;
    expect((await call(OPERATOR, 'DELETE', `/grants/${grant}`)).status).toBe(200);
    expect((await act('Tab')).body.error.code).toBe('APPROVAL_REQUIRED');
  });

  it('runs once when the same approved action is sent many times at once', async () => {
    app = await start();
    const { act } = await pendingAction();
    await approve((await act()).body.error.details.requestId);
    const results = await Promise.all([act(), act(), act(), act()]);
    expect(results.filter(({ status }) => status === 200)).toHaveLength(1);
  });

  it('allows a counted number of ordinary actions with the operator’s own sign-in', async () => {
    app = await start({ AGENTBROWSER_APPROVAL_POLICY: undefined });
    const { sessionId, pageId, act: press } = await pendingAction();
    engine
      .getFakePage(engine.getSessionIds()[0] ?? '', pageId)
      ?.setElements([{ role: 'button', name: 'Next' }]);
    const act = async () => {
      const path = `/sessions/${sessionId}/pages/${pageId}/observe`;
      const { elements } = (await call(AGENT, 'POST', path, {})).body;
      return press('', { action: 'click', key: undefined, target: { ref: elements[0].ref } });
    };
    const { service } = app as unknown as { service: AgentBrowserService };
    service.markOperatorCredentialSource(sessionId);
    const { code, details } = (await act()).body.error;
    expect({ code, tokenId: details.tokenId }).toEqual({ code: 'APPROVAL_REQUIRED' });
    const { grant } = (await approve(details.requestId)).body;
    expect(grant).toMatchObject({ reach: 'session', usesLeft: 100 });
    expect(grant.summary.facts).toMatch(/signed in as you: up to 100 times within 30 minutes$/);
    expect(grant.expiresAt - grant.createdAt).toBe(30 * 60_000);
    for (const usesLeft of [99, 98]) {
      expect((await act()).status).toBe(200);
      expect((await call(OPERATOR, 'GET', '/grants')).body.grants).toMatchObject([{ usesLeft }]);
    }
    expect((await press()).body.error.code).toBe('APPROVAL_REQUIRED');
    await call(OPERATOR, 'DELETE', `/grants/${grant.id}`);
    expect((await act()).body.error.code).toBe('APPROVAL_REQUIRED');
  });

  it('does not offer a count for a form when the policy asks for each field', async () => {
    app = await start();
    const { sessionId, pageId } = await pendingAction();
    const { service } = app as unknown as { service: AgentBrowserService };
    service.markOperatorCredentialSource(sessionId);
    const attributes = { tag: 'input', type: 'text', 'autofill-node': 'a', 'autofill-block': '' };
    engine
      .getFakePage(engine.getSessionIds()[0] ?? '', pageId)
      ?.setElements([{ role: 'textbox', name: 'Company', attributes }]);
    const fields = [{ match: { label: 'Company' }, value: 'Anvai Labs' }];
    const form = { fields, policy: { settleMs: 0 } };
    const filled = await service.autofill(sessionId, pageId, form);
    expect(filled).toMatchObject({ receipts: [{ error: { code: 'APPROVAL_REQUIRED' } }] });
    const { requests } = (await call(OPERATOR, 'GET', '/grant-requests')).body;
    expect(requests).toMatchObject([{ action: 'act' }]);
  });

  it('decides each action with the operator’s own sign-in when the policy holds it back', async () => {
    app = await start();
    const { sessionId, act } = await pendingAction();
    const { service } = app as unknown as { service: AgentBrowserService };
    service.markOperatorCredentialSource(sessionId);
    const { code, details } = (await act()).body.error;
    expect({ code, tokenId: details.tokenId }).toEqual({ code: 'APPROVAL_REQUIRED' });
    await approve(details.requestId);
    expect((await act()).status).toBe(200);
    expect((await act()).body.error.code).toBe('APPROVAL_REQUIRED');
  });

  it('gives an approval token no meaning', async () => {
    app = await start();
    const { service } = app as unknown as { service: AgentBrowserService };
    const make = vi.spyOn(service.approvalGate, 'generateApprovalToken');
    const { act } = await pendingAction();
    const { requestId } = (await act()).body.error.details;
    for (const approvalToken of [requestId, 'tok_made-up'])
      expect((await act('Enter', { approvalToken })).body.error).toMatchObject({
        code: 'APPROVAL_REQUIRED',
        details: { requestId },
      });
    expect(make).not.toHaveBeenCalled();
  });

  it('needs an element that the operator can be shown', async () => {
    app = await start();
    const { act } = await pendingAction();
    const refused = await act('Enter', { action: 'click', target: { nearText: 'Invoice 7' } });
    expect(refused).toMatchObject({ status: 400, body: { error: { code: 'INVALID_REQUEST' } } });
    expect((await call(OPERATOR, 'GET', '/grant-requests')).body.requests).toEqual([]);
  });

  it('names the request when a plan stops at the action', async () => {
    app = await start();
    const { sessionId, pageId } = await pendingAction();
    const plan = await call(AGENT, 'POST', `/sessions/${sessionId}/pages/${pageId}/plan`, {
      actions: [{ action: 'press', key: 'Enter' }],
    });
    const { requests } = (await call(OPERATOR, 'GET', '/grant-requests')).body;
    expect(JSON.stringify(plan.body)).toContain(requests[0].id);
  });

  it("hides a session's own secrets from the question", async () => {
    app = await start();
    const { act, sessionId, pageId } = await pendingAction();
    const { service } = app as unknown as { service: AgentBrowserService };
    (service as unknown as { secretManager: SecretManager }).secretManager.registerSessionSecret(
      sessionId,
      'only-this-session'
    );
    const page = engine.getFakePage(engine.getSessionIds()[0] ?? '', pageId);
    await page?.navigate({ url: 'https://shop.example/only-this-session' });
    await act();
    const { summary } = (await call(OPERATOR, 'GET', '/grant-requests')).body.requests[0];
    expect(summary.facts).toContain('https://shop.example/***');
  });

  it('ends with its session', async () => {
    app = await start();
    const { act, sessionId } = await pendingAction();
    const id = (await act()).body.error.details.requestId;
    await call(AGENT, 'DELETE', `/sessions/${sessionId}`);
    expect((await approve(id)).status).toBe(404);
  });
});

describe('who may do what', () => {
  it('lets an agent look and wait, but not decide, list grants or revoke', async () => {
    app = await start();
    const { act } = await pendingAction();
    const id = (await act()).body.error.details.requestId;
    expect((await call(AGENT, 'GET', '/grant-requests')).status).toBe(200);
    for (const [method, url, payload] of [
      ['POST', `/grant-requests/${id}/decision`, { decision: 'approve' }],
      ['GET', '/grants', undefined],
      ['DELETE', `/grants/${id}`, undefined],
    ] as const)
      expect((await call(AGENT, method, url, payload)).status).toBe(403);
    for (const key of ['', 'wrong-key'])
      expect((await call(key, 'GET', '/grant-requests')).status).toBe(401);
  });

  it('answers a waiting agent when the operator decides', async () => {
    app = await start();
    const { act } = await pendingAction();
    const id = (await act()).body.error.details.requestId;
    expect((await call(AGENT, 'GET', `/grant-requests/${id}?waitMs=50`)).body.status).toBe(
      'pending'
    );
    const waiting = call(AGENT, 'GET', `/grant-requests/${id}?waitMs=20000`);
    await approve(id);
    expect((await waiting).body.status).toBe('approved');
    for (const wait of ['-1', '30001', 'x', '1e3'])
      expect((await call(AGENT, 'GET', `/grant-requests/${id}?waitMs=${wait}`)).status).toBe(400);
  });

  it('lets a waiting agent delay neither shutdown nor its own answer', async () => {
    app = await start();
    const { act } = await pendingAction();
    const id = (await act()).body.error.details.requestId;
    const { port } = app.server.address() as AddressInfo;
    const waiting = fetch(`http://127.0.0.1:${port}/v1/grant-requests/${id}?waitMs=30000`, {
      headers: { authorization: `Bearer ${AGENT}` },
    });
    await sleep(300);
    const began = Date.now();
    await app.close();
    expect(Date.now() - began).toBeLessThan(1500);
    expect((await waiting).status).toBe(200);
  });

  it('refuses decisions it cannot take literally', async () => {
    app = await start();
    const { act } = await pendingAction();
    const id = (await act()).body.error.details.requestId;
    for (const more of [{ reach: 'always' }, { reach: 'session' }, { reach: 'x' }, { extra: 1 }])
      expect((await approve(id, more)).status).toBe(400);
    expect((await approve(id, { expiresInMs: 1000 })).status).toBe(200);
    expect((await approve(id)).status).toBe(409);
    expect((await approve('none')).status).toBe(404);
  });
});

describe('sessions whose actions are reviewed', () => {
  it("does not let the agent's own key review its action", async () => {
    app = await start();
    let operation = 0;
    const controlled = async (key: string, method: 'POST', url: string, payload: object) => {
      const response = await app.inject({
        method,
        url: `/v1${url}`,
        headers: {
          authorization: `Bearer ${key}`,
          'x-agentbrowser-operation-id': `op-${++operation}`,
        },
        payload,
      });
      // The session stays busy until the response has finished. A client on a socket is always
      // a turn behind that; inject() is not.
      await nextTurn();
      return { status: response.statusCode, body: response.json() };
    };
    const { sessionId } = (
      await call(AGENT, 'POST', '/sessions', {
        controlMode: 'delegated',
        policy: { approval: { review: 'operator' } },
      })
    ).body;
    const { pageId } = (await controlled(AGENT, 'POST', `/sessions/${sessionId}/pages`, {})).body;
    const act = (more: object = {}) =>
      controlled(AGENT, 'POST', `/sessions/${sessionId}/pages/${pageId}/act`, {
        action: 'press',
        key: 'Enter',
        ...more,
      });
    const approvalToken = (await act()).body.error.details.tokenId;
    const url = `/sessions/${sessionId}/approvals/${approvalToken}`;
    expect((await call(AGENT, 'GET', url)).status).toBe(403);
    expect((await controlled(AGENT, 'POST', url, { decision: 'approve' })).status).toBe(403);
    expect((await act({ approvalToken })).status).toBe(403);
    expect(await controlled(OPERATOR, 'POST', url, { decision: 'approve' })).toMatchObject({
      status: 200,
    });
    expect((await act({ approvalToken })).status).toBe(200);
  });
});

describe('startup', () => {
  it('changes nothing without the setting', async () => {
    app = await start({ AGENTBROWSER_GRANTS_FILE: undefined });
    const { act } = await pendingAction();
    expect((await act()).body.error.details.tokenId).toBeDefined();
    const listed = await call(AGENT, 'GET', '/grant-requests');
    expect(listed).toMatchObject({ status: 404 });
    expect(listed.body.error.message).toContain('AGENTBROWSER_GRANTS_FILE');
  });

  it('needs an operator key, a sound file and its own file', async () => {
    await expect(start({ AGENTBROWSER_OPERATOR_KEYS_FILE: undefined })).rejects.toThrow(
      /nobody could approve/
    );
    app = await start();
    await expect(start()).rejects.toThrow(/Another AgentBrowser server/);
    await app.close();
    await writeFile(join(dir, 'grants'), 'damaged', { mode: 0o600 });
    await expect(start()).rejects.toThrow(/Cannot use the grant file/);
  });
});
