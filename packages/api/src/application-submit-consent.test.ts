import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApplicationAuthority,
  ApplicationRequest,
  EvidenceReviewSource,
  OperationJournal,
} from '@agentbrowser/control';
import { ApprovalGate, SecretManager } from '@agentbrowser/core';
import { FakeEngine } from '@agentbrowser/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { journalConfigFromEnvironment, openServiceJournal } from './journal-config.js';
import {
  AgentBrowserService,
  type ServiceDependencies,
  type ServiceEvidenceReviewContext,
} from './service.js';
import { createApplicationDraft } from './test-support/application-draft.js';

const operator = { actor: 'operator' as const, tenant: 'owner' };
const services: AgentBrowserService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.shutdown()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function fixture(
  options: {
    provider?: boolean;
    reviewed?: boolean;
    publicProvider?: boolean;
    maxTokens?: number;
    /** T5 J-d: an opened durable journal; the request then asks for durable execution. */
    journal?: OperationJournal;
  } = {}
) {
  const owner = createApplicationDraft({ id: 'consent' });
  owner.update(0, {
    fullName: 'Synthetic Person',
    currentCompany: 'Current',
    previousCompany: 'Previous',
    preference: 'remote',
    terms: true,
  });
  owner.upload(1, {
    name: 'resume.pdf',
    type: 'application/pdf',
    bytes: Buffer.from('actual bytes'),
  });
  const expected = owner.read();
  const gate = new ApprovalGate(options.maxTokens ? { maxTokens: options.maxTokens } : {});
  const secrets = new SecretManager();
  const engine = new FakeEngine();
  let action: Record<string, unknown> = {};
  let generation = 1;
  let permitted = true;
  let generationCheck: (() => void) | undefined;
  let lostReturn = false;
  let afterConsume: (() => void) | undefined;
  let onAuthorize: (() => void) | undefined;
  let applicationPermitted = true;
  const consume = gate.consumeReviewedApproval.bind(gate);
  vi.spyOn(gate, 'consumeReviewedApproval').mockImplementation(async (...args) => {
    const result = await consume(...args);
    if (result) afterConsume?.();
    return result;
  });
  const collect = vi.fn(async () => ({ application: owner.read(), document: 'fixed-document' }));
  const sourceId = randomUUID();
  const source = (): EvidenceReviewSource => ({
    ownerId: sourceId,
    contract: { id: 'synthetic-submission', version: '1' },
    permission: {
      generation,
      currentGeneration: () => {
        generationCheck?.();
        return generation;
      },
    },
    assertAuthorized() {
      if (!permitted) throw new Error('PRIVATE source denial');
    },
    collect,
  });
  const submit = {
    ...owner.submissionOperation,
    prepare(input: unknown) {
      const execute = owner.submissionOperation.prepare(input);
      return async (scope: Parameters<typeof execute>[0]) => {
        const result = await execute(scope);
        if (lostReturn && result.status === 'committed') throw new Error('Response lost');
        return result;
      };
    },
  };
  const provider = vi.fn<NonNullable<ServiceDependencies['evidenceReviewProvider']>>((routing) => {
    if (!options.publicProvider) return { action, source: source() };
    const application = routing.application;
    if (
      !application ||
      routing.identity.tenant !== 'owner' ||
      application.adapter !== owner.adapter.id ||
      application.resource !== 'consent' ||
      application.operation !== 'submit' ||
      routing.source.ownerId !== sourceId ||
      routing.source.contract.id !== 'synthetic-submission' ||
      routing.source.contract.version !== '1'
    )
      return undefined;
    const current = owner.read();
    return {
      action: {
        type: 'application-submit',
        intent: 'submit',
        tenant: routing.identity.tenant,
        sessionId: routing.identity.sessionId,
        sessionIncarnation: routing.identity.sessionIncarnation,
        ...application,
        expectedVersion: current.version,
        input: { intent: 'submit', expected: current },
      },
      source: source(),
    };
  });
  const service = new AgentBrowserService({
    engine,
    approvalGate: gate,
    ...(options.journal ? { operationJournal: options.journal } : {}),
    secretManager: secrets,
    applicationAdapters: [
      {
        ...owner.adapter,
        authorize(scope) {
          onAuthorize?.();
          return applicationPermitted && owner.adapter.authorize(scope);
        },
        operations: { ...owner.adapter.operations, submit },
      },
    ],
    ...(options.provider === false ? {} : { evidenceReviewProvider: provider }),
  });
  services.push(service);
  const { sessionId } = await service.createSession({
    tenantId: 'owner',
    controlMode: 'delegated',
    ...(options.reviewed === false ? {} : { approval: { review: 'operator' as const } }),
  });
  service.applicationBind(sessionId, operator, { adapter: owner.adapter.id, resource: 'consent' });
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    const value = await service.authority.run(sessionId, operator, {}, fn);
    assert(!(value && typeof value === 'object' && 'replay' in value));
    return value as T;
  };
  const { pageId } = await run(() => service.createPage(sessionId));
  const raw = engine.getFakePage(engine.getSessionIds()[0] ?? '', pageId);
  assert(raw);
  raw.captureNativeForm = vi.fn(async () => {
    throw new Error('Unexpected native read');
  });
  // Retain direct authority coverage alongside the public service workflow below.
  const port = (service as unknown as { applicationAuthority: ApplicationAuthority })
    .applicationAuthority;
  const request: ApplicationRequest = {
    operation: 'submit',
    operationId: 'submit-once',
    expectedVersion: 2,
    input: { intent: 'submit', expected },
    ...(options.journal ? { executionRequirement: 'durable' as const } : {}),
  };
  const signal = new AbortController().signal;
  const generate = async (overrideAction?: Record<string, unknown>) => {
    const token = await run(async () => {
      const prepared = overrideAction
        ? service.prepareEvidenceReviewInScope(sessionId, pageId, {
            action: overrideAction,
            source: source(),
          })
        : service.prepareApplicationSubmissionReviewInScope(sessionId, pageId, request, source());
      const result = await prepared.generate(signal);
      expect(
        service.authority.get(sessionId)?.operation(request.operationId ?? '')
      ).toBeUndefined();
      return result;
    });
    action = structuredClone(
      (token.action.parameters as { action: Record<string, unknown> }).action
    );
    return token;
  };
  const approve = (tokenId: string) =>
    run(() => service.decideApproval(sessionId, tokenId, 'approve'));
  const execute = (tokenId?: string, change: Partial<ApplicationRequest> = {}) =>
    port.execute(sessionId, operator, {
      ...request,
      ...change,
      ...(tokenId === undefined ? {} : { approvalToken: tokenId }),
    });
  return {
    secrets,
    owner,
    gate,
    service,
    port,
    run,
    pageId,
    sessionId,
    request,
    raw,
    source,
    collect,
    provider,
    generate,
    approve,
    execute,
    denyApplication() {
      applicationPermitted = false;
    },
    revoke() {
      generation++;
      permitted = false;
    },
    regrant() {
      generation++;
      permitted = true;
    },
    setAction(value: Record<string, unknown>) {
      action = value;
    },
    loseReturn() {
      lostReturn = true;
    },
    onGeneration(callback: () => void) {
      generationCheck = callback;
    },
    afterConsume(callback: () => void) {
      afterConsume = callback;
    },
    onAuthorize(callback: () => void) {
      onAuthorize = callback;
    },
  };
}

