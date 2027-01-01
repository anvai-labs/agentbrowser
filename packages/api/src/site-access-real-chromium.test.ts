/** ADR-036, `local` profile: what an agent has to ask for on a site, in a real browser. */
import { writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { SecretManager } from '@agentbrowser/core';
import { CedarAuthorizer } from '@agentbrowser/policy-engine';
import type { ActionRequest, SessionRequest } from '@agentbrowser/protocol';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { OPERATOR, refused, useLocalProfile } from './test-support/local-profile.js';

const { local, serve } = useLocalProfile();

/** Everything one page needs, and a count of what arrived. */
async function site() {
  const seen: string[] = [];
  const { url } = await serve((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.url === '/report.txt') return void response.end('numbers');
    if (request.url === '/tool.sh') return void response.end('#!/bin/sh\necho hello');
    if (request.url?.startsWith('/to?'))
      return void response.writeHead(302, { location: request.url.slice(4) }).end();
    if (request.url === '/setup')
      return void response
        .writeHead(200, { 'content-disposition': 'attachment; filename="setup.sh"' })
        .end('#!/bin/sh');
    if (request.url === '/offered')
      return void response
        .writeHead(200, { 'content-disposition': 'attachment; filename="offered.txt"' })
        .end('offered');
    response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=secret-cookie' });
    response.end(`<title>site</title><p>Secret word</p><input type=password aria-label=Password>
      <input type=file aria-label=File onchange="fetch('/got/' + this.files[0].name, { method: 'POST' })">
      <button aria-label=Go onclick="fetch('/pressed', { method: 'POST' })">Go</button>
      <input aria-label=Note autofocus oninput="fetch('/note/' + this.value, { method: 'POST' });
        const away = location.search.slice(1); for (const t = Date.now(); away && Date.now() < t + 30; );
        if (away && this.value.length === 3) location = away">
      <a href="data:text/plain,made" download="made.txt" aria-label=Made>Made</a>
      <a href="/setup" aria-label=Installer>Installer</a>
      <a href="/offered" aria-label=Offer>Offer</a>`);
  });
  return { seen, url };
}

/** Runs it, answers the question it raises, and runs it again. Returns what was asked. */
async function asks<T>(run: () => Promise<T>): Promise<[facts: string, result: T]> {
  const { code, details } = await refused(run());
  expect(code).toBe('APPROVAL_REQUIRED');
  const { request } = await local.operator.grants.decide(details?.requestId ?? '', {
    decision: 'approve',
  });
  return [request.summary.facts, await run()];
}

async function open(url: string, options: SessionRequest = {}) {
  const { sessionId } = await local.agent.sessions.create(options);
  const [, { pageId }] = await asks(() => local.agent.sessions.createPage(sessionId, { url }));
  const ref = async (role: string) => {
    const { elements } = await local.agent.sessions.observe(sessionId, pageId, {
      include: ['fileInputs'],
    });
    return (
      elements.find((element) => role === element.name || role === element.role)?.ref ?? 'missing'
    );
  };
  const act = async (action: string, target?: string | object, more: object = {}) =>
    local.agent.sessions.executeAction(sessionId, pageId, {
      action,
      ...(target
        ? { target: typeof target === 'string' ? { ref: await ref(target) } : target }
        : {}),
      ...more,
    } as ActionRequest);
  const batch = (steps: object[]) =>
    local.agent.sessions.executeAction(sessionId, pageId, { steps } as never);
  return { sessionId, pageId, act, batch, ref };
}

it('asks once per site for files going out and coming in, and for each program', async () => {
  const { url, seen } = await site();
  await writeFile(join(local.dir, 'report.pdf'), 'x');
  const { sessionId, pageId, act } = await open(url, { policy: { allowDownloads: true } });

  const attach = () => act('upload', 'fileinput', { paths: [join(local.dir, 'report.pdf')] });
  const [upload] = await asks(attach);
  expect(upload).toContain(`attach files to pages of ${url}: now report.pdf`);
  await expect.poll(() => seen).toContain('POST /got/report.pdf');
  await attach();

  const get = (path: string) =>
    local.agent.sessions.download(sessionId, pageId, { url: url + path });
  expect((await refused(get('/report.txt'))).code).toBe('APPROVAL_REQUIRED');
  expect(seen).not.toContain('GET /report.txt');
  const [download] = await asks(() => get('/report.txt'));
  expect(download).toBe(`download files from ${url}`);
  await get('/report.txt');

  const [program] = await asks(() => get('/tool.sh'));
  expect(program).toContain('keep a downloaded program');
  // Each copy that is kept needs its own answer.
  expect((await refused(get('/tool.sh'))).code).toBe('APPROVAL_REQUIRED');
}, 60_000);

