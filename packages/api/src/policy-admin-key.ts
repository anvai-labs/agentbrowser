/**
 * ADR-026: the credential that may load a changed policy file, and nothing else. It belongs to
 * the whole server, where an operator key belongs to one tenant.
 */
import { readFile } from 'node:fs/promises';
import { KEY_ID, sha256Hex } from './operator-keys.js';

const NAME = 'AGENTBROWSER_POLICY_ADMIN_KEY_FILE';

/** The key's SHA-256. */
export async function policyAdminKeyFromEnvironment(
  env: NodeJS.ProcessEnv,
  others: ReadonlyArray<ReadonlyMap<string, string> | undefined>
): Promise<string | undefined> {
  const path = env[NAME]?.trim();
  if (!path) return undefined;
  if (!env.AGENTBROWSER_POLICY_FILE?.trim())
    throw new Error(`${NAME} requires AGENTBROWSER_POLICY_FILE: there is nothing else to reload`);
  if (env.AGENTBROWSER_PROFILE?.trim() === 'local')
    throw new Error(
      `${NAME} is not for AGENTBROWSER_PROFILE=local, where the operator key reloads`
    );
  const text = await readFile(path, 'utf8').catch(() => {
    throw new Error(`${NAME} cannot be read`);
  });
  const keys = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const [key = ''] = keys;
  // The file may hold something else by mistake, so none of it is repeated.
  if (keys.length !== 1 || !KEY_ID.test(key))
    throw new Error(
      `${NAME} must hold one key of 16-128 characters: letters, digits, ".", "_" or "-"`
    );
  const hash = sha256Hex(key);
  if (others.some((known) => known?.has(hash)))
    throw new Error(`${NAME} holds a key that is also an API or operator key; use another one`);
  return hash;
}