it('generates, approves and submits in separate admissions with one independent acceptance', async () => {
  const f = await fixture();
  const token = await f.generate();
  expect(token.status).toBe('pending');
  expect(f.owner.submissionCount()).toBe(0);
  await f.approve(token.tokenId);
  const accepted = await f.execute(token.tokenId);
  expect(accepted).toMatchObject({
    status: 'committed',
    value: { operationId: 'submit-once', intent: 'submit' },
  });
  expect(f.owner.submissionCount()).toBe(1);
  expect(f.owner.acceptedAttachment()).toEqual(Buffer.from('actual bytes'));
  expect(await f.service.applicationReceipt(f.sessionId, operator, 'submit-once')).toEqual(
    f.owner.receipt('submit-once')
  );
  const reads = f.collect.mock.calls.length;
  expect(await f.execute(token.tokenId)).toMatchObject({
    replay: true,
    operation: { status: 'completed', dispatched: true },
  });
  expect(f.collect).toHaveBeenCalledTimes(reads);
  expect(f.owner.submissionCount()).toBe(1);
  await expect(f.execute('changed-token')).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
});

it.each([
  'missing',
  'pending',
  'denied',
  'expired',
  'draft',
  'provider',
  'permission',
  'rebind',
  'page',
])('refuses %s consent before app dispatch', async (kind) => {
  const f = await fixture({ provider: kind !== 'provider' });
  const token = await f.generate(kind === 'draft' ? { intent: 'draft' } : undefined);
  if (kind !== 'pending' && kind !== 'provider') await f.approve(token.tokenId);
  if (kind === 'denied')
    await f.run(() => f.service.decideApproval(f.sessionId, token.tokenId, 'deny'));
  if (kind === 'expired') vi.spyOn(Date, 'now').mockReturnValue(token.expiresAt + 1);
  if (kind === 'permission') {
    f.revoke();
    f.regrant();
  }
  if (kind === 'rebind')
    f.service.applicationBind(f.sessionId, operator, {
      adapter: f.owner.adapter.id,
      resource: 'consent',
    });
  if (kind === 'page') await f.raw.close();
  await expect(f.execute(kind === 'missing' ? undefined : token.tokenId)).rejects.toBeDefined();
  expect(f.owner.submissionCount()).toBe(0);
  expect(f.service.authority.get(f.sessionId)?.operation('submit-once')).toMatchObject({
    dispatched: false,
    status: 'failed',
  });
});

it.each(['input', 'expectedVersion', 'operationId'])(
  'refuses a token/provider pair matching each other but not actual %s',
  async (field) => {
    const f = await fixture();
    const token = await f.generate();
    await f.approve(token.tokenId);
    const change =
      field === 'input'
        ? { input: { intent: 'submit', expected: { ...f.owner.read(), destination: 'other' } } }
        : field === 'expectedVersion'
          ? { expectedVersion: 3 }
          : { operationId: 'different' };
    const before = f.collect.mock.calls.length;
    await expect(f.execute(token.tokenId, change)).rejects.toBeDefined();
    expect(f.owner.submissionCount()).toBe(0);
    expect(f.collect).toHaveBeenCalledTimes(before);
  }
);

it('refuses after consumption if source permission is revoked and does not restore consent', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  f.afterConsume(() => {
    f.revoke();
    f.regrant();
  });
  await expect(f.execute(token.tokenId)).rejects.toBeDefined();
  expect(f.owner.submissionCount()).toBe(0);
  expect(f.service.authority.get(f.sessionId)?.operation('submit-once')).toMatchObject({
    dispatched: false,
  });
  const context = await f.run(async () => f.service.authority.reviewBindingInScope(f.sessionId));
  expect((await f.gate.getReviewedApproval(token.tokenId, context))?.status).toBe('used');
});

