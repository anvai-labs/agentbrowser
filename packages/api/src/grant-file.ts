/**
 * The file behind human decisions (ADR-036 section 5). Only its owner can read it, records
 * are only ever added, and each is on disk before the decision takes effect. A file that is
 * damaged, shared or replaced is refused: it is the one record of who authorized what.
 * One server per file: a revocation in one would not reach another.
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { PrivateFileError, writePrivateFile } from '@agentbrowser/core/private-file';
import {
  encodeGrantRecord,
  GRANT_RECORDS_HEADER,
  type Grant,
  type GrantJournal,
  type GrantRecord,
  replayGrants,
} from '@agentbrowser/grants';
import { lockFile } from './file-lock.js';

export interface GrantFile {
  readonly journal: GrantJournal;
  readonly restored: readonly Grant[];
  close(): void;
}

const windows = process.platform === 'win32';
const CLOSED = 'The grant file is closed';

function writeAt(fd: number, bytes: Buffer, position: number): void {
  for (let sent = 0; sent < bytes.length; )
    sent += writeSync(fd, bytes, sent, bytes.length - sent, position + sent);
}

function readWhole(fd: number): Buffer {
  const bytes = Buffer.alloc(fstatSync(fd).size);
  let read = 0;
  while (read < bytes.length) {
    const count = readSync(fd, bytes, read, bytes.length - read, read);
    if (count === 0) break;
    read += count;
  }
  return bytes.subarray(0, read);
}

function syncFolder(path: string): void {
  if (windows) return;
  const folder = openSync(dirname(path), constants.O_RDONLY);
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
}

async function createIfMissing(path: string): Promise<void> {
  try {
    await writePrivateFile(path, GRANT_RECORDS_HEADER);
    syncFolder(path);
  } catch (error) {
    if (!(error instanceof PrivateFileError && error.code === 'EEXIST')) throw error;
  }
}

/** The open file is still the one at `path`, and only its owner can use it. */
function requireOwnFile(fd: number, path: string): void {
  const info = fstatSync(fd, { bigint: true });
  const named = lstatSync(path, { bigint: true });
  if (named.dev !== info.dev || named.ino !== info.ino)
    throw new Error('it is a link, or another file took its place');
  if (!info.isFile() || info.nlink !== 1n)
    throw new Error('it must be a regular file with one name');
  if (!windows && (info.uid !== BigInt(process.getuid?.() ?? -1) || (info.mode & 0o077n) !== 0n))
    throw new Error('it must belong to you and be private (chmod 600)');
}

class FileJournal implements GrantJournal {
  /** Once set, nothing more is recorded until a restart has read the file again. */
  private problem: string | undefined;

  constructor(
    private readonly fd: number,
    private readonly path: string,
    private size: number
  ) {}

  append(record: GrantRecord): void {
    const bytes = Buffer.from(encodeGrantRecord(record), 'utf8');
    if (!this.problem) this.checkUnchanged();
    if (this.problem) throw new Error(this.problem);
    try {
      writeAt(this.fd, bytes, this.size);
      fsyncSync(this.fd);
    } catch (error) {
      this.undo();
      throw error;
    }
    this.size += bytes.length;
  }

  close(): void {
    if (this.problem === CLOSED) return;
    this.problem = CLOSED;
    closeSync(this.fd);
  }

  private checkUnchanged(): void {
    try {
      requireOwnFile(this.fd, this.path);
      if (fstatSync(this.fd).size !== this.size) throw new Error('another program changed it');
    } catch (error) {
      this.problem = `The grant file cannot be used until a restart: ${(error as Error).message}`;
    }
  }

  /** Part of a record would make the whole file unreadable. */
  private undo(): void {
    try {
      ftruncateSync(this.fd, this.size);
      fsyncSync(this.fd);
    } catch {
      this.problem =
        'A failed decision could not be removed from the grant file. Check its last line before a restart: it may take effect then';
    }
  }
}

export async function openGrantFile(path: string): Promise<GrantFile> {
  if (!isAbsolute(path)) throw new Error('The grant file needs an absolute path');
  // The lock is beside the file, under its real folder: one file has one lock.
  const unlock = await lockFile(join(realpathSync(dirname(path)), basename(path)));
  try {
    const file = await openLocked(path);
    return {
      ...file,
      close: () => {
        file.close();
        unlock();
      },
    };
  } catch (error) {
    unlock();
    throw error;
  }
}

/** What would stop `openGrantFile`, apart from another server using the file. Changes nothing. */
export function requireUsableGrantFile(path: string): void {
  if (!isAbsolute(path)) throw new Error('The grant file needs an absolute path');
  if (!lstatSync(dirname(path), { throwIfNoEntry: false }))
    throw new Error(`The folder of the grant file ${path} does not exist`);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const fd = openGrants(path, constants.O_RDONLY);
  try {
    readGrants(fd, path);
  } catch (cause) {
    throw unusable(path, cause);
  } finally {
    closeSync(fd);
  }
}

const unusable = (path: string, cause: unknown) =>
  new Error(`Cannot use the grant file ${path}: ${(cause as Error).message}`, { cause });

// O_NONBLOCK: a pipe with this name must be refused, not waited for. No O_APPEND: on
// Windows that takes away the right to remove a failed record.
const openGrants = (path: string, access: number): number =>
  openSync(path, access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

/** `size` is how much of the file the grants came from. */
function readGrants(fd: number, path: string): { restored: readonly Grant[]; size: number } {
  requireOwnFile(fd, path);
  const bytes = readWhole(fd);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return { restored: bytes.length === 0 ? [] : replayGrants(text), size: bytes.length };
}

async function openLocked(path: string): Promise<GrantFile> {
  await createIfMissing(path);
  const fd = openGrants(path, constants.O_RDWR);
  try {
    requireOwnFile(fd, path);
    // Empty: a first start stopped between creating the file and writing to it.
    if (fstatSync(fd).size === 0) writeAt(fd, Buffer.from(GRANT_RECORDS_HEADER), 0);
    fsyncSync(fd);
    const { restored, size } = readGrants(fd, path);
    const journal = new FileJournal(fd, path, size);
    return { restored, journal, close: () => journal.close() };
  } catch (cause) {
    closeSync(fd);
    throw unusable(path, cause);
  }
}
