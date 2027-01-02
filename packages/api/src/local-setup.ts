/**
 * The first start with AGENTBROWSER_PROFILE=local: one key for the agent, another for the
 * operator, and the file that records what the operator decides. Existing files are used
 * as they are and never replaced.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrivateFileError, writePrivateFile } from '@agentbrowser/core/private-file';
import { deploymentModeFromEnvironment } from './cdp-config.js';
import { requireUsableGrantFile } from './grant-file.js';

const TENANT = 'local';
const KEY = /^[0-9a-f]{64}$/;
const windows = process.platform === 'win32';

export interface LocalSetup {
  readonly agentKeyFile: string;
  readonly operatorKeyFile: string;
}

/** The user's own state folder; undefined when the environment does not say where that is. */
export function localFolder(env: NodeJS.ProcessEnv): string | undefined {
  const absolute = (path: string | undefined) => (path && isAbsolute(path) ? path : undefined);
  const home = absolute(env.HOME);
  const root = windows
    ? absolute(env.LOCALAPPDATA)
    : (absolute(env.XDG_STATE_HOME) ?? (home && join(home, '.local', 'state')));
  return root && join(root, 'agentbrowser', 'operator');
}

/** With any of these set, the operator has made their own arrangements. */
const isConfigured = (env: NodeJS.ProcessEnv): boolean =>
  env.AGENTBROWSER_API_KEYS !== undefined ||
  [env.AGENTBROWSER_OPERATOR_KEYS_FILE, env.AGENTBROWSER_GRANTS_FILE].some((path) => path?.trim());

/** Whether the next start makes the keys, or uses the ones it made before. */
export const needsLocalSetup = (env: NodeJS.ProcessEnv): boolean =>
  env.AGENTBROWSER_PROFILE?.trim() === 'local' &&
  !isConfigured(env) &&
  deploymentModeFromEnvironment(env) !== 'hosted';

/** Fills in the settings in `env`, or returns undefined when there is nothing to set up. */
export async function localSetup(env: NodeJS.ProcessEnv): Promise<LocalSetup | undefined> {
  if (!needsLocalSetup(env)) return undefined;
  const folder = requireLocalFolder(env);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await requireOwnFolder(folder);

  const { agentKeyFile, operatorKeyFile, grantsFile } = filesIn(folder);
  const agentKey = await keyIn(agentKeyFile, agentFormat);
  await keyIn(operatorKeyFile, operatorFormat);
  env.AGENTBROWSER_API_KEYS = `${agentKey}:${TENANT}`;
  env.AGENTBROWSER_OPERATOR_KEYS_FILE = operatorKeyFile;
  env.AGENTBROWSER_GRANTS_FILE = grantsFile;
  return { agentKeyFile, operatorKeyFile };
}

const filesIn = (folder: string) => ({
  agentKeyFile: join(folder, 'agent.key'),
  operatorKeyFile: join(folder, 'operator.key'),
  grantsFile: join(folder, 'grants'),
});
const agentFormat = (key: string) => key;
const operatorFormat = (key: string) => `${key}:${TENANT}\n`;

function requireLocalFolder(env: NodeJS.ProcessEnv): string {
  const folder = localFolder(env);
  if (!folder)
    throw new Error(
      `AGENTBROWSER_PROFILE=local has no folder for its keys: ${windows ? 'LOCALAPPDATA' : 'HOME or XDG_STATE_HOME'} must be an absolute path`
    );
  return folder;
}

/**
 * What the next start would set, without making anything: keys that do not exist yet are
 * stand-ins. Throws what would stop that start.
 */
export async function previewLocalSetup(env: NodeJS.ProcessEnv): Promise<{
  readonly folder: string;
  readonly settings: NodeJS.ProcessEnv;
}> {
  const folder = requireLocalFolder(env);
  const { agentKeyFile, operatorKeyFile, grantsFile } = filesIn(folder);
  const settings = { AGENTBROWSER_API_KEYS: `${'0'.repeat(64)}:${TENANT}` };
  if (!(await exists(folder))) return { folder, settings };
  await requireOwnFolder(folder);
  if (await exists(agentKeyFile)) keyFrom(await readOwn(agentKeyFile), agentKeyFile, agentFormat);
  if (await exists(operatorKeyFile))
    keyFrom(await readOwn(operatorKeyFile), operatorKeyFile, operatorFormat);
  if (await exists(grantsFile)) requireUsableGrantFile(grantsFile);
  return { folder, settings };
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false
  );

/** The key in a file, which is made first if it is missing. */
async function keyIn(path: string, format: (key: string) => string): Promise<string> {
  const fresh = format(randomBytes(32).toString('hex'));
  if (!(await exists(path)))
    await writePrivateFile(path, fresh).catch((error) => {
      // Another start was faster: use its key.
      if (!(error instanceof PrivateFileError && error.code === 'EEXIST')) throw error;
    });
  let text = await readOwn(path);
  for (let tries = 0; text.length < fresh.length && tries < 20; tries += 1) {
    await sleep(50);
    text = await readOwn(path);
  }
  return keyFrom(text, path, format);
}

function keyFrom(text: string, path: string, format: (key: string) => string): string {
  const key = text.slice(0, 64);
  if (!KEY.test(key) || text !== format(key))
    throw new Error(`${path} is damaged. Remove it to get a new key at the next start`);
  return key;
}

async function readOwn(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((cause) => {
    throw new Error(`Cannot read ${path}: it must be a regular file`, { cause });
  });
  try {
    const { mode, uid } = await file.stat();
    // Windows keeps access in lists that Node cannot read; new files there are made owner-only.
    if (!windows && uid !== process.getuid?.()) throw new Error(`${path} belongs to another user`);
    if (!windows && (mode & 0o077) !== 0)
      throw new Error(
        `Other users of this machine could read ${path}. Remove it to get a new key at the next start`
      );
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/** Nobody else may open the folder, or put another one in its place. */
async function requireOwnFolder(folder: string): Promise<void> {
  if (windows) return;
  const me = process.getuid?.();
  const { mode, uid } = await lstat(folder);
  if (uid !== me) throw new Error(`${folder} belongs to another user`);
  if ((mode & 0o077) !== 0)
    throw new Error(
      `Other users of this machine can open ${folder}. Run chmod 700 on it, and remove the keys inside to get new ones`
    );
  for (let at = dirname(await realpath(folder)), last = folder; at !== last; at = dirname(at)) {
    const parent = await stat(at);
    const sticky = (parent.mode & 0o1000) !== 0;
    // A group with the number of its user is that user's own, as most Linux systems set up.
    const group = (parent.mode & 0o020) !== 0 && parent.gid !== me && parent.gid !== 0;
    if (
      (parent.uid !== me && parent.uid !== 0) ||
      (!sticky && (group || (parent.mode & 0o002) !== 0))
    )
      throw new Error(`Other users of this machine can change ${at}, which holds the keys`);
    last = at;
  }
}