it('leaves a known app CAS rejection consumed and reconciles exact replay without another attempt', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  f.afterConsume(() => f.owner.update(2, { referral: 'external edit after last witness' }));
  expect(await f.execute(token.tokenId)).toEqual({
    status: 'rejected',
    reason: 'VERSION_CONFLICT',
  });
  expect(f.owner.submissionCount()).toBe(0);
  expect(await f.execute(token.tokenId)).toMatchObject({
    replay: true,
    operation: { status: 'failed', dispatched: true },
  });
});

it('reconciles a lost acceptance response through the existing independent receipt', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  f.loseReturn();
  await expect(f.execute(token.tokenId)).rejects.toThrow('Response lost');
  expect(f.service.authority.get(f.sessionId)?.operation('submit-once')).toMatchObject({
    status: 'outcome_unknown',
    dispatched: true,
  });
  expect(await f.service.applicationReceipt(f.sessionId, operator, 'submit-once')).toMatchObject({
    operationId: 'submit-once',
  });
  expect(await f.execute(token.tokenId)).toMatchObject({ replay: true });
  expect(f.owner.submissionCount()).toBe(1);
});

it('keeps public execute fail-closed for invalid consent and requires operator-review policy', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  await expect(
    f.service.applicationExecute(f.sessionId, operator, {
      ...f.request,
      approvalToken: '',
    })
  ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(
    f.service.applicationExecute(f.sessionId, operator, f.request)
  ).rejects.toBeDefined();
  expect(f.owner.submissionCount()).toBe(0);
  const legacy = await fixture({ reviewed: false });
  await expect(legacy.generate()).rejects.toBeDefined();
  expect(legacy.owner.submissionCount()).toBe(0);
});

it('refuses an already consumed review even when no application operation was dispatched', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  expect(
    await f.run(() =>
      f.service
        .prepareApplicationSubmissionReviewInScope(f.sessionId, f.pageId, f.request, f.source())
        .consume(token.tokenId, new AbortController().signal)
    )
  ).toBe(true);
  await expect(f.execute(token.tokenId)).rejects.toBeDefined();
  expect(f.owner.submissionCount()).toBe(0);
});

it('rechecks review context after the async resolver returns before consuming consent', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  const context = await f.run(async () => f.service.authority.reviewBindingInScope(f.sessionId));
  f.provider.mockImplementationOnce(() => {
    queueMicrotask(() => f.service.authority.takeover(f.sessionId));
    return {
      action: (token.action.parameters as { action: Record<string, unknown> }).action,
      source: f.source(),
    };
  });
  await expect(f.execute(token.tokenId)).rejects.toBeDefined();
  expect(f.owner.submissionCount()).toBe(0);
  expect((await f.gate.getReviewedApproval(token.tokenId, context))?.status).toBe('approved');
});

it('retains admission until a cancelled evidence read drains', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  let started!: () => void;
  let finish!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const drain = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.collect.mockImplementationOnce(async () => {
    started();
    await drain;
    return { application: f.owner.read(), document: 'fixed-document' };
  });
  const execution = f.execute(token.tokenId);
  const refused = expect(execution).rejects.toBeDefined();
  await reading;
  try {
    f.service.authority.takeover(f.sessionId);
    expect(f.service.authority.get(f.sessionId)?.view().busy).toBe(true);
    expect(f.owner.submissionCount()).toBe(0);
  } finally {
    finish();
  }
  await refused;
  expect(f.service.authority.get(f.sessionId)?.view().busy).toBe(false);
  expect(f.owner.submissionCount()).toBe(0);
});

it('pins the original page after the last permission callback before allowing dispatch', async () => {
  const f = await fixture();
  const token = await f.generate();
  await f.approve(token.tokenId);
  await f.run(async () => {
    const review = f.port.prepareOperationReviewInScope(f.sessionId, f.request);
    const internal = f.service as unknown as {
      prepareApplicationConsent(
        review: PreparedApplicationOperationReview,
        tokenId: string
      ): PreparedApplicationConsent;
      pages: Map<string, unknown>;
    };
    const consent = internal.prepareApplicationConsent(review, token.tokenId);
    expect(await consent.consume()).toBe(true);
    let checks = 0;
    f.onGeneration(() => {
      if (++checks === 2) internal.pages.delete(f.pageId);
    });
    expect(() => consent.assertCurrent()).toThrow();
    expect(f.owner.submissionCount()).toBe(0);
  });
});

function reviewBody(f: Awaited<ReturnType<typeof fixture>>, operationId = 'public-submit') {
  const source = f.source();
  return {
    pageId: f.pageId,
    source: { ownerId: source.ownerId, contract: source.contract },
    request: { ...f.request, operationId },
  };
}

