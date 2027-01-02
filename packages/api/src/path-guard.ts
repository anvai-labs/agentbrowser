/**
 * Decides whether local paths lie inside directories the operator chose, and
 * outside AgentBrowser's own files.
 *
 * Files and the directories above them are compared by identity (device and
 * inode), not by spelling, so symbolic links and case-insensitive file systems
 * make no difference. A hard link to a file INSIDE a protected directory is not
 * recognized: only its own location is visible.
 */
import { realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute } from 'node:path';
import { localFolder } from './local-setup.js';
import { loginProfileDirectory } from './login-browser-service.js';

/** Settings that name a file or directory holding keys, policy, history or a browser profile. */
const PROTECTED_SETTINGS = [
  'AGENTBROWSER_CONFIG_FILE',
  'AGENTBROWSER_API_KEYS_FILE',
  'AGENTBROWSER_UPSTREAM_PROXY_FILE',
  'AGENTBROWSER_POLICY_FILE',
  'AGENTBROWSER_OPERATOR_KEYS_FILE',
  'AGENTBROWSER_POLICY_ADMIN_KEY_FILE',
  'AGENTBROWSER_GRANTS_FILE',
  'AGENTBROWSER_JOURNAL_KEY_FILE',
  'AGENTBROWSER_JOURNAL_HISTORY_FILE',
  'AGENTBROWSER_JOURNAL_DIR',
  'AGENTBROWSER_JOURNAL_ANCHOR_DIR',
  'AGENTBROWSER_ENGAGEMENT_DIR',
] as const;

/** Kernel views of processes and devices: `/proc/self/environ` holds the API keys. */
const KERNEL_TREES = ['/proc', '/sys', '/dev'];

/** Absolute directories from a setting, separated as in PATH; undefined when unset. */
export function rootsFromEnvironment(env: NodeJS.ProcessEnv, name: string): string[] | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const roots = raw.split(delimiter).map((root) => root.trim());
  if (!roots.every(isAbsolute))
    throw new Error(`${name} must be absolute directories separated by '${delimiter}'`);
  return roots;
}

export function protectedPathsFromEnvironment(env: NodeJS.ProcessEnv): string[] {
  const keys = localFolder(env);
  return [
    loginProfileDirectory(env),
    ...(keys ? [keys] : []),
    ...PROTECTED_SETTINGS.flatMap((name) => env[name]?.trim() || []),
  ];
}

/** Why the first unfit path is unfit; undefined when all may be used. Without roots, all lie inside. */
export async function pathProblem(
  paths: readonly string[],
  limits: {
    readonly roots?: readonly string[] | undefined;
    readonly protectedPaths: readonly string[];
  }
): Promise<'protected' | 'outside' | undefined> {
  // Looked up per call: these files may be created or replaced while running.
  const [secrets, allowed] = await Promise.all([
    identities([...limits.protectedPaths, ...KERNEL_TREES]),
    limits.roots === undefined ? undefined : identities(limits.roots),
  ]);
  for (const path of paths) {
    const lineage = await lineageOf(path);
    if (lineage === undefined || lineage.some((id) => secrets.has(id))) return 'protected';
    if (allowed !== undefined && !lineage.some((id) => allowed.has(id))) return 'outside';
  }
  return undefined;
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
