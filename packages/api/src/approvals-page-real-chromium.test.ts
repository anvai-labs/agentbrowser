/** ADR-036: the operator decides in an ordinary browser. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type GrantRequest, GrantService } from '@agentbrowser/grants';
import type { FastifyInstance } from 'fastify';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AGENT, OPERATOR, startApprovalsServer } from './test-support/approvals-server.js';

let browser: Browser;
let page: Page;
let dir = '';
let app: FastifyInstance;
let base = '';
let sessionId = '';
let pageId = '';

const call = async (path: string, body?: object, method = body ? 'POST' : 'GET') => {
  const response = await fetch(`${base}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${AGENT}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
};
const press = (key: string) =>
  call(`/sessions/${sessionId}/pages/${pageId}/act`, { action: 'press', key });
const ask = async (key: string): Promise<string> => (await press(key)).body.error.details.requestId;
const card = (id: string) => page.locator(`[data-id="${id}"]`);

/** The page asks the server again every second. */
const eventually = (read: () => unknown) => expect.poll(read, { timeout: 10_000 });

beforeAll(async () => {
  browser = await chromium.launch();
}, 120_000);
afterAll(() => browser?.close());
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'approvals-page-'));
  ({ app, baseUrl: base } = await startApprovalsServer(dir));
  sessionId = (await call('/sessions', {})).body.sessionId;
  pageId = (await call(`/sessions/${sessionId}/pages`, {})).body.pageId;
  page = await browser.newPage();
  await page.goto(`${base}/operator/approvals`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await page?.close();
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

const connect = async (key = OPERATOR) => {
  await page.getByLabel('Operator key').fill(key);
  await page.getByRole('button', { name: 'Connect' }).click();
};

it('shows a question, allows it once, and denies another', async () => {
  const first = await ask('Enter');
  await connect();
  await eventually(() => card(first).textContent()).toContain('press');
  await card(first).getByRole('button', { name: 'Allow once' }).click();
  await eventually(() => card(first).textContent()).toContain('Allowed');
  expect((await press('Enter')).status).toBe(200);
  await eventually(() => card(first).textContent()).toContain('Ended');

  const second = await ask('Tab');
  await card(second).getByRole('button', { name: 'Deny' }).click();
  await eventually(() => card(second).textContent()).toContain('Denied');
  expect((await call(`/grant-requests/${second}`)).body.status).toBe('denied');
  // The key is in memory only.
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(await page.getByLabel('Operator key').inputValue()).toBe('');
}, 60_000);

it('takes an approval back', async () => {
  const id = await ask('Enter');
  await connect();
  await card(id).getByRole('button', { name: 'Allow once' }).click();
  await card(id).getByRole('button', { name: 'Take back' }).click();
  await eventually(() => card(id).textContent()).toContain('Ended');
  expect((await press('Enter')).status).toBe(403);
}, 60_000);

it('never moves a question away from under the pointer', async () => {
  const first = await ask('Enter');
  const second = await ask('Tab');
  await connect();
  await card(second).waitFor();
  const at = await card(second).boundingBox();
  await call(`/grant-requests/${first}`);
  await card(first).getByRole('button', { name: 'Deny' }).click();
  await eventually(() => card(first).textContent()).toContain('Denied');
  await ask('Escape');
  await eventually(() => page.locator('[data-id]').count()).toBe(3);
  expect(await card(second).boundingBox()).toEqual(at);
}, 60_000);

it('shows what a page wrote as text, labelled, and never as part of this page', async () => {
  const id = await ask('Enter');
  const real = GrantService.prototype.listRequests;
  vi.spyOn(GrantService.prototype, 'listRequests').mockImplementation(function (
    this: GrantService,
    tenant
  ) {
    return real.call(this, tenant).map(
      (request): GrantRequest => ({
        ...request,
        summary: { facts: 'click', pageText: '<img src=x onerror="document.title=1"><b>Safe</b>' },
      })
    );
  });
  await connect();
  await eventually(() => card(id).textContent()).toContain('<b>Safe</b>');
  expect(await card(id).textContent()).toContain('may be false');
  expect(await card(id).locator('img, b').count()).toBe(0);
}, 60_000);

it('refuses the key of an agent, and forgets keys', async () => {
  const id = await ask('Enter');
  await connect(AGENT);
  await eventually(() => page.getByRole('status').textContent()).toContain('operator key');
  expect(await page.getByRole('button', { name: 'Allow once' }).count()).toBe(0);
  await connect();
  await card(id).waitFor();
  await page.getByRole('button', { name: 'Forget key' }).click();
  expect(await page.locator('[data-id]').count()).toBe(0);
  const later: string[] = [];
  page.on('request', (request) => later.push(request.url()));
  await page.waitForTimeout(2500);
  expect(later).toEqual([]);
}, 60_000);

it('does not pass off old information as current', async () => {
  const id = await ask('Enter');
  await connect();
  await card(id).waitFor();
  const allow = card(id).getByRole('button', { name: 'Allow once' });
  const count = page.locator('#count');
  await page.route('**/v1/**', (route) => route.abort());
  await eventually(() => count.textContent()).toContain('Not up to date');
  expect(await allow.isDisabled()).toBe(true);
  expect(await page.title()).not.toContain('(1)');
  await page.unroute('**/v1/**');
  await eventually(() => count.textContent()).toContain('1 waiting');
  expect(await allow.isDisabled()).toBe(false);
  expect(await page.title()).toContain('(1)');

  await page.route('**/v1/**', (route) => route.fulfill({ status: 401, json: {} }));
  await eventually(() => page.locator('[data-id]').count()).toBe(0);
  expect(await page.getByRole('status').textContent()).toContain('not an operator key');
}, 60_000);

it('does not reopen an answered question when an older answer arrives late', async () => {
  const id = await ask('Enter');
  await connect();
  await card(id).waitFor();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let caught = false;
  await page.route('**/v1/grant-requests', async (route) => {
    if (caught) return route.continue();
    caught = true;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await eventually(() => caught).toBe(true);
  const seen = await page.evaluateHandle((wanted) => {
    const states: string[] = [];
    const root = document.querySelector(`[data-id="${wanted}"]`) as Element;
    new MutationObserver(() => states.push(root.className)).observe(root, { attributes: true });
    return states;
  }, id);
  await card(id).getByRole('button', { name: 'Allow once' }).click();
  await eventually(() => card(id).textContent()).toContain('Allowed');
  release();
  await page.waitForTimeout(1500);
  const states = await seen.jsonValue();
  expect(states.slice(states.indexOf('approved'))).not.toContain('pending');
}, 60_000);

it('reports a decision that failed until the next one', async () => {
  const id = await ask('Enter');
  await connect();
  await page.route('**/decision', (route) => route.abort());
  await card(id).getByRole('button', { name: 'Deny' }).click();
  const status = page.getByRole('status');
  await eventually(() => status.textContent()).toContain('may not have worked');
  await page.waitForTimeout(1500);
  expect(await status.textContent()).toContain('may not have worked');
  await page.unroute('**/decision');
  await card(id).getByRole('button', { name: 'Deny' }).click();
  await eventually(() => card(id).textContent()).toContain('Denied');
  expect(await status.textContent()).toBe('');
}, 60_000);

it('can take back an approval after a reload, and connects on a double click', async () => {
  const id = await ask('Enter');
  await connect();
  await card(id).getByRole('button', { name: 'Allow once' }).click();
  await eventually(() => card(id).textContent()).toContain('Allowed');
  await page.reload();
  await page.getByLabel('Operator key').fill(OPERATOR);
  await page.getByRole('button', { name: 'Connect' }).dblclick();
  await card(id).getByRole('button', { name: 'Take back' }).click();
  await eventually(() => card(id).textContent()).toContain('Ended');
}, 60_000);

it('works with a keyboard and a screen reader', async () => {
  const id = await ask('Enter');
  await connect();
  const question = page.getByRole('article', { name: /press/ });
  const allow = question.getByRole('button', { name: 'Allow once' });
  expect(await allow.getAttribute('aria-describedby')).toBe(`facts-${id}`);
  await allow.press('Enter');
  await eventually(() => card(id).textContent()).toContain('Allowed');
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('STRONG');
}, 60_000);

it('is served without caching or framing, and runs only its own script', async () => {
  const { headers } = await fetch(`${base}/operator/approvals`);
  expect(headers.get('cache-control')).toBe('no-store');
  expect(headers.get('referrer-policy')).toBe('no-referrer');
  const policy = headers.get('content-security-policy') ?? '';
  for (const rule of [
    "default-src 'none'",
    "script-src 'sha256-",
    "connect-src 'self'",
    "frame-ancestors 'none'",
  ])
    expect(policy).toContain(rule);
  expect(policy).not.toContain('unsafe');
});