it('creates two pending public reviews under one source owner without reserving execution', async () => {
  const f = await fixture({ publicProvider: true });
  const body = reviewBody(f);
  const first = await f.service.applicationReview(f.sessionId, operator, body);
  const second = await f.service.applicationReview(f.sessionId, operator, body);
  expect(first.status).toBe('pending');
  expect(second.status).toBe('pending');
  expect(first.tokenId).not.toBe(second.tokenId);
  expect(f.service.authority.get(f.sessionId)?.operation('public-submit')).toBeUndefined();
  expect(f.owner.submissionCount()).toBe(0);
  const third = await f.service.applicationReview(
    f.sessionId,
    operator,
    reviewBody(f, 'second-plan')
  );
  expect(third.status).toBe('pending');
  expect(f.provider.mock.calls.map(([routing]) => routing.application?.operationId)).toEqual([
    'public-submit',
    'public-submit',
    'second-plan',
  ]);
  for (const [routing] of f.provider.mock.calls) {
    expect(Object.keys(routing)).toEqual(['identity', 'source', 'application']);
    expect(routing.application).not.toHaveProperty('input');
    expect(routing).not.toHaveProperty('witness');
  }
  await f.approve(first.tokenId);
  expect(
    await f.service.applicationExecute(f.sessionId, operator, {
      ...body.request,
      approvalToken: first.tokenId,
    })
  ).toMatchObject({ status: 'committed' });
  expect(f.owner.submissionCount()).toBe(1);
  expect(
    await f.service.applicationExecute(f.sessionId, operator, {
      ...body.request,
      approvalToken: first.tokenId,
    })
  ).toMatchObject({ replay: true });
  await expect(
    f.service.applicationExecute(f.sessionId, operator, {
      ...body.request,
      approvalToken: second.tokenId,
    })
  ).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
});

it.each(['source', 'operation', 'input', 'version', 'page', 'extra', 'token'] as const)(
  'refuses public review with changed %s and no application effects',
  async (change) => {
    const f = await fixture({ publicProvider: true });
    const body = reviewBody(f);
    if (change === 'source') body.source.ownerId = 'foreign-owner';
    if (change === 'operation') body.request.operation = 'read';
    if (change === 'input') body.request.input = { PRIVATE: 'not the complete payload' };
    if (change === 'version')
      body.request.expectedVersion = (body.request.expectedVersion ?? 0) + 1;
    if (change === 'page') body.pageId = 'foreign-page';
    if (change === 'extra') Object.assign(body, { PRIVATE: true });
    if (change === 'token') body.request.approvalToken = 'unapproved';
    await expect(f.service.applicationReview(f.sessionId, operator, body)).rejects.toThrow();
    expect(f.owner.submissionCount()).toBe(0);
    expect(f.service.authority.get(f.sessionId)?.operation('public-submit')).toBeUndefined();
  }
);

it('refuses public creation without configured source, review policy or current operator', async () => {
  for (const options of [{ provider: false }, { reviewed: false }]) {
    const f = await fixture({ ...options, publicProvider: true });
    await expect(
      f.service.applicationReview(f.sessionId, operator, reviewBody(f))
    ).rejects.toThrow();
    expect(f.owner.submissionCount()).toBe(0);
  }
  const f = await fixture({ publicProvider: true });
  await expect(
    f.service.applicationReview(f.sessionId, { ...operator, tenant: 'other' }, reviewBody(f))
  ).rejects.toThrow();
  expect(f.provider).not.toHaveBeenCalled();
});

it('rejects a provider that changes source identity and never allocates a token', async () => {
  const f = await fixture({ publicProvider: true });
  const resolve = f.provider.getMockImplementation();
  assert(resolve);
  f.provider.mockImplementation((routing, context) => {
    const configured = resolve(routing, context);
    assert(configured);
    return { ...configured, source: { ...configured.source, ownerId: 'different-owner' } };
  });
  const allocate = vi.spyOn(f.gate, 'generateReviewedApproval');
  await expect(f.service.applicationReview(f.sessionId, operator, reviewBody(f))).rejects.toThrow();
  expect(allocate).not.toHaveBeenCalled();
  expect(f.owner.submissionCount()).toBe(0);
});

it('rechecks the original application and page after provider reentry, including throwing callbacks', async () => {
  for (const throws of [false, true]) {
    const f = await fixture({ publicProvider: true });
    const resolve = f.provider.getMockImplementation();
    assert(resolve);
    f.provider.mockImplementation((routing, context) => {
      const result = resolve(routing, context);
      const pages = (f.service as unknown as { pages: Map<string, unknown> }).pages;
      pages.delete(f.pageId);
      if (throws) throw new Error('PRIVATE provider details');
      return result;
    });
    const allocate = vi.spyOn(f.gate, 'generateReviewedApproval');
    await expect(
      f.service.applicationReview(f.sessionId, operator, reviewBody(f))
    ).rejects.not.toThrow('PRIVATE');
    expect(allocate).not.toHaveBeenCalled();
  }
});

it('holds public creation admission while a cancelled source read drains', async () => {
  const f = await fixture({ publicProvider: true });
  let started!: () => void;
  let finish!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const drain = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.collect.mockImplementationOnce(async () => {
    started();
    await drain;
    return { application: f.owner.read(), document: 'fixed-document' };
  });
  const creation = f.service.applicationReview(f.sessionId, operator, reviewBody(f));
  const refused = expect(creation).rejects.toThrow();
  await reading;
  try {
    f.service.authority.takeover(f.sessionId);
    expect(f.service.authority.get(f.sessionId)?.view().busy).toBe(true);
  } finally {
    finish();
  }
  await refused;
  expect(f.service.authority.get(f.sessionId)?.view().busy).toBe(false);
  expect(f.owner.submissionCount()).toBe(0);
  expect(f.service.authority.get(f.sessionId)?.operation('public-submit')).toBeUndefined();
});

