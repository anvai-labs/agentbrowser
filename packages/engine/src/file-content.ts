import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';

/** A finished file that may be too large to hold in memory. */
export interface FileContent {
  readonly size: number;
  /** All of it, from the start each time. Each piece belongs to whoever reads it. */
  read(): AsyncIterable<Uint8Array>;
  /** Gives up the file. It cannot be read afterwards. */
  dispose(): Promise<void>;
}

const PIECE_BYTES = 64 * 1024;

export function contentInMemory(bytes: Uint8Array): FileContent {
  return {
    size: bytes.byteLength,
    async *read() {
      for (let at = 0; at < bytes.byteLength; at += PIECE_BYTES)
        yield Uint8Array.prototype.slice.call(bytes, at, at + PIECE_BYTES);
    },
    dispose: async () => {},
  };
}

/** `path` must be private to this process's user, because the file is read more than once. */
export function contentOnDisk(
  path: string,
  size: number,
  remove: () => Promise<void> = () => rm(path, { force: true })
): FileContent {
  return {
    size,
    async *read() {
      let seen = 0;
      for await (const piece of createReadStream(path, { highWaterMark: PIECE_BYTES })) {
        seen += piece.byteLength;
        yield piece;
      }
      if (seen !== size) throw new Error('The file changed while it was read');
    },
    dispose: remove,
  };
}

/** The whole file, for content that is known to be small enough. */
export async function bytesOf(content: FileContent): Promise<Uint8Array> {
  const bytes = new Uint8Array(content.size);
  let at = 0;
  for await (const piece of content.read()) {
    bytes.set(piece, at);
    at += piece.byteLength;
  }
  return bytes;
}