type Opened = Awaited<ReturnType<typeof open>>;
const SIGNED_IN = {
  cookies: [{ name: 'given', value: 'secret-given', domain: 'localhost', path: '/' }],
};
const pressed = (seen: string[]) => seen.filter((line) => line === 'POST /pressed').length;

it('asks where a file really comes from', async () => {
  const [a, b] = [await site(), await site()];
  const { sessionId, pageId, act } = await open(a.url, { policy: { allowDownloads: true } });
  const sessions = local.agent.sessions;
  const go = (url: string) => sessions.navigate(sessionId, pageId, { url });
  const get = (url: string, filename?: string) =>
    sessions.download(sessionId, pageId, { url, ...(filename ? { filename } : {}) });
  await asks(() => get(`${a.url}/report.txt`));
  await asks(() => go(b.url));
  // A redirect leads to a site that nobody allowed.
  const [redirected] = await asks(() => get(`${a.url}/to?${b.url}/report.txt`));
  expect(redirected).toBe(`download files from ${b.url}`);

  const c = await site();
  await asks(() => go(c.url));
  await act('click', 'Offer').catch(() => undefined);
  await expect
    .poll(async () => JSON.stringify(await sessions.events(sessionId)))
    .toContain('download.finished');
  await go(a.url);
  const [caught] = await asks(() => sessions.collectDownload(sessionId, pageId, 'offered.txt'));
  expect(caught).toBe(`download files from ${c.url}`);

  // Neither the agent nor the website can rename a program into something else.
  expect((await refused(get(`${a.url}/tool.bat`, 'notes.txt'))).code).toBe('APPROVAL_REQUIRED');
}, 60_000);

it('asks before it hands over a program that the browser caught', async () => {
  const { url } = await site();
  const { sessionId, pageId, act } = await open(url, { policy: { allowDownloads: true } });
  const catchOne = async (times: number) => {
    await act('click', 'Installer').catch(() => undefined);
    await expect
      .poll(async () => {
        const all = JSON.stringify(await local.agent.sessions.events(sessionId));
        return all.split('download.finished').length - 1;
      })
      .toBe(times);
  };
  const collect = () => local.agent.sessions.collectDownload(sessionId, pageId, 'setup.sh');
  await catchOne(1);
  expect((await refused(collect())).code).toBe('APPROVAL_REQUIRED');
  const [first] = await local.operator.grants.requests().then((all) => all.slice(-1));
  await local.operator.grants.decide(first?.id ?? '', { decision: 'approve' });
  const program = await refused(collect());
  expect(program.code).toBe('APPROVAL_REQUIRED');
  await local.operator.grants.decide(program.details?.requestId ?? '', { decision: 'approve' });
  await catchOne(2);
  await collect();
}, 60_000);

it.each<[string, (page: Opened) => Promise<unknown>]>([
  [
    'a field found by its text',
    ({ act }) => act('fill', { nearText: 'Secret word' }, { value: 'x' }),
  ],
  [
    'keys without a target',
    async ({ act }) => {
      await act('click', 'Password');
      await act('press', undefined, { key: 'x' });
    },
  ],
  [
    'key codes',
    async ({ act }) => {
      await act('click', 'Password');
      await act('press', undefined, { key: 'KeyX' });
    },
  ],
  [
    'a batch step that names its action the old way',
    async ({ batch, ref }) =>
      batch([{ type: 'fill', target: { ref: await ref('Password') }, value: 'x' }]),
  ],
  ['text marked sensitive', ({ act }) => act('fill', 'Note', { value: 'x', sensitive: true })],
])(
  'notices a possible sign-in through %s',
  async (_name, signIn) => {
    const { url, seen } = await site();
    const page = await open(url);
    await page.act('fill', 'Note', { value: 'not a secret' });
    await page.act('click', 'Go');
    await signIn(page);
    expect((await refused(page.act('click', 'Go'))).code).toBe('APPROVAL_REQUIRED');
    await expect.poll(() => pressed(seen)).toBe(1);
  },
  60_000
);

it('an approval for files does not cover other actions', async () => {
  const { url, seen } = await site();
  const { act } = await open(url, SIGNED_IN);
  const paths = [join(local.dir, 'x.txt')];
  await writeFile(paths[0] ?? '', 'x');
  await asks(() => act('upload', 'File', { paths }));
  expect((await refused(act('click', 'Go', { paths }))).code).not.toBe('reached');
  expect(pressed(seen)).toBe(0);
}, 60_000);