it('bounds inaccessible pending reviews through the existing approval quota', async () => {
  const f = await fixture({ publicProvider: true, maxTokens: 2 });
  await f.service.applicationReview(f.sessionId, operator, reviewBody(f));
  await f.service.applicationReview(f.sessionId, operator, reviewBody(f));
  await expect(
    f.service.applicationReview(f.sessionId, operator, reviewBody(f))
  ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', details: { maxTokens: 2 } });
  expect(f.owner.submissionCount()).toBe(0);
  expect(f.service.authority.get(f.sessionId)?.operation('public-submit')).toBeUndefined();
});

it('detaches the complete public request before application authorization callbacks', async () => {
  const f = await fixture({ publicProvider: true });
  const body = reviewBody(f);
  const expectedSource = structuredClone(body.source);
  f.onAuthorize(() => {
    body.pageId = 'mutated-page';
    body.source.ownerId = 'mutated-source';
    body.request.operationId = 'mutated-operation';
  });
  const view = await f.service.applicationReview(f.sessionId, operator, body);
  expect(view.status).toBe('pending');
  expect(f.provider).toHaveBeenCalledWith(
    expect.objectContaining({
      identity: expect.objectContaining({ pageId: f.pageId }),
      source: expectedSource,
      application: expect.objectContaining({ operationId: 'public-submit' }),
    }),
    expect.objectContaining({ nativeForm: expect.any(Object) })
  );
  expect(f.owner.submissionCount()).toBe(0);
});

it('refuses review disclosure when the final application callback revokes evidence permission', async () => {
  const f = await fixture({ publicProvider: true });
  let generated = false;
  const composition = f.service as unknown as {
    prepareBoundEvidenceReview: (
      ...args: unknown[]
    ) => import('@agentbrowser/control').PreparedEvidenceReview;
  };
  const prepare = composition.prepareBoundEvidenceReview.bind(f.service);
  vi.spyOn(composition, 'prepareBoundEvidenceReview').mockImplementation((...args) => {
    const prepared = prepare(...args);
    return {
      ...prepared,
      async generate(signal) {
        const result = await prepared.generate(signal);
        generated = true;
        return result;
      },
    };
  });
  f.onAuthorize(() => {
    if (generated) f.revoke();
  });
  await expect(f.service.applicationReview(f.sessionId, operator, reviewBody(f))).rejects.toThrow();
  expect(generated).toBe(true);
  expect(f.owner.submissionCount()).toBe(0);
  expect(f.service.authority.get(f.sessionId)?.operation('public-submit')).toBeUndefined();
});

// The native reader owns lifetime; the source owns evidence qualification and permission.
function captureForm() {
  return {
    url: 'https://example.test/apply',
    documentId: 'document',
    form: { nodeId: 'document:1', id: 'form', name: '', action: '', method: 'post' as const },
    controls: [
      {
        nodeId: 'document:2',
        blockId: null,
        id: 'name',
        name: 'name',
        tag: 'input' as const,
        type: 'text',
        value: 'Synthetic Person',
        valueRedacted: false,
        disabled: false,
        required: true,
        visible: true,
      },
    ],
  };
}

it('gives each public review phase a frozen scoped reader without eager collection', async () => {
  const f = await fixture({ publicProvider: true });
  const resolve = f.provider.getMockImplementation();
  assert(resolve);
  const contexts: ServiceEvidenceReviewContext[] = [];
  let collections = 0;
  f.raw.captureNativeForm = vi.fn(async () => captureForm());
  f.provider.mockImplementation((routing, context) => {
    assert(context, 'Scoped native context must be supplied');
    expect(Object.keys(context)).toEqual(['nativeForm']);
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.nativeForm)).toBe(true);
    expect(Object.isFrozen(context.nativeForm.identity)).toBe(true);
    expect(context.nativeForm.identity).toEqual({
      sessionId: routing.identity.sessionId,
      pageId: routing.identity.pageId,
      sessionIncarnation: routing.identity.sessionIncarnation,
    });
    expect(f.raw.captureNativeForm).toHaveBeenCalledTimes(collections);
    contexts.push(context);
    const configured = resolve(routing, context);
    assert(configured);
    return {
      ...configured,
      source: {
        ...configured.source,
        async collect(signal) {
          // This runs after the provider has returned, still within the same admission.
          collections++;
          const native = await context.nativeForm.read(signal);
          return { application: f.owner.read(), document: native.documentId };
        },
      },
    };
  });
  const view = await f.service.applicationReview(f.sessionId, operator, reviewBody(f));
  await f.run(() => f.service.getApproval(f.sessionId, view.tokenId));
  await f.approve(view.tokenId);
  await f.service.applicationExecute(f.sessionId, operator, {
    ...reviewBody(f).request,
    approvalToken: view.tokenId,
  });
  expect(contexts).toHaveLength(4);
  expect(new Set(contexts.map((c) => c.nativeForm)).size).toBe(4);
  expect(f.owner.submissionCount()).toBe(1);
  for (const context of contexts) {
    await expect(f.run(() => context.nativeForm.read())).rejects.toThrow();
    await expect(context.nativeForm.read()).rejects.toThrow();
  }
  expect(f.raw.captureNativeForm).toHaveBeenCalledTimes(collections);
});

