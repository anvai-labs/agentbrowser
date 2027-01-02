/**
 * Runs the operator's own program on every downloaded file. The program gets
 * the bytes on standard input and answers with its exit code. It is started
 * directly, never through a shell, and sees none of the service's environment,
 * which holds keys.
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import type { DownloadInspector, DownloadSubject, DownloadVerdict } from './download-inspection.js';

export interface DownloadHook {
  readonly path: string;
  readonly args: readonly string[];
}

/** Not 1 or 2: those are what a crashing script exits with, which is no verdict. */
const EXIT = { clean: 0, infected: 10, unscannable: 11 } as const;
const MAX_OUTPUT_BYTES = 4096;
const PASSED_ON = ['PATH', 'HOME', 'LANG', 'SystemRoot'] as const;

/** `AGENTBROWSER_DOWNLOAD_HOOK`: an absolute path, or a JSON array of that path and its arguments. */
export function downloadHookFromEnvironment(env: NodeJS.ProcessEnv): DownloadHook | undefined {
  const raw = env.AGENTBROWSER_DOWNLOAD_HOOK?.trim();
  if (!raw) return undefined;
  const invalid = () =>
    new Error(
      'AGENTBROWSER_DOWNLOAD_HOOK must be an absolute path, or a JSON array of an absolute path and its arguments'
    );
  let command: unknown = [raw];
  if (raw.startsWith('['))
    try {
      command = JSON.parse(raw);
    } catch {
      throw invalid();
    }
  if (!Array.isArray(command) || !command.every((part) => typeof part === 'string'))
    throw invalid();
  const [path, ...args] = command as string[];
  if (path === undefined || !isAbsolute(path)) throw invalid();
  return { path, args };
}

/** Why the hook cannot be trusted or run; checked once, before the service starts. */
export async function downloadHookProblem(hook: DownloadHook): Promise<string | undefined> {
  const file = await stat(hook.path).catch(() => undefined);
  if (!file?.isFile()) return 'AGENTBROWSER_DOWNLOAD_HOOK does not name a file';
  if (process.platform === 'win32') return undefined;
  if ((file.mode & 0o002) !== 0)
    return 'AGENTBROWSER_DOWNLOAD_HOOK can be changed by every user of this machine';
  const executable = await access(hook.path, constants.X_OK).then(
    () => true,
    () => false
  );
  return executable ? undefined : 'AGENTBROWSER_DOWNLOAD_HOOK is not executable';
}

export const hookInspector = (hook: DownloadHook): DownloadInspector => ({
  name: 'hook',
  inspect: async (subject, signal) => {
    // Deleted here, because a program that is killed cannot clean up after itself.
    const directory = await mkdtemp(join(tmpdir(), 'agentbrowser-hook-'));
    try {
      const { code, output } = await run(hook, subject, signal, directory);
      return verdictFrom(code, output);
    } finally {
      await removeFolder(directory);
    }
  },
});

/** An unpacked archive can contain folders that even their owner may not change. */
async function removeFolder(directory: string): Promise<void> {
  const remove = () => rm(directory, { recursive: true, force: true, maxRetries: 3 });
  try {
    await remove().catch(async () => {
      await makeWritable(directory);
      await remove();
    });
  } catch {
    console.warn(`[agentbrowser] Could not delete the download hook's folder ${directory}`);
  }
}

/** Folders only, and never through a link: `isDirectory` is false for one. */
async function makeWritable(directory: string): Promise<void> {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await makeWritable(join(directory, entry.name));
}

function verdictFrom(code: number | null, output: string): DownloadVerdict {
  switch (code) {
    case EXIT.clean:
      return { verdict: 'clean' };
    case EXIT.infected:
      return { verdict: 'infected', signature: output.split(/\r?\n/, 1)[0]?.trim() ?? '' };
    case EXIT.unscannable:
      return { verdict: 'unscannable', reason: 'unreadable' };
    default:
      throw new Error('The download hook gave no verdict');
  }
}

/** Settles only when the program has ended, so its place in the queue stays taken until then. */
function run(
  hook: DownloadHook,
  { content, ...about }: DownloadSubject,
  signal: AbortSignal,
  directory: string
): Promise<{ readonly code: number | null; readonly output: string }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const env: NodeJS.ProcessEnv = {
      AGENTBROWSER_DOWNLOAD: JSON.stringify({ ...about, size: content.size }),
      TMPDIR: directory,
      TEMP: directory,
      TMP: directory,
    };
    for (const name of PASSED_ON)
      if (process.env[name] !== undefined) env[name] = process.env[name];
    const ownGroup = process.platform !== 'win32';
    const child = spawn(hook.path, [...hook.args], {
      cwd: directory,
      detached: ownGroup,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    // The whole group, because a script's scanner would outlive the script.
    const kill = () => {
      if (child.pid === undefined) return;
      try {
        if (ownGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };
    // First, and before using the pipes: without free file handles there are none.
    child.on('error', (error) => {
      signal.removeEventListener('abort', kill);
      reject(error);
    });
    if (!child.stdout || !child.stdin) return;
    let output = Buffer.alloc(0);
    let tooMuch = false;
    child.stdout.on('data', (data: Buffer) => {
      if (output.length + data.length > MAX_OUTPUT_BYTES) {
        tooMuch = true;
        kill();
      } else output = Buffer.concat([output, data]);
    });
    signal.addEventListener('abort', kill, { once: true });
    // Whatever it left running would keep writing into the folder that is deleted next.
    child.on('exit', () => {
      signal.removeEventListener('abort', kill);
      kill();
    });
    child.on('close', (code) => {
      if (signal.aborted) reject(new Error('The download hook was stopped'));
      else if (tooMuch) reject(new Error('The download hook wrote too much'));
      else resolve({ code, output: output.toString('utf8') });
    });
    // A program may decide without reading everything.
    child.stdin.on('error', () => {});
    const file = Readable.from(content.read());
    child.on('close', () => file.destroy());
    file
      // Without the rest of the file, whatever it says is no verdict.
      .on('error', (error) => {
        kill();
        reject(error);
      })
      .pipe(child.stdin);
  });
}