it('asks about files in a batch step that names its action the old way', async () => {
  const { url } = await site();
  const { batch, ref } = await open(url);
  const paths = [join(local.dir, 'x.txt')];
  await writeFile(paths[0] ?? '', 'x');
  const result = await batch([{ type: 'upload', target: { ref: await ref('File') }, paths }]).catch(
    (error) => error
  );
  expect(JSON.stringify(result)).toContain('The operator must approve');
}, 60_000);

it.each([
  ['typing', { action: 'typeText', value: 'abcdefgh', delay: 200 }],
  ['a key pressed again and again', { action: 'press', key: 'a', count: 20 }],
])(
  '%s does not go on in another site when the page itself goes there',
  async (_name, { action, ...input }) => {
    const [a, b] = [await site(), await site()];
    const { sessionId, pageId, act } = await open(b.url, SIGNED_IN);
    const go = (query: string) =>
      local.agent.sessions.navigate(sessionId, pageId, { url: `${a.url}/${query}` });
    await asks(() => go(''));
    await asks(() => act('typeText', undefined, { value: 'x' }));
    await go(`?${b.url}`);
    const { code } = await refused(act(action, undefined, input));
    // Keys without a pause can all be sent before the page is gone.
    if (action === 'typeText') expect(code).toBe('POLICY_DENIED');
    expect(b.seen.filter((line) => line.startsWith('POST /note'))).toEqual([]);
  },
  60_000
);

it('asks for the site whose page made the file, and only when there is one', async () => {
  const [a, b] = [await site(), await site()];
  const { sessionId, pageId, act } = await open(a.url, { policy: { allowDownloads: true } });
  const sessions = local.agent.sessions;
  const collect = (name: string) => sessions.collectDownload(sessionId, pageId, name);
  expect((await refused(collect('nothing.txt'))).code).toBe('NOT_FOUND');
  await asks(() => sessions.navigate(sessionId, pageId, { url: b.url }));
  await act('click', 'Made').catch(() => undefined);
  await expect
    .poll(async () => JSON.stringify(await sessions.events(sessionId)))
    .toContain('download.finished');
  await sessions.navigate(sessionId, pageId, { url: a.url });
  const [made] = await asks(() => collect('made.txt'));
  expect(made).toBe(`download files from ${b.url}`);
}, 60_000);