it.each(['collect', 'selection'] as const)(
  'drains cancelled native work started during provider %s before another writer',
  async (phase) => {
    const f = await fixture({ publicProvider: true });
    const resolve = f.provider.getMockImplementation();
    assert(resolve);
    let started!: () => void;
    let finish!: () => void;
    const reading = new Promise<void>((r) => {
      started = r;
    });
    const drain = new Promise<void>((r) => {
      finish = r;
    });
    const cancellation = new AbortController();
    let captureSignal: AbortSignal | undefined;
    let pending: Promise<unknown> | undefined;
    f.raw.captureNativeForm = vi.fn(async (options) => {
      captureSignal = options?.signal;
      started();
      await drain;
      return captureForm();
    });
    f.provider.mockImplementation((routing, context) => {
      assert(context, 'Scoped native context must be supplied');
      const configured = resolve(routing, context);
      assert(configured);
      if (phase === 'selection') {
        pending = context.nativeForm.read(cancellation.signal);
        void pending.catch(() => {});
        // Refusal must still drain the host read started before source resolution.
        return undefined;
      }
      return {
        ...configured,
        source: {
          ...configured.source,
          async collect(signal) {
            return await context.nativeForm.read(AbortSignal.any([signal, cancellation.signal]));
          },
        },
      };
    });
    const creation = f.service.applicationReview(f.sessionId, operator, reviewBody(f));
    const refused = expect(creation).rejects.toThrow();
    // Race prevents a missing context from leaving this failing-first test hung.
    await Promise.race([reading, refused]);
    try {
      expect(f.raw.captureNativeForm).toHaveBeenCalledOnce();
      f.service.authority.takeover(f.sessionId);
      cancellation.abort();
      expect(captureSignal?.aborted).toBe(true);
      await expect(f.run(async () => true)).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    } finally {
      finish();
    }
    await refused;
    if (pending) await expect(pending).rejects.toThrow();
    await expect
      .poll(async () => {
        try {
          return await f.run(async () => true);
        } catch {
          return false;
        }
      })
      .toBe(true);
    expect(f.owner.submissionCount()).toBe(0);
  }
);

it.each(['binding', 'page', 'permission', 'throw-after-page'] as const)(
  'refuses provider-native evidence on a %s mutation attempt during capture',
  async (change) => {
    const f = await fixture({ publicProvider: true });
    const resolve = f.provider.getMockImplementation();
    assert(resolve);
    let bindingRefusal: unknown;
    f.raw.captureNativeForm = vi.fn(async () => {
      if (change === 'binding') {
        try {
          f.service.applicationBind(f.sessionId, operator, {
            adapter: f.owner.adapter.id,
            resource: 'consent',
          });
        } catch (error) {
          bindingRefusal = error;
          throw error;
        }
      } else if (change === 'permission') f.revoke();
      else {
        const pages = (f.service as unknown as { pages: Map<string, unknown> }).pages;
        pages.delete(f.pageId);
        if (change === 'throw-after-page') throw new Error('PRIVATE capture detail');
      }
      return captureForm();
    });
    f.provider.mockImplementation((routing, context) => {
      const configured = resolve(routing, context);
      assert(configured);
      return {
        ...configured,
        source: {
          ...configured.source,
          async collect(signal) {
            return await context.nativeForm.read(signal);
          },
        },
      };
    });
    const allocate = vi.spyOn(f.gate, 'generateReviewedApproval');
    await expect(
      f.service.applicationReview(f.sessionId, operator, reviewBody(f))
    ).rejects.not.toThrow('PRIVATE');
    expect(f.raw.captureNativeForm).toHaveBeenCalledOnce();
    if (change === 'binding') expect(bindingRefusal).toMatchObject({ code: 'SESSION_BUSY' });
    expect(allocate).not.toHaveBeenCalled();
    expect(f.owner.submissionCount()).toBe(0);
    expect(f.service.authority.get(f.sessionId)?.operation('public-submit')).toBeUndefined();
  }
);

it.each(['get', 'approve', 'deny'] as const)(
  'refuses stored application %s before invoking evidence provider after access revocation',
  async (operation) => {
    const f = await fixture();
    const token = await f.generate();
    f.provider.mockClear();
    f.collect.mockClear();
    f.denyApplication();
    const access = () =>
      operation === 'get'
        ? f.service.getApproval(f.sessionId, token.tokenId)
        : f.service.decideApproval(f.sessionId, token.tokenId, operation);
    await expect(f.run(access)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.owner.submissionCount()).toBe(0);
  }
);

