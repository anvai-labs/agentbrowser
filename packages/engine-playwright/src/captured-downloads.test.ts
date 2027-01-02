/** Files that pages download stay on disk, and one that grows too large is stopped on the way. */
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { bytesOf, type EngineEvent } from '@agentbrowser/engine';
import { chromium } from 'playwright';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PlaywrightChromiumEngine } from './index.js';

const MB = 1024 * 1024;
const PIECE = Buffer.alloc(MB, 7);
let site: Server;
let sent: Record<string, number>;
let engine: PlaywrightChromiumEngine;
let folder: string | undefined;

beforeEach(async () => {
  sent = {};
  // `/20/name` is a file of 20 MB that does not say how large it is.
  site = createServer(async (request, response) => {
    const [, size, name = ''] = /^\/(\d+)\/(.+)$/.exec(request.url ?? '') ?? [];
    if (size === undefined) {
      const links = ['/5/fine', '/3000/endless', '/8/a', '/8/b', '/8/c'].map(
        (path) => `<a href="${path}">${path}</a> <a href="${path}" target="_blank">new ${path}</a>`
      );
      response.setHeader('content-type', 'text/html').end(links.join(' '));
      return;
    }
    response.setMaxListeners(0);
    response.setHeader('content-disposition', `attachment; filename="${name}"`);
    sent[name] = 0;
    for (let piece = 0; piece < Number(size) && !response.destroyed; piece++) {
      sent[name]++;
      if (!response.write(PIECE))
        await new Promise<void>((resolve) => {
          response.once('drain', resolve);
          response.once('close', resolve);
        });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    response.end();
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const launch = vi.spyOn(chromium, 'launch');
  engine = new PlaywrightChromiumEngine();
  await engine.createSession({ headless: true }).then((session) => session.close());
  folder = launch.mock.calls[0]?.[0]?.downloadsPath;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await engine.close();
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
});

async function open(maxBytes: number) {
  const session = await engine.createSession({
    headless: true,
    downloadPolicy: { allow: true, maxBytes },
  });
  const page = await session.newPage();
  const events: EngineEvent[] = [];
  void (async () => {
    for await (const event of page.events()) events.push(event);
  })().catch(() => {});
  await page.navigate({ url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` });
  const click = async (name: string) => {
    const { elements } = await page.observe({ mode: 'interactive' });
    const ref = elements.find((element) => element.name === name)?.ref;
    await page.act({ type: 'click', target: { ref } });
  };
  const outcome = async (filename: string) =>
    vi.waitFor(
      () => {
        const last = events.findLast(
          ({ type, data }) => type !== 'download.created' && data?.filename === filename
        );
        if (!last) throw new Error(`no outcome for ${filename}`);
        return last.type;
      },
      { timeout: 20_000 }
    );
  return { session, page, click, outcome };
}

it('keeps a file on disk until it is given up', async () => {
  const { session, page, click, outcome } = await open(10 * MB);
  await click('/5/fine');
  expect(await outcome('fine')).toBe('download.finished');
  expect(session.findDownload?.(page.id, 'fine')).toMatchObject({ size: 5 * MB });
  const taken = await session.takeDownload?.(page.id, 'fine');
  expect(taken && Buffer.from(await bytesOf(taken.content)).equals(Buffer.alloc(5 * MB, 7))).toBe(
    true
  );
  await taken?.content.dispose();
  await expect(taken && bytesOf(taken.content)).rejects.toThrow();
}, 30_000);

it.each(['/3000/endless', 'new /3000/endless'])(
  'stops a file that grows too large: %s',
  async (link) => {
    const { click, outcome } = await open(10 * MB);
    await click(link);
    expect(await outcome('endless')).toBe('download.failed');
    expect(sent.endless).toBeLessThan(2500);
    // The session goes on.
    await click('/5/fine');
    expect(await outcome('fine')).toBe('download.finished');
  },
  40_000
);

it('applies the limit of each session to its own files', async () => {
  const small = await open(4 * MB);
  const large = await open(10 * MB);
  await Promise.all([small.click('/5/fine'), large.click('/8/a')]);
  expect(await small.outcome('fine')).toBe('download.failed');
  expect(await large.outcome('a')).toBe('download.finished');
}, 30_000);

it('gives up the oldest files of a session, whichever page they came from', async () => {
  const { session, page, click, outcome } = await open(10 * MB);
  for (const name of ['a', 'b', 'c']) {
    await click(`/8/${name}`);
    expect(await outcome(name)).toBe('download.finished');
  }
  expect(session.findDownload?.(page.id, 'a')).toBeUndefined();
  expect(session.findDownload?.(page.id, 'b')).toBeDefined();
  expect(session.findDownload?.(page.id, 'c')).toBeDefined();
}, 30_000);

it('goes by age, not by page', async () => {
  const session = await engine.createSession({
    headless: true,
    downloadPolicy: { allow: true, maxBytes: 10 * MB },
  });
  const [first, second] = [await session.newPage(), await session.newPage()];
  const url = (path: string) => `http://127.0.0.1:${(site.address() as AddressInfo).port}${path}`;
  for (const [page, name] of [
    [second, 'a'],
    [first, 'b'],
    [second, 'c'],
  ] as const) {
    await page.navigate({ url: url(`/8/${name}`) }).catch(() => {});
    await vi.waitFor(() => expect(session.findDownload?.(page.id, name)).toBeDefined(), 10_000);
  }
  expect(session.findDownload?.(second.id, 'a')).toBeUndefined();
  expect(session.findDownload?.(first.id, 'b')).toBeDefined();
}, 30_000);

it('leaves nothing behind', async () => {
  const { session, page, click, outcome } = await open(10 * MB);
  await click('/5/fine');
  await outcome('fine');
  expect(folder && dirname(folder)).toBeTruthy();
  expect(existsSync(folder ?? '')).toBe(true);
  await page.close();
  await session.close();
  await engine.close();
  expect(existsSync(folder ?? '')).toBe(false);
}, 30_000);