it('typing that began on one site does not go on in another', async () => {
  const [a, b] = [await site(), await site()];
  const { sessionId, pageId, act } = await open(b.url, SIGNED_IN);
  const go = (url: string) => local.agent.sessions.navigate(sessionId, pageId, { url });
  await asks(() => go(a.url));
  await asks(() => act('typeText', undefined, { value: 'x' }));
  const typing = act('typeText', undefined, { value: 'abcd', delay: 300 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  await go(b.url);
  await typing;
  expect(a.seen).toContain('POST /note/xabcd');
  expect(b.seen.filter((line) => line.startsWith('POST /note'))).toEqual([]);
}, 60_000);

it('asks before changes on a site where a password was typed', async () => {
  const { url, seen } = await site();
  const { act } = await open(url);
  await act('click', 'Go');
  await act('fill', 'Password', { value: 'hunter2' });
  const [facts] = await asks(() => act('click', 'Go'));
  expect(facts).toContain(`change things on ${url}`);
  await act('click', 'Go');
  await expect.poll(() => seen.filter((line) => line === 'POST /pressed').length).toBe(3);
}, 60_000);

it('asks before the agent reads cookies, and in sessions that were given some', async () => {
  const { url } = await site();
  const { sessionId, act } = await open(url, {
    cookies: [{ name: 'given', value: 'secret-given', domain: 'localhost', path: '/' }],
  });
  const [changes] = await asks(() => act('click', 'Go'));
  expect(changes).toContain('may be signed in');
  const read = () => local.agent.sessions.cookies(sessionId);
  const first = await refused(read());
  expect(JSON.stringify([first, await local.operator.grants.requests()])).not.toContain('secret-');
  const [facts, cookies] = await asks(read);
  expect(facts).toContain('localhost');
  expect(JSON.stringify(cookies)).toContain('secret-cookie');
}, 60_000);

it('asks for each new session with service workers, and keeps an approval that was not used', async () => {
  const create = (more: SessionRequest = {}) =>
    local.agent.sessions.create({ policy: { allowServiceWorkers: true }, ...more });
  const { details } = await refused(create());
  await local.operator.grants.decide(details?.requestId ?? '', { decision: 'approve' });
  const broken = { name: '__Secure-x', value: 'v', domain: 'localhost', path: '/', secure: false };
  expect((await refused(create({ cookies: [broken] }))).code).not.toBe('reached');
  await create();
  expect((await refused(create())).code).toBe('APPROVAL_REQUIRED');
}, 60_000);

it('asks in sessions that an agent made with a scope or in bounty mode too', async () => {
  for (const options of [
    { policy: { scope: { allowedHosts: ['example.com'] } } },
    { mode: 'bounty' as const, headless: true },
  ]) {
    const { sessionId } = await local.agent.sessions.create(options);
    expect((await refused(local.agent.sessions.cookies(sessionId))).code).toBe('APPROVAL_REQUIRED');
  }
}, 60_000);

it('heals a stale target without waiting for itself', async () => {
  const { url } = await site();
  const { sessionId, pageId, act } = await open(url);
  const sessions = local.agent.sessions;
  const find = async () => {
    const { elements } = await sessions.observe(sessionId, pageId, {});
    return elements.find(({ name }) => name === 'Go')?.ref ?? '';
  };
  const old = await find();
  await sessions.navigate(sessionId, pageId, { url });
  await find();
  expect(await act('click', { ref: old }, { remap: true })).toMatchObject({ remap: { from: old } });
}, 30_000);

it('asks after a stored secret went into an ordinary field', async () => {
  const secretManager = new SecretManager({ 'vault://one': 'a-stored-secret' });
  await local.start({ secretManager });
  const { url } = await site();
  const { sessionId, pageId, act } = await open(url);
  await act('click', 'Go');
  await local.agent.sessions.autofill(sessionId, pageId, {
    fields: [{ match: { label: 'Note' }, strategy: 'native-input', value: 'vault://one' }],
    policy: { settleMs: 0 },
  });
  expect((await refused(act('click', 'Go'))).code).toBe('APPROVAL_REQUIRED');
}, 60_000);

it.each([
  ['a rule of the operator', 'operator.cookies', 'reached'],
  ['the exported default', 'env.capability.default', 'APPROVAL_REQUIRED'],
])(
  'a policy file with %s',
  async (_name, ruleId, expected) => {
    const document = {
      version: 'agentbrowser-policy/v1' as const,
      baseline: 'agentbrowser:baseline/v1',
      unknownRisk: 'allow' as const,
      approvalRules: [],
      policies: [
        {
          key: `${ruleId}#1`,
          ruleId,
          cedar: `@rule("${ruleId}") permit(principal, action, resource);`,
        },
      ],
    };
    const authorizer = new CedarAuthorizer({ document, defaultTenant: 'local' });
    await local.start({ policy: { authorizer, version: 'v', limits: {} } });
    const { sessionId } = await local.agent.sessions.create(SIGNED_IN);
    expect((await refused(local.agent.sessions.cookies(sessionId))).code).toBe(expected);
  },
  60_000
);

it('lets the operator answer on the approvals page, one site at a time', async () => {
  const [a, b] = [await site(), await site()];
  const { sessionId, pageId, act } = await open(a.url, SIGNED_IN);
  const first = await refused(act('click', 'Go'));
  await asks(() => local.agent.sessions.navigate(sessionId, pageId, { url: b.url }));
  const second = await refused(act('click', 'Go'));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const { port } = local.app.server.address() as AddressInfo;
    await page.goto(`http://127.0.0.1:${port}/operator/approvals`);
    await page.getByLabel('Operator key').fill(OPERATOR);
    await page.getByRole('button', { name: 'Connect' }).click();
    const card = ({ details }: typeof first) => page.locator(`[data-id="${details?.requestId}"]`);
    await card(second).getByRole('button', { name: 'Allow for this session' }).click();
    await card(second).getByText('Allowed for this session', { exact: true }).waitFor();
    await act('click', 'Go');
    // Both are the same kind of use, so each button must take back the answer of its own site.
    await card(first).getByRole('button', { name: 'Allow for this session' }).click();
    await card(first).getByText('Allowed for this session', { exact: true }).waitFor();
    await card(second).getByRole('button', { name: 'Take back' }).click();
    await card(second).getByText('Ended').waitFor();
    expect((await refused(act('click', 'Go'))).code).toBe('APPROVAL_REQUIRED');
  } finally {
    await browser.close();
  }
}, 90_000);
