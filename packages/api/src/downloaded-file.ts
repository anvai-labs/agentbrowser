/** Downloaded files on their way through: in memory while small, otherwise on disk. */
import { createHash } from 'node:crypto';
import { type FileHandle, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesOf, contentInMemory, contentOnDisk, type FileContent } from '@agentbrowser/engine';

const START_BYTES = 64 * 1024;

/** What is known about a file after reading it once. */
export interface ExaminedFile {
  readonly size: number;
  readonly sha256: string;
  /** Its first bytes. */
  readonly start: Uint8Array;
  /** Whether it has no zero byte anywhere. */
  readonly textual: boolean;
}

export async function examine(content: Pick<FileContent, 'read' | 'size'>): Promise<ExaminedFile> {
  const hash = createHash('sha256');
  const start: Uint8Array[] = [];
  let kept = 0;
  let textual = true;
  for await (const piece of content.read()) {
    hash.update(piece);
    if (textual && piece.includes(0)) textual = false;
    if (kept < START_BYTES) {
      start.push(piece.slice(0, START_BYTES - kept));
      kept += piece.byteLength;
    }
  }
  return {
    size: content.size,
    sha256: hash.digest('hex'),
    start: Buffer.concat(start),
    textual,
  };
}

/** Collects a file that arrives piece by piece. */
export class Spool {
  private pieces: Uint8Array[] = [];
  private size = 0;
  private disk: { readonly folder: string; readonly file: FileHandle } | undefined;

  constructor(private readonly memoryBytes = 10 * 1024 * 1024) {}

  async write(piece: Uint8Array): Promise<void> {
    this.size += piece.byteLength;
    if (this.disk === undefined && this.size <= this.memoryBytes) {
      this.pieces.push(piece);
      return;
    }
    const earlier = this.pieces;
    this.pieces = [];
    for (const bytes of [...earlier, piece]) await this.append(bytes);
  }

  private async append(bytes: Uint8Array): Promise<void> {
    if (this.disk === undefined) {
      const folder = await mkdtemp(join(tmpdir(), 'agentbrowser-download-'));
      try {
        this.disk = { folder, file: await open(join(folder, 'file'), 'wx', 0o600) };
      } catch (error) {
        await rm(folder, { recursive: true, force: true });
        throw error;
      }
    }
    await this.disk.file.writeFile(bytes);
  }

  async finish(): Promise<FileContent> {
    const { disk } = this;
    if (disk === undefined) return contentInMemory(Buffer.concat(this.pieces, this.size));
    await disk.file.close();
    this.disk = undefined;
    return contentOnDisk(join(disk.folder, 'file'), this.size, () =>
      rm(disk.folder, { recursive: true, force: true })
    );
  }

  /** Does nothing after `finish`. */
  async discard(): Promise<void> {
    const { disk } = this;
    this.pieces = [];
    this.disk = undefined;
    if (disk === undefined) return;
    await disk.file.close().catch(() => {});
    await rm(disk.folder, { recursive: true, force: true });
  }
}

export { bytesOf, contentInMemory, type FileContent };

/** Larger files take longer to fetch and scan than clients wait for an ordinary request. */
const ORDINARY_BYTES = 20 * 1024 * 1024;
const SESSION_DEFAULT = 10 * 1024 * 1024;
/** What ClamAV can scan at most. */
const LARGEST = 2 * 1024 * 1024 * 1024;

export interface DownloadLimits {
  /** For a session that asks for no limit of its own. */
  readonly usual: number;
  /** No session gets more. */
  readonly most: number;
  /** The operator set a limit for downloads, so the one for page responses does not apply. */
  readonly chosen: boolean;
}

/** `AGENTBROWSER_MAX_DOWNLOAD_BYTES`; invalid values abort startup. */
export function downloadLimitsFromEnvironment(env: NodeJS.ProcessEnv): DownloadLimits {
  const raw = env.AGENTBROWSER_MAX_DOWNLOAD_BYTES?.trim();
  if (!raw) return { usual: SESSION_DEFAULT, most: ORDINARY_BYTES, chosen: false };
  const most = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(most <= LARGEST))
    throw new Error(
      `AGENTBROWSER_MAX_DOWNLOAD_BYTES must be a whole number from 1 to ${LARGEST} (2 GiB)`
    );
  return { usual: most, most, chosen: true };
}

/** What the operator should know at startup about limits that do not fit together. */
export const downloadLimitWarning = (env: NodeJS.ProcessEnv, pagesCan: boolean) =>
  allowsLarge(downloadLimitsFromEnvironment(env).most) && !pagesCan
    ? 'AGENTBROWSER_MAX_DOWNLOAD_BYTES allows large files, but pages cannot download them unless AGENTBROWSER_EGRESS_GATEWAY=on and no limit for page responses is set: that limit stops them first. Downloads by URL work.'
    : undefined;

export const allowsLarge = (maxBytes: number): boolean => maxBytes > ORDINARY_BYTES;

/**
 * How much longer than usual a download may take. Together with the usual time this stays below the
 * five minutes that Node's `fetch` waits for an answer. Only a file with a folder to go to can be large.
 */
export const extraTimeFor = (maxBytes: number, directory: string | undefined): number =>
  allowsLarge(maxBytes) && directory !== undefined ? 220_000 : 0;
