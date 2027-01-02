/**
 * Saves downloads into folders the operator chose. An agent names the folder;
 * the website often names the file. So the name is cleaned, nothing is ever
 * overwritten, and the file is private to the service user, not executable, and
 * marked as coming from the internet where the system has such a mark.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writePrivateFile } from '@agentbrowser/core/private-file';
import type { FileContent } from '@agentbrowser/engine';
import { pathProblem, protectedPathsFromEnvironment, rootsFromEnvironment } from './path-guard.js';

export interface SavedDownload {
  readonly path: string;
  /** False when the system has a mark for downloaded files but setting it failed. */
  readonly marked: boolean;
}

export interface DownloadFolder {
  /** The folder's real path, or undefined when nothing may be saved there. */
  admit(directory: string): Promise<string | undefined>;
  save(
    directory: string,
    filename: string | undefined,
    content: Pick<FileContent, 'read'>,
    /** Throws when the file may not appear after all. Asked once it is complete. */
    assertAllowed?: () => void
  ): Promise<SavedDownload>;
}

export const downloadFolderFromEnvironment = (
  env: NodeJS.ProcessEnv,
  alsoProtected: readonly string[] = []
): DownloadFolder =>
  createDownloadFolder({
    roots: rootsFromEnvironment(env, 'AGENTBROWSER_DOWNLOAD_ROOTS') ?? [],
    protectedPaths: [...protectedPathsFromEnvironment(env), ...alsoProtected],
  });

const MAX_SAME_NAME = 100;
const MAX_NAME_BYTES = 200;

export function createDownloadFolder(options: {
  readonly roots: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly mark?: (path: string) => Promise<void>;
}): DownloadFolder {
  const mark = options.mark ?? markAsDownloaded;
  const admit = async (directory: string): Promise<string | undefined> => {
    if (!isAbsolute(directory)) return undefined;
    const real = await realpath(resolve(directory)).catch(() => undefined);
    if (real === undefined || !(await stat(real).catch(() => undefined))?.isDirectory())
      return undefined;
    return (await pathProblem([real], options)) === undefined ? real : undefined;
  };
  return {
    admit,
    async save(directory, filename, content, assertAllowed) {
      // Again: the folder can change while the file is fetched and scanned.
      const folder = await admit(directory);
      if (folder === undefined) throw new Error('the folder is no longer available');
      // Written and marked under a name of our own first, so that no half-written or
      // unmarked file ever has the real name.
      const draft = join(folder, `.agentbrowser-${randomUUID()}.part`);
      try {
        await writePrivateFile(draft, content.read());
        const marked = await mark(draft).then(
          () => true,
          () => false
        );
        const reserved = await reservedNames(folder, options.protectedPaths);
        assertAllowed?.();
        const path = await publish(draft, folder, safeFilename(filename), reserved);
        return { path, marked };
      } finally {
        await rm(draft, { force: true });
      }
    },
  };
}

/** Puts a finished file in the folder under the first free name. */
async function publish(source: string, folder: string, name: string, reserved: Set<string>) {
  const dot = name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let copy = 0; copy < MAX_SAME_NAME; copy++) {
    const candidate = copy === 0 ? name : `${stem} (${copy})${extension}`;
    if (reserved.has(candidate.toLowerCase())) continue;
    const path = join(folder, candidate);
    try {
      // Unlike a rename, this fails when the name is taken, also by a symbolic link.
      await link(source, path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('the folder already holds many files with this name');
}

/** Names of protected files that belong in this folder, which may not exist at the moment. */
async function reservedNames(folder: string, protectedPaths: readonly string[]) {
  const names = await Promise.all(
    protectedPaths.map(async (path) => {
      const parent = await realpath(dirname(resolve(path))).catch(() => undefined);
      return parent === folder ? [basename(path).normalize('NFC').toLowerCase()] : [];
    })
  );
  return new Set(names.flat());
}

/** Names that Windows gives to devices, with or without an ending, and files that it obeys. */
const SPECIAL_NAME =
  /^(?:(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)|(?:desktop\.ini|autorun\.inf)$)/i;

/** A file name that means the same on every system and cannot leave its folder. */
export function safeFilename(filename = ''): string {
  // Cut first, so that a hostile length costs nothing. The ending tells the type.
  const bounded = filename.length > 1000 ? filename.slice(0, 900) + filename.slice(-100) : filename;
  const cleaned = bounded
    .normalize('NFC')
    // Separators, characters Windows reserves, control characters, and invisible
    // ones, which can make `gpj.exe` read as `exe.jpg`.
    .replace(/[\\/:*?"<>|\u2800]|\p{C}|\p{Zl}|\p{Zp}|\p{Default_Ignorable_Code_Point}/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const name = SPECIAL_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
  return shorten(name) || 'download';
}

/** Cuts the middle, so that the ending still tells the type. */
function shorten(name: string): string {
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  const extension = /\.[^.]{1,20}$/u.exec(name)?.[0] ?? '';
  const room = MAX_NAME_BYTES - Buffer.byteLength(extension);
  let stem = '';
  let size = 0;
  for (const char of name.slice(0, name.length - extension.length)) {
    size += Buffer.byteLength(char);
    if (size > room) break;
    stem += char;
  }
  return stem.replace(/[. ]+$/, '') + extension;
}

const run = promisify(execFile);

/** What browsers do with a download, so the system warns before it is opened. */
async function markAsDownloaded(path: string): Promise<void> {
  if (process.platform === 'darwin') {
    const time = Math.floor(Date.now() / 1000).toString(16);
    const value = `0081;${time};AgentBrowser;`;
    await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, path], {
      timeout: 5000,
      env: {},
    });
  } else if (process.platform === 'win32') {
    await writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
  }
}
