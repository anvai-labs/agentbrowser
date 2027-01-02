/** `config check`: everything a start would refuse, without starting or changing anything. */
import { isAbsolute, resolve } from 'node:path';
import { chromiumSandboxWarning } from '@agentbrowser/engine-playwright';
import { loadPolicyFile, policyDocumentFromEnvironment } from '@agentbrowser/policy-engine';
import { artifactStoreFromEnvironment } from './artifact-config.js';
import { deploymentModeFromEnvironment } from './cdp-config.js';
import { operatorCdpFromEnvironment } from './cdp-startup.js';
import { clamdAddressFromEnvironment } from './clamd-inspector.js';
import { describeSettings, loadConfig, unknownVariables } from './config-file.js';
import { downloadFolderFromEnvironment } from './download-folder.js';
import { downloadLimitsFromEnvironment } from './downloaded-file.js';
import { egressGatewayFromEnvironment } from './egress-gateway-config.js';
import { engagementConfigFromEnvironment } from './engagement-config.js';
import { extractMaxBytesFromEnvironment } from './extraction-config.js';
import { requireUsableGrantFile } from './grant-file.js';
import { downloadHookFromEnvironment, downloadHookProblem } from './hook-inspector.js';
import { journalConfigFromEnvironment, journalHistoryFromEnvironment } from './journal-config.js';
import { needsLocalSetup, previewLocalSetup } from './local-setup.js';
import {
  networkPolicyFromEnvironment,
  unknownRiskFromEnvironment,
} from './network-policy-config.js';
import { operatorKeysFromEnvironment } from './operator-keys.js';
import { policyAdminKeyFromEnvironment } from './policy-admin-key.js';
import { policyFileOptions } from './policy-option.js';
import { requestOriginGuardFromEnvironment } from './request-origin-guard.js';
import { apiKeysFromEnv, assertBindAuthenticated, resolveBindHost } from './server.js';
import { requireFittingSettings } from './setting-rules.js';
import { uploadGuardFromEnvironment } from './upload-guard.js';
import { upstreamProxyFromEnvironment } from './upstream-proxy-config.js';

export interface ConfigReport {
  readonly lines: string[];
  /** Why the service would not start; empty when it would. */
  readonly problems: string[];
}

export async function checkConfig(
  environment: NodeJS.ProcessEnv,
  path?: string
): Promise<ConfigReport> {
  const env = { ...environment };
  if (path !== undefined) env.AGENTBROWSER_CONFIG_FILE = isAbsolute(path) ? path : resolve(path);
  const problems = new Set<string>();
  const attempt = async <T>(check: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await check();
    } catch (error) {
      for (const line of (error as Error).message.split('\n')) problems.add(line);
      return undefined;
    }
  };

  const loaded = await attempt(() => loadConfig(env));
  if (loaded === undefined) return { lines: [], problems: [...problems] };
  const lines = [
    ...describeSettings(env, loaded),
    ...unknownVariables(env).map((name) => `Warning: ${name} is not a setting of this version`),
  ];

  const madeKeys = (await attempt(() => needsLocalSetup(env)))
    ? await attempt(() => previewLocalSetup(env))
    : undefined;
  if (madeKeys) {
    Object.assign(env, madeKeys.settings);
    lines.push(`Keys and decisions: in ${madeKeys.folder}, made at the first start`);
  }
  const apiKeys = await attempt(() => apiKeysFromEnv(env));
  const operatorKeys = await attempt(() =>
    operatorKeysFromEnvironment(env, apiKeys === undefined ? {} : { apiKeys })
  );
  await attempt(() => policyAdminKeyFromEnvironment(env, [apiKeys, operatorKeys?.byHash]));
  const bindHost = resolveBindHost(env.HOST);
  const authenticated = (apiKeys?.size ?? 0) > 0;
  const gateway = await attempt(() => egressGatewayFromEnvironment(env));
  const checks: Array<() => unknown> = [
    () => deploymentModeFromEnvironment(env),
    () => assertBindAuthenticated({ host: bindHost, authenticated }, env),
    () =>
      requireFittingSettings(
        madeKeys ? { ...env, AGENTBROWSER_GRANTS_FILE: madeKeys.folder } : env,
        {
          bindHost,
          apiKeys: authenticated,
          // Whether its file is any good was asked above.
          operatorKeys: Boolean(madeKeys || env.AGENTBROWSER_OPERATOR_KEYS_FILE?.trim()),
          gateway: gateway === true,
          loginBrowser: env.AGENTBROWSER_LOGIN_BROWSER?.trim() === '1',
        }
      ),
    () => {
      const grants = env.AGENTBROWSER_GRANTS_FILE?.trim();
      if (grants) requireUsableGrantFile(grants);
    },
    () => requestOriginGuardFromEnvironment(env, bindHost, undefined, () => {}, authenticated),
    () => policyProblem(env, apiKeys),
    () => upstreamProxyFromEnvironment(env),
    () => operatorCdpFromEnvironment(env),
    () => chromiumSandboxWarning(env),
    () => uploadGuardFromEnvironment(env),
    () => downloadFolderFromEnvironment(env),
    () => downloadLimitsFromEnvironment(env),
    () => clamdAddressFromEnvironment(env),
    async () => {
      const hook = downloadHookFromEnvironment(env);
      const problem = hook && (await downloadHookProblem(hook));
      if (problem) throw new Error(problem);
    },
    () => artifactStoreFromEnvironment(env),
    () => engagementConfigFromEnvironment(env),
    async () => {
      const journal = await journalConfigFromEnvironment(env);
      if (journal) await journalHistoryFromEnvironment(env, journal);
    },
  ];
  for (const check of checks) await attempt(check);
  return { lines, problems: [...problems] };
}

async function policyProblem(
  env: NodeJS.ProcessEnv,
  apiKeys: ReadonlyMap<string, string> | undefined
): Promise<void> {
  const path = env.AGENTBROWSER_POLICY_FILE?.trim();
  if (!path) {
    policyDocumentFromEnvironment(env);
    unknownRiskFromEnvironment(env.AGENTBROWSER_APPROVAL_POLICY);
    networkPolicyFromEnvironment(env, () => {});
    extractMaxBytesFromEnvironment(env);
    return;
  }
  await loadPolicyFile(path, policyFileOptions(env, apiKeys), env);
}