it.each(['get', 'approve'] as const)(
  'refuses application %s if provider revokes access during resolution',
  async (operation) => {
    const f = await fixture();
    const token = await f.generate();
    const provider = f.provider.getMockImplementation();
    assert(provider);
    f.provider.mockImplementation((...args) => {
      const result = provider(...args);
      f.denyApplication();
      return result;
    });
    f.collect.mockClear();
    await expect(
      f.run(() =>
        operation === 'get'
          ? f.service.getApproval(f.sessionId, token.tokenId)
          : f.service.decideApproval(f.sessionId, token.tokenId, 'approve')
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.collect).not.toHaveBeenCalled();
    expect(f.owner.submissionCount()).toBe(0);
  }
);

for (const mode of ['generate', 'get', 'approve', 'deny'] as const) {
  it(`captures ${mode} disclosure for the original publisher without extra effects or reads`, async () => {
    const f = await fixture({ publicProvider: true });
    const token =
      mode === 'generate'
        ? undefined
        : await f.service.applicationReview(f.sessionId, operator, reviewBody(f));
    const reads = f.collect.mock.calls.length;
    const sent = vi.fn();
    let retained!: () => void;
    await f.service.authority.run(
      f.sessionId,
      operator,
      { id: 'review-output', fingerprint: 'review-output' },
      async () => {
        const output =
          mode === 'generate'
            ? await f.service.prepareApplicationReviewInScope(f.sessionId, reviewBody(f))
            : await f.service.prepareApprovalDisclosureInScope(
                f.sessionId,
                token!.tokenId,
                mode === 'get' ? undefined : mode
              );
        retained = output.assertCurrent;
        return output;
      },
      undefined,
      {
        timeoutMs: 1000,
        publish: async (output) => {
          expect(f.service.authority.get(f.sessionId)?.operation('review-output')?.status).toBe(
            'completed'
          );
          expect(f.service.authority.get(f.sessionId)?.view().busy).toBe(true);
          output.assertCurrent();
          await Promise.resolve();
          output.assertCurrent();
          expect(Object.isFrozen(output.view)).toBe(true);
          expect(output.view.status).toBe(
            mode === 'approve' ? 'approved' : mode === 'deny' ? 'denied' : 'pending'
          );
          sent(output.view);
        },
      }
    );
    expect(sent).toHaveBeenCalledOnce();
    expect(retained).toThrow();
    expect(f.collect).toHaveBeenCalledTimes(reads + (mode === 'generate' ? 1 : 0));
    expect(f.raw.captureNativeForm).not.toHaveBeenCalled();
    expect(f.owner.read().version).toBe(2);
    expect(f.service.authority.get(f.sessionId)?.operation('submit-once')).toBeUndefined();
    await f.service.authority.run(f.sessionId, operator, {}, async () => undefined, undefined, {
      timeoutMs: 1000,
      publish: () => expect(retained).toThrow(),
    });
  });

  for (const changed of ['application', 'source', 'page', 'secret'] as const) {
    it(`suppresses delayed ${mode} disclosure after ${changed} changes`, async () => {
      const f = await fixture({ publicProvider: true });
      const token =
        mode === 'generate'
          ? undefined
          : await f.service.applicationReview(f.sessionId, operator, reviewBody(f));
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const sent = vi.fn();
      const result = f.service.authority
        .run(
          f.sessionId,
          operator,
          { id: 'review-output', fingerprint: 'review-output' },
          () =>
            mode === 'generate'
              ? f.service.prepareApplicationReviewInScope(f.sessionId, reviewBody(f))
              : f.service.prepareApprovalDisclosureInScope(
                  f.sessionId,
                  token!.tokenId,
                  mode === 'get' ? undefined : mode
                ),
          undefined,
          {
            timeoutMs: 1000,
            publish: async (output) => {
              entered.resolve();
              await release.promise;
              output.assertCurrent();
              sent(output.view);
            },
          }
        )
        .catch((error) => error);
      await Promise.race([entered.promise, result]);
      if (changed === 'application') f.denyApplication();
      if (changed === 'source') f.revoke();
      if (changed === 'page') {
        const pages = (f.service as unknown as { pages: Map<string, object> }).pages;
        pages.set(f.pageId, { ...pages.get(f.pageId) });
      }
      if (changed === 'secret') {
        const policy = new SecretManager({ 'vault://new-policy': 'Synthetic Person' });
        vi.spyOn(f.secrets, 'redactUntrusted').mockImplementation((value) =>
          policy.redactUntrusted(value)
        );
      }
      release.resolve();
      expect(await result).toBeInstanceOf(Error);
      expect(sent).not.toHaveBeenCalled();
      expect(f.service.authority.get(f.sessionId)?.operation('review-output')?.status).toBe(
        'completed'
      );
      expect(f.service.authority.get(f.sessionId)?.view().busy).toBe(false);
      expect(f.owner.read().version).toBe(2);
    });
  }
}

for (const mutation of ['source-regrant', 'page-replacement'] as const) {
  it(`refuses ${mutation} during the terminal publication permission callback`, async () => {
    const f = await fixture({ publicProvider: true });
    let checks = 0;
    const sent = vi.fn();
    await expect(
      f.service.authority.run(
        f.sessionId,
        operator,
        { id: 'terminal-revocation', fingerprint: mutation },
        () => f.service.prepareApplicationReviewInScope(f.sessionId, reviewBody(f)),
        undefined,
        {
          timeoutMs: 1000,
          publish: (output) => {
            // Arm only during publication, after every execution/capture check.
            f.onGeneration(() => {
              if (++checks !== 2) return;
              if (mutation === 'source-regrant') {
                f.revoke();
                f.regrant();
              } else {
                const pages = (f.service as unknown as { pages: Map<string, object> }).pages;
                pages.set(f.pageId, { ...pages.get(f.pageId) });
              }
            });
            output.assertCurrent();
            sent(output.view);
          },
        }
      )
    ).rejects.toThrow();
    expect(checks).toBe(2);
    expect(sent).not.toHaveBeenCalled();
    expect(f.collect).toHaveBeenCalledOnce();
    expect(f.owner.submissionCount()).toBe(0);
    expect(f.service.authority.get(f.sessionId)?.operation('terminal-revocation')?.status).toBe(
      'completed'
    );
  });
}

it('keeps finalized approval facts while a timed-out publisher cannot send its retained view', async () => {
  const f = await fixture({ publicProvider: true });
  const token = await f.service.applicationReview(f.sessionId, operator, reviewBody(f));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const sent = vi.fn();
  const result = f.service.authority
    .run(
      f.sessionId,
      operator,
      { id: 'decide-output', fingerprint: 'decide-output' },
      () => f.service.prepareApprovalDisclosureInScope(f.sessionId, token.tokenId, 'approve'),
      undefined,
      {
        timeoutMs: 20,
        publish: async (output) => {
          entered.resolve();
          await release.promise;
          try {
            output.assertCurrent();
            sent();
          } finally {
            late.resolve();
          }
        },
      }
    )
    .catch((error) => error);
  await Promise.race([entered.promise, result]);
  expect(await result).toBeInstanceOf(Error);
  expect(f.service.authority.get(f.sessionId)?.operation('decide-output')?.status).toBe(
    'completed'
  );
  expect(await f.run(() => f.service.getApproval(f.sessionId, token.tokenId))).toMatchObject({
    status: 'approved',
  });
  release.resolve();
  await late.promise;
  expect(sent).not.toHaveBeenCalled();
  expect(f.owner.read().version).toBe(2);
});

describe('durable reviewed submission (T5 J-d, real journal store)', () => {
  it('generates, approves and executes once, journaled', async () => {
    const base = mkdtempSync(join(realpathSync(tmpdir()), 'consent-durable-'));
    try {
      mkdirSync(join(base, 'store'), { mode: 0o700 });
      mkdirSync(join(base, 'anchor'), { mode: 0o700 });
      writeFileSync(join(base, 'key'), `key-1:${'ab'.repeat(32)}\n`, { mode: 0o600 });
      const config = await journalConfigFromEnvironment({
        AGENTBROWSER_JOURNAL_DIR: join(base, 'store'),
        AGENTBROWSER_JOURNAL_ANCHOR_DIR: join(base, 'anchor'),
        AGENTBROWSER_JOURNAL_KEY_FILE: join(base, 'key'),
        AGENTBROWSER_JOURNAL_RESTORE_GENERATION: 'generation-1',
        AGENTBROWSER_JOURNAL_ACCEPT_UNTIL: '2099-01-01T00:00:00Z',
        AGENTBROWSER_JOURNAL_INITIALIZE: '1',
      });
      if (!config) throw new Error('expected configuration');
      const opened = await openServiceJournal(config);
      try {
        const f = await fixture({ journal: opened.journal });
        const token = await f.generate();
        expect(token.status).toBe('pending');
        expect(
          (token.action.parameters as { action: Record<string, unknown> }).action
        ).toMatchObject({ executionRequirement: 'durable' });
        await f.approve(token.tokenId);
        await expect(f.execute(token.tokenId)).resolves.toMatchObject({ status: 'committed' });
        expect(f.owner.submissionCount()).toBe(1);
        const database = new DatabaseSync(join(base, 'store', 'journal.sqlite'), {
          readOnly: true,
        });
        try {
          const row = database.prepare('SELECT count(*) AS n FROM journal_record').get() as {
            n: number;
          };
          expect(Number(row.n)).toBe(1);
        } finally {
          database.close();
        }
      } finally {
        await opened.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);
});

it('the internal submission review refuses durable without an open journal (J-d)', async () => {
  const f = await fixture();
  await expect(
    f.run(async () =>
      f.service.prepareApplicationSubmissionReviewInScope(
        f.sessionId,
        f.pageId,
        { ...f.request, executionRequirement: 'durable' },
        f.source()
      )
    )
  ).rejects.toMatchObject({ code: 'CONTROL_REQUIRED' });
  expect(f.collect).not.toHaveBeenCalled();
});

it.each([
  ['another operation', { namespace: 'agentbrowser', operationId: 'another-op' }],
  ['another namespace', { namespace: 'elsewhere', operationId: 'closed-op' }],
  ['no link', undefined],
] as const)(
  'refuses an execute whose supersedes link differs from the consented one (%s) with no effect (J3c part 2)',
  async (_name, other) => {
    const f = await fixture({ publicProvider: true });
    const link = { namespace: 'agentbrowser', operationId: 'closed-op' };
    const body = reviewBody(f, 'continuation-submit');
    const review = await f.service.applicationReview(f.sessionId, operator, {
      ...body,
      request: { ...body.request, supersedes: link },
    });
    // Approval resolves the gate-owned action back through the service's reconstruction, which
    // must re-add the link or the action would no longer match.
    await f.approve(review.tokenId);
    await expect(
      f.service.applicationExecute(f.sessionId, operator, {
        ...body.request,
        ...(other ? { supersedes: other } : {}),
        approvalToken: review.tokenId,
      })
    ).rejects.toMatchObject({ code: 'CONTROL_REQUIRED' });
    expect(f.owner.submissionCount()).toBe(0);
    // The link is not identity: the refusal is final for this operation ID, so a retry (even
    // with the consented link) replays that failure — it never executes.
    await expect(
      f.service.applicationExecute(f.sessionId, operator, {
        ...body.request,
        supersedes: link,
        approvalToken: review.tokenId,
      })
    ).resolves.toMatchObject({ replay: true, operation: { status: 'failed', dispatched: false } });
    expect(f.owner.submissionCount()).toBe(0);
  }
);

it('commits an execute carrying exactly the consented supersedes link (J3c part 2)', async () => {
  const f = await fixture({ publicProvider: true });
  const link = { namespace: 'agentbrowser', operationId: 'closed-op' };
  const body = reviewBody(f, 'continuation-submit');
  const review = await f.service.applicationReview(f.sessionId, operator, {
    ...body,
    request: { ...body.request, supersedes: link },
  });
  expect(review.status).toBe('pending');
  await f.approve(review.tokenId);
  await expect(
    f.service.applicationExecute(f.sessionId, operator, {
      ...body.request,
      supersedes: link,
      approvalToken: review.tokenId,
    })
  ).resolves.toMatchObject({ status: 'committed' });
  expect(f.owner.submissionCount()).toBe(1);
});
