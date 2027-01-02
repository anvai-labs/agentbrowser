/**
 * Files that pages download. The browser writes them to disk, and there they stay until the
 * service takes them, so their size costs no memory. Chromium is stopped as soon as a file
 * grows too large; the other browsers only tell when it is complete.
 */
import { mkdtempSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { contentOnDisk, EngineError, type FileContent } from '@agentbrowser/engine';
import type { Browser, CDPSession, Download, Page } from 'playwright';

export interface CapturedDownload {
  readonly downloadId: string;
  readonly filename: string;
  readonly source: string;
  readonly content: FileContent;
}

const MAX_HELD = 100;
const MIN_ROOM = 20 * 1024 * 1024;

const folders = new WeakMap<Browser, string>();
const removals = new Set<Promise<void>>();

/** Settles when the folders of all browsers that ended are deleted. */
export const downloadFoldersRemoved = async (): Promise<void> => void (await Promise.all(removals));

/** Launches Chromium with a private folder for its downloads, which is deleted after it. */
export async function launchWithDownloads(
  launch: (downloadsPath: string) => Promise<Browser>
): Promise<Browser> {
  // At once, so that launches keep their order.
  const folder = mkdtempSync(join(tmpdir(), 'agentbrowser-downloads-'));
  const remove = () => {
    const removal = rm(folder, { recursive: true, force: true })
      .catch(() => {})
      .finally(() => removals.delete(removal));
    removals.add(removal);
  };
  try {
    const browser = await launch(folder);
    folders.set(browser, folder);
    browser.on('disconnected', remove);
    if (!browser.isConnected()) remove();
    return browser;
  } catch (error) {
    remove();
    throw error;
  }
}

/** `arrived` orders the files of all pages. */
type Held = CapturedDownload & { readonly arrived: number };

/** All captured files of one session. */
export class CapturedDownloads {
  private readonly pages = new Map<string, Map<string, Held>>();
  /** Bytes so far of each file that is still coming, by the browser's own ID. */
  private readonly coming = new Map<string, number>();
  private readonly tooLarge = new Set<string>();
  private guarding: Promise<void> | undefined;
  private cdp: CDPSession | undefined;
  private closed = false;
  private arrivals = 0;

  constructor(private readonly policy: { readonly allow: boolean; readonly maxBytes: number }) {}

  addPage(pageId: string): void {
    this.pages.set(pageId, new Map());
  }

  removePage(pageId: string): void {
    const held = this.pages.get(pageId);
    this.pages.delete(pageId);
    for (const { content } of held?.values() ?? []) discard(content);
  }

  clear(): void {
    this.closed = true;
    for (const pageId of [...this.pages.keys()]) this.removePage(pageId);
    void this.cdp?.detach().catch(() => {});
  }

  /** Before the session's first page goes anywhere. */
  guard(page: Page): Promise<void> {
    this.guarding ??= this.startGuard(page);
    return this.guarding;
  }

  private async startGuard(page: Page): Promise<void> {
    if (!this.policy.allow) return;
    const browser = page.context().browser();
    const downloadPath = browser ? folders.get(browser) : undefined;
    if (!browser || downloadPath === undefined) return;
    const pageCdp = await page.context().newCDPSession(page);
    const { browserContextId } = (await pageCdp.send('Target.getTargetInfo')).targetInfo;
    await pageCdp.detach();
    const cdp = await browser.newBrowserCDPSession();
    if (this.closed) {
      await cdp.detach().catch(() => {});
      return;
    }
    this.cdp = cdp;
    cdp.on('Browser.downloadProgress', ({ guid, receivedBytes, state }) => {
      if (state !== 'inProgress') return void this.coming.delete(guid);
      this.coming.set(guid, receivedBytes);
      if (this.tooLarge.has(guid) || (receivedBytes <= this.policy.maxBytes && this.makeRoom()))
        return;
      this.tooLarge.add(guid);
      cdp
        .send('Browser.cancelDownload', {
          guid,
          ...(browserContextId !== undefined ? { browserContextId } : {}),
        })
        // Finished in the meantime: its size is checked again then.
        .catch(() => {});
    });
    // What Playwright set already, and progress for us as well.
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      ...(browserContextId !== undefined ? { browserContextId } : {}),
      downloadPath,
      eventsEnabled: true,
    });
  }

  /** Waits for the file and keeps it. False when its page is gone by then. */
  async keep(pageId: string, download: Download, about: Omit<CapturedDownload, 'content'>) {
    const held = this.pages.get(pageId);
    let content: FileContent | undefined;
    try {
      if (!this.policy.allow) {
        await download.cancel();
        throw new EngineError('DOWNLOAD_BLOCKED', 'Downloads are disabled');
      }
      const path = await download.path().catch(() => null);
      if (path === null || (await download.failure()))
        throw new EngineError('DOWNLOAD_BLOCKED', 'Browser download failed');
      const { size } = await stat(path);
      this.coming.delete(basename(path));
      if (size > this.policy.maxBytes)
        throw new EngineError('DOWNLOAD_BLOCKED', 'Captured download exceeds the byte limit');
      if (held === undefined || this.pages.get(pageId) !== held) return false;
      this.makeRoom(size);
      content = contentOnDisk(path, size, () => download.delete());
      held.set(about.downloadId, { ...about, content, arrived: this.arrivals++ });
      return true;
    } finally {
      if (content === undefined) await download.delete().catch(() => {});
    }
  }

  find(pageId: string, id: string): CapturedDownload | undefined {
    const held = this.pages.get(pageId);
    const direct = held?.get(id);
    if (direct || !held) return direct;
    const named = [...held.values()].filter(({ filename }) => filename === id);
    if (named.length > 1)
      throw new EngineError(
        'INVALID_REQUEST',
        'Ambiguous download filename; collect by downloadId'
      );
    return named[0];
  }

  /** From now on the caller disposes of the content. */
  take(pageId: string, id: string): CapturedDownload | undefined {
    const found = this.find(pageId, id);
    if (found) this.pages.get(pageId)?.delete(found.downloadId);
    return found;
  }

  /** Gives up the oldest files until `more` fits too. False when that is not enough. */
  private makeRoom(more = 0): boolean {
    const room = Math.max(MIN_ROOM, 2 * this.policy.maxBytes);
    const sum = (sizes: Iterable<number>) => [...sizes].reduce((total, size) => total + size, 0);
    const held = [...this.pages.values()]
      .flatMap((files) => [...files.values()].map((file) => ({ files, file })))
      .sort((one, other) => one.file.arrived - other.file.arrived);
    let count = held.length;
    let used = more + sum(this.coming.values()) + sum(held.map(({ file }) => file.content.size));
    for (const { files, file } of held) {
      if (used <= room && count < MAX_HELD) return true;
      files.delete(file.downloadId);
      discard(file.content);
      used -= file.content.size;
      count--;
    }
    return used <= room;
  }
}

const discard = (content: FileContent): void => void content.dispose().catch(() => {});
