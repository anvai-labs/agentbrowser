/**
 * Which local files an agent may attach to a page. An upload hands a file to a
 * website, so the service's own secrets are never eligible, and an operator can
 * confine uploads to chosen directories.
 *
 * Files and the directories above them are compared by identity (device and
 * inode), not by spelling, so symbolic links and case-insensitive file systems
 * make no difference. A hard link to a file INSIDE a protected directory is not
 * recognized: only its own location is visible.
 */
import { realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { loginProfileDirectory } from './login-browser-service.js';

export interface UploadRefusal {
  readonly rule: 'floor.upload' | 'operator.upload-roots';
  readonly message: string;
}

export interface UploadGuard {
  /**
   * The paths to attach, or why not. Use the returned paths: the kernel follows
   * `link/..` through the link while the browser driver cancels the two as text,
   * so an unnormalized path can name a different file to each of them.
   */
  admit(
    paths: readonly string[]
  ): Promise<{ readonly paths: string[] } | { readonly refusal: UploadRefusal }>;
}

/** Settings that name a file or directory holding keys, policy, history or a browser profile. */
const PROTECTED_SETTINGS = [
  'AGENTBROWSER_POLICY_FILE',
  'AGENTBROWSER_OPERATOR_KEYS_FILE',
  'AGENTBROWSER_JOURNAL_KEY_FILE',
  'AGENTBROWSER_JOURNAL_HISTORY_FILE',
  'AGENTBROWSER_JOURNAL_DIR',
  'AGENTBROWSER_JOURNAL_ANCHOR_DIR',
  'AGENTBROWSER_ENGAGEMENT_DIR',
] as const;

/** Kernel views of processes and devices: `/proc/self/environ` holds the API keys. */
const KERNEL_TREES = ['/proc', '/sys', '/dev'];

/** Absolute upload directories from the environment, separated as in PATH; undefined when unset. */
export function uploadRootsFromEnvironment(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env.AGENTBROWSER_UPLOAD_ROOTS?.trim();
  if (!raw) return undefined;
  const roots = raw.split(delimiter).map((root) => root.trim());
  if (!roots.every(isAbsolute))
    throw new Error(
      `AGENTBROWSER_UPLOAD_ROOTS must be absolute directories separated by '${delimiter}'`
    );
  return roots;
}

export function protectedPathsFromEnvironment(env: NodeJS.ProcessEnv): string[] {
  return [
    loginProfileDirectory(env),
    ...PROTECTED_SETTINGS.flatMap((name) => env[name]?.trim() || []),
  ];
}

export const uploadGuardFromEnvironment = (
  env: NodeJS.ProcessEnv,
  alsoProtected: readonly string[] = []
): UploadGuard =>
  createUploadGuard({
    roots: uploadRootsFromEnvironment(env),
    protectedPaths: [...protectedPathsFromEnvironment(env), ...alsoProtected],
  });

export function createUploadGuard(options: {
  roots?: readonly string[] | undefined;
  protectedPaths: readonly string[];
}): UploadGuard {
  const { roots } = options;
  const protectedPaths = [...options.protectedPaths, ...KERNEL_TREES];
  return {
    async admit(requested) {
      const paths = requested.map((path) => (isAbsolute(path) ? resolve(path) : path));
      // Looked up per call: these files may be created or replaced while running.
      const [secrets, allowed] = await Promise.all([
        identities(protectedPaths),
        roots === undefined ? undefined : identities(roots),
      ]);
      for (const path of paths) {
        const lineage = await lineageOf(path);
        if (lineage === undefined || lineage.some((id) => secrets.has(id)))
          return {
            refusal: {
              rule: 'floor.upload',
              message:
                "AgentBrowser's own files, system pseudo-files and paths that hide their real location cannot be uploaded",
            },
          };
        if (allowed !== undefined && !lineage.some((id) => allowed.has(id)))
          return {
            refusal: {
              rule: 'operator.upload-roots',
              message: 'Uploads are limited to the directories in AGENTBROWSER_UPLOAD_ROOTS',
            },
          };
      }
      return { paths };
    },
  };
}

async function identities(paths: readonly string[]): Promise<Set<string>> {
  const ids = await Promise.all(paths.map(identityOf));
  return new Set(ids.filter((id) => id !== undefined));
}

/**
 * The path and every directory above it, links resolved. A missing path starts
 * at its parent. Undefined when the path opens but has no real location to
 * judge, like the macOS aliases under `/.vol`.
 */
async function lineageOf(path: string): Promise<string[] | undefined> {
  const real = await realpath(path).catch(() => undefined);
  if (real === undefined) {
    if ((await identityOf(path)) !== undefined) return undefined;
    const parent = dirname(path);
    return parent === path ? [] : lineageOf(parent);
  }
  const ids: string[] = [];
  for (let current = real; ; current = dirname(current)) {
    const id = await identityOf(current);
    if (id !== undefined) ids.push(id);
    if (dirname(current) === current) return ids;
  }
}

async function identityOf(path: string): Promise<string | undefined> {
  const found = await stat(path, { bigint: true }).catch(() => undefined);
  return found && `${found.dev}:${found.ino}`;
}
