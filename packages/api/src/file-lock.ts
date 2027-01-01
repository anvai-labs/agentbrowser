/**
 * One running server per file. The lock names its owner's process, so that one left
 * behind by a crash does not block the next start. It cannot see other computers or
 * containers that share the file.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';

const held = new Set<string>();

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isAbandoned(path: string): boolean {
  const owner = Number.parseInt(readFileSync(path, 'utf8'), 10);
  const startedBeforeBoot = statSync(path).mtimeMs < Date.now() - uptime() * 1000;
  // Our own number: a container gives each new server the number of the last one.
  return startedBeforeBoot || owner === process.pid || (owner > 0 && !isRunning(owner));
}

/** Take the lock for `file`, or throw. Returns what releases it. */
export function lockFile(file: string): () => void {
  const path = `${file}.lock`;
  const inUse = new Error(
    `Another AgentBrowser server uses ${file}. Give each server its own file. If none is running, delete ${path}`
  );
  if (held.has(path)) throw inUse;
  const token = `${process.pid} ${randomUUID()}`;
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, token, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt > 0 || !isAbandoned(path)) throw inUse;
      rmSync(path, { force: true });
    }
  }
  held.add(path);
  let released = false;
  return () => {
    // A second call must not free a lock that someone else has taken since.
    if (released) return;
    released = true;
    held.delete(path);
    try {
      if (readFileSync(path, 'utf8') === token) rmSync(path);
    } catch {
      // Already gone.
    }
  };
}
