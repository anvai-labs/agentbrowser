/** What settings need from each other. Checked before the service opens or changes anything. */
import { profileFromEnvironment } from './cdp-config.js';
import { isLoopbackHostname, normalizeHostname } from './request-origin-guard.js';

export function requireFittingSettings(
  env: NodeJS.ProcessEnv,
  effective: {
    readonly bindHost: string;
    readonly apiKeys: boolean;
    readonly operatorKeys: boolean;
    readonly gateway: boolean;
    readonly loginBrowser: boolean;
  }
): void {
  const has = (name: string) => Boolean(env[name]?.trim());
  for (const secret of ['AGENTBROWSER_API_KEYS', 'AGENTBROWSER_UPSTREAM_PROXY'])
    if (has(`${secret}_FILE`) && !has(secret) && !(secret.endsWith('KEYS') && effective.apiKeys))
      throw new Error(
        `${secret}_FILE is only read by agentbrowser-server, so nothing uses it here`
      );
  if (has('AGENTBROWSER_JOURNAL_HISTORY_FILE') && !has('AGENTBROWSER_JOURNAL_DIR'))
    throw new Error(
      'AGENTBROWSER_JOURNAL_HISTORY_FILE requires the durable journal configuration (AGENTBROWSER_JOURNAL_DIR and the rest)'
    );
  if (has('AGENTBROWSER_UPSTREAM_PROXY') && !effective.gateway)
    throw new Error('AGENTBROWSER_UPSTREAM_PROXY requires AGENTBROWSER_EGRESS_GATEWAY=on');
  if (has('AGENTBROWSER_OBSCURA_PATH') && !effective.gateway)
    throw new Error(
      'AGENTBROWSER_OBSCURA_PATH requires AGENTBROWSER_EGRESS_GATEWAY=on: nothing else can hold Obscura to your network rules'
    );
  if (effective.loginBrowser && !effective.operatorKeys)
    throw new Error(
      'AGENTBROWSER_LOGIN_BROWSER=1 requires AGENTBROWSER_OPERATOR_KEYS_FILE; the login browser is operator-only'
    );
  if (has('AGENTBROWSER_GRANTS_FILE') && !effective.operatorKeys)
    throw new Error(
      'AGENTBROWSER_GRANTS_FILE requires AGENTBROWSER_OPERATOR_KEYS_FILE: without an operator key nobody could approve anything'
    );
  const profile = profileFromEnvironment(env);
  if (profile === 'hosted' && !effective.apiKeys)
    throw new Error('AGENTBROWSER_PROFILE=hosted requires AGENTBROWSER_API_KEYS');
  if (profile !== 'local') return;
  if (!has('AGENTBROWSER_GRANTS_FILE'))
    throw new Error(
      'AGENTBROWSER_PROFILE=local requires AGENTBROWSER_GRANTS_FILE: it asks the operator, who answers there'
    );
  if (!isLoopbackHostname(normalizeHostname(effective.bindHost)))
    throw new Error(
      'AGENTBROWSER_PROFILE=local is for one person on their own machine, so HOST must stay a loopback address such as 127.0.0.1'
    );
}
