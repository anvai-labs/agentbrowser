import { writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { FakeEngine } from '@agentbrowser/testkit';
import { vi } from 'vitest';
import { startServer } from '../server.js';

export const AGENT = 'api-key-aaaaaaaaaaaa';
export const OPERATOR = 'operator-key-aaaaaaaaaa';

/** A listening server where a human must approve an action of unknown effect. Undo with `vi.unstubAllEnvs`. */
export async function startApprovalsServer(dir: string) {
  await writeFile(join(dir, 'keys'), `${OPERATOR}:acme\n`, { mode: 0o600 });
  vi.stubEnv('AGENTBROWSER_API_KEYS', `${AGENT}:acme`);
  vi.stubEnv('AGENTBROWSER_OPERATOR_KEYS_FILE', join(dir, 'keys'));
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', join(dir, 'grants'));
  vi.stubEnv('AGENTBROWSER_APPROVAL_POLICY', JSON.stringify({ unknownRisk: 'required' }));
  const app = await startServer({ engine: new FakeEngine(), port: 0 });
  return { app, baseUrl: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}
