/**
 * One running server per file. The operating system holds the lock, through SQLite, and
 * drops it when the process ends in any way: a crash never leaves one behind, and two
 * starts cannot both win. Shared network folders may not support it.
 */
import { closeSync, constants, openSync } from 'node:fs';

/** Take the lock for `file`, or throw. Returns what releases it. The lock file stays. */
export async function lockFile(file: string): Promise<() => void> {
  const path = `${file}.lock`;
  const { DatabaseSync } = await import('node:sqlite').catch((cause) => {
    throw new Error('Human approvals need Node.js 22.13 or later', { cause });
  });
  const { O_CREAT, O_RDWR, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
  closeSync(openSync(path, O_CREAT | O_RDWR | O_NOFOLLOW | O_NONBLOCK, 0o600));
  const lock = new DatabaseSync(path);
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (cause) {
    lock.close();
    const busy = (cause as { errcode?: number }).errcode === 5;
    throw new Error(
      busy
        ? `Another AgentBrowser server uses ${file}. Give each server its own file`
        : `Cannot lock ${path}: ${(cause as Error).message}`,
      { cause }
    );
  }
  return () => {
    if (lock.isOpen) lock.close();
  };
}
