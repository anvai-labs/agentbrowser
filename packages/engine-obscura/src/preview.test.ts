import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type EgressFailure,
  type EgressProxy,
  EngineError,
  type EnginePage,
  type EngineSession,
  type EngineSessionOptions,
} from '@agentbrowser/engine';
import { expect, it, vi } from 'vitest';
import { requirePinned } from './pinned.js';
import { ObscuraPreviewEngine } from './preview.js';
import { explainedBy, readOnlySession } from './read-only.js';

const proxy = (failures: Record<string, EgressFailure> = {}): EgressProxy => ({
  server: 'http://127.0.0.1:1',
  username: 'u',
  password: 'p',
  greeting: 'http://greeting/',
  failureOf: (hostname, port) => failures[`${hostname}:${port}`],
  failureIn: () => undefined,
});

const notRead: Array<[string, EngineSessionOptions]> = [
  ['no window', { headless: false }],
  ['no cookies', { cookies: [{ name: 'a', value: 'b', domain: 'a.example', path: '/' }] as never }],
  ['no service workers', { allowServiceWorkers: true }],
  ['downloads no files', { downloadPolicy: { allow: true, maxBytes: 1 } }],
  ['user agent', { userAgent: 'x' }],
  ['not show all requests', { requestRecorder: () => {} }],
  ['each request', { requestPolicy: { checkRequest: async () => {} } as never }],
];

it.each(notRead)('starts nothing for a session that it cannot give: %s', async (why, asked) => {
  const engine = new ObscuraPreviewEngine('/no/such/program');
  await expect(engine.createSession({ ...asked, egressProxy: proxy() })).rejects.toMatchObject({
    code: 'ENGINE_UNSUPPORTED',
    message: expect.stringContaining(why),
  });
});

it('starts nothing without a gateway', async () => {
  const engine = new ObscuraPreviewEngine('/no/such/program');
  await expect(engine.createSession({})).rejects.toThrow('AGENTBROWSER_EGRESS_GATEWAY=on');
});

it('takes no name that would be looked up in PATH', () => {
  expect(() => new ObscuraPreviewEngine('obscura')).toThrow('absolute path');
});

it('runs no other program than the tested one', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'obscura-'));
  try {
    const program = join(folder, 'obscura');
    await writeFile(program, 'something else');
    await expect(new ObscuraPreviewEngine(program).check()).rejects.toThrow(
      /only version|no tested/
    );
    await expect(requirePinned(program, 'linux-x64')).rejects.toThrow('only version');
    await expect(requirePinned(program, 'plan9-x64')).rejects.toThrow('no tested Obscura');
  } finally {
    await rm(folder, { recursive: true });
  }
});

it('says what the proxy refused, also after a redirect', () => {
  const explain = explainedBy(
    proxy({
      'denied.example:80': { blocked: true, rule: 'a.rule' },
      'down.example:443': { blocked: false, reason: 'connection_refused' },
      '::1:8080': { blocked: true },
    })
  );
  const failed = (address: string) =>
    new Error(`page.goto: Protocol error (Page.navigate): Network error: ${address}: error\nlog`);
  const denied = { code: 'POLICY_DENIED', details: { reason: 'egress_policy', rule: 'a.rule' } };
  expect(explain(failed('http://denied.example/x'), 'http://ok.example/')).toMatchObject(denied);
  expect(explain(failed('nothing'), 'http://denied.example/')).toMatchObject(denied);
  expect(explain(failed('http://[::1]:8080/'), 'http://ok.example/')).toMatchObject({
    code: 'POLICY_DENIED',
  });
  expect(explain(failed('nothing'), 'https://down.example/')).toMatchObject({
    code: 'INTERNAL',
    details: { reason: 'connection_refused' },
  });
  expect(explain(failed('http://ok.example/'), 'http://ok.example/')).toBeUndefined();
  expect(explain('odd', 'not an address')).toBeUndefined();
});

it('passes on reading only, and nothing that an engine may add later', async () => {
  const page = {
    id: 'p',
    navigate: vi.fn(async () => {
      throw new EngineError('POLICY_DENIED', 'no', false, { rule: 'a.rule' });
    }),
    observe: vi.fn(async () => 'seen'),
    act: vi.fn(),
    screenshot: vi.fn(),
    pdf: vi.fn(),
    captureNativeForm: vi.fn(),
    prepareFetch: vi.fn(),
  } as unknown as EnginePage;
  const cookies = vi.fn();
  const session = readOnlySession(
    {
      id: 's',
      warnings: ['first'],
      newPage: async () => page,
      pages: async () => [page],
      cookies,
      addCookies: vi.fn(),
      addInitScript: vi.fn(),
      captureEvidenceState: vi.fn(),
    } as unknown as EngineSession,
    { warnings: ['second'], version: 'v1', close: async () => {} }
  );
  const limited = await session.newPage();
  expect((await session.pages())[0]).toBe(limited);
  expect(session.warnings).toEqual(['first', 'second']);
  expect(await limited.observe({ mode: 'interactive' })).toBe('seen');
  expect(await limited.navigate({ url: 'http://a.example/' })).toMatchObject({
    status: 'blocked',
    rule: 'a.rule',
  });
  for (const refused of [
    limited.act({ type: 'click' } as never),
    limited.screenshot({} as never),
    session.cookies(),
  ])
    await expect(refused).rejects.toMatchObject({ code: 'ENGINE_UNSUPPORTED' });
  expect(page.act).not.toHaveBeenCalled();
  expect(cookies).not.toHaveBeenCalled();
  for (const name of ['pdf', 'captureNativeForm', 'prepareFetch'])
    expect(limited).not.toHaveProperty(name);
  for (const name of ['addCookies', 'addInitScript', 'captureEvidenceState'])
    expect(session).not.toHaveProperty(name);
});
