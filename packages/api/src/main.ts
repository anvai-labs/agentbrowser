/**
 * Server startup, loaded by bin.ts only after argument handling so that
 * --help/--version never pull in the engine graph (Playwright).
 * Port and host come from the PORT/HOST environment variables or the
 * ServerOptions defaults (5709 on 127.0.0.1). A bind beyond loopback
 * (HOST=0.0.0.0 or a LAN address) requires AGENTBROWSER_API_KEYS at startup
 * — or AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND=1 for containers whose
 * exposure is the operator's own port-publishing decision.
 */

import { MetricsRegistry, StructuredLogger } from '@agentbrowser/core';
import type { BrowserEngine } from '@agentbrowser/engine';
import { chromiumSandboxWarning, PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import {
  CedarAuthorizer,
  loadPolicyFile,
  policyDocumentFromEnvironment,
  ShadowAuthorizer,
} from '@agentbrowser/policy-engine';
import { deploymentModeFromEnvironment } from './cdp-config.js';
import { operatorCdpFromEnvironment } from './cdp-startup.js';
import { clamdAddressFromEnvironment, clamdStartupWarning } from './clamd-inspector.js';
import { loadConfig } from './config-file.js';
import { downloadLimitWarning } from './downloaded-file.js';
import { egressGatewayFromEnvironment } from './egress-gateway-config.js';
import { preflight } from './engine-preflight.js';
import { extractMaxBytesFromEnvironment } from './extraction-config.js';
import { downloadHookFromEnvironment } from './hook-inspector.js';
import { localSetup } from './local-setup.js';
import {
  legacyAuthorizerFromEnvironment,
  networkPolicyFromEnvironment,
  unknownRiskFromEnvironment,
} from './network-policy-config.js';
import { operatorKeysFileWarning } from './operator-keys.js';
import { policyFileOptions, serverPolicyOption } from './policy-option.js';
import { apiKeysFromEnv, startServer } from './server.js';
import { parseLogLevel } from './server-args.js';

// First: everything below reads what these two set up from the environment.
const config = await loadConfig(process.env);
if (config.path) console.log(`[agentbrowser] Settings from ${config.path}`);
const local = await localSetup(process.env);
if (local)
  console.log(
    `[agentbrowser] Local profile. Agent key: ${local.agentKeyFile}. Operator key, for you only: ${local.operatorKeyFile}`
  );

// TD-BROWSER-15 phase 4: a policy file replaces the environment-derived
// operator decisions entirely; AGENTBROWSER_POLICY_SHADOW evaluates the
// document this environment would generate alongside the legacy decisions
// (legacy decides; divergences warn). Invalid policy aborts startup.
const policyFilePath = process.env.AGENTBROWSER_POLICY_FILE?.trim() || undefined;
const policyShadow = /^(1|true|yes)$/i.test(process.env.AGENTBROWSER_POLICY_SHADOW?.trim() ?? '');
// TD-BROWSER-16 phase 4: the login browser is enabled only with operator
// keys present; main wires the flag and the server enforces the rest
// (hosted and multi-tenant deployments refuse to open it).
const loginBrowserEnabled = /^1$/i.test(process.env.AGENTBROWSER_LOGIN_BROWSER?.trim() ?? '');
const policyBearing = [
  'AGENTBROWSER_ALLOW_LOOPBACK',
  'AGENTBROWSER_ALLOWED_CIDRS',
  'AGENTBROWSER_APPROVAL_POLICY',
  'AGENTBROWSER_MAX_RESPONSE_BYTES',
];
type FilePolicy = { kind: 'file' } & Awaited<ReturnType<typeof loadPolicyFile>>;
let loadPolicy: (() => Promise<FilePolicy>) | undefined;
let policy:
  | FilePolicy
  | {
      kind: 'shadow';
      authorizer: ShadowAuthorizer;
      version: string;
      limits: Record<string, never>;
    }
  | undefined;
if (policyFilePath !== undefined) {
  const options = policyFileOptions(process.env, apiKeysFromEnv());
  loadPolicy = async () => {
    const loaded = await loadPolicyFile(policyFilePath, options);
    // Conservative by design: warn when any loaded permit can grant the
    // loopback or private exception actions at all.
    for (const action of [
      'request.loopback',
      'request.private',
      'connect.loopback',
      'connect.private',
    ]) {
      if (
        loaded.document.policies.some(
          (p) => p.cedar.includes('permit(') && p.cedar.includes(`"${action}"`)
        )
      ) {
        console.warn(
          `[agentbrowser] The policy file permits ${action} for at least some requests; the floor's other blocks remain.`
        );
      }
    }
    return { kind: 'file', ...loaded };
  };
  policy = await loadPolicy();
} else {
  for (const name of policyBearing) {
    if (process.env[name] !== undefined) {
      console.warn(
        `[agentbrowser] ${name} is deprecated: write a policy file (agentbrowser-server policy export migrates today's configuration) and set AGENTBROWSER_POLICY_FILE.`
      );
    }
  }
  if (policyShadow) {
    // Legacy decides — with exactly the decisions the environment would make
    // without a shadow, so shadow mode observes, never changes, behavior.
    const document = policyDocumentFromEnvironment(process.env);
    const legacy = legacyAuthorizerFromEnvironment(
      process.env,
      unknownRiskFromEnvironment(process.env.AGENTBROWSER_APPROVAL_POLICY)
    );
    policy = {
      kind: 'shadow',
      authorizer: new ShadowAuthorizer(
        legacy,
        new CedarAuthorizer({ document, defaultTenant: 'local' })
      ),
      version: 'shadow',
      limits: {},
    };
  }
}

// Validate before engine/server startup; invalid operator policy aborts startup.
const networkPolicy =
  policyFilePath === undefined
    ? networkPolicyFromEnvironment(
        process.env,
        console.warn,
        policy?.kind === 'shadow' ? policy.authorizer : undefined
      )
    : undefined;
const extractMaxBytes =
  policyFilePath === undefined ? extractMaxBytesFromEnvironment(process.env) : undefined;
const operatorCdp = operatorCdpFromEnvironment(process.env);
const deploymentMode = deploymentModeFromEnvironment(process.env);
const engine = new PlaywrightChromiumEngine({
  ...(operatorCdp ? { operatorCdp } : {}),
  // ADR-025 §3: while the login browser is enabled, the shared pool
  // launches with the WebRTC IP-handling policy pinned (phase 6).
  ...(loginBrowserEnabled ? { forceWebrtcIpHandlingPolicy: true } : {}),
  egressProxy: egressGatewayFromEnvironment(process.env),
});
if (operatorCdp)
  console.warn(
    '[agentbrowser] Operator CDP attachment configured (local authenticated admission required): dedicated profile required. Only initial explicit navigation URLs and the addresses they resolve to are checked; redirects, subresources, workers, clicks, forms, downloads and operator activity are outside network containment.'
  );

const sandboxWarning = chromiumSandboxWarning();
if (sandboxWarning) console.warn(`[agentbrowser] ${sandboxWarning}`);
if (!process.env.AGENTBROWSER_UPLOAD_ROOTS?.trim())
  console.warn(
    '[agentbrowser] AGENTBROWSER_UPLOAD_ROOTS is not set: an agent can attach any file this user can read to a web page, except the files AgentBrowser itself is configured with. Set it to the directories uploads may come from.'
  );

const operatorKeysWarning = await operatorKeysFileWarning(process.env);
if (operatorKeysWarning) console.warn(`[agentbrowser] ${operatorKeysWarning}`);

const clamd = clamdAddressFromEnvironment(process.env);
const scannerWarning =
  clamd === undefined && downloadHookFromEnvironment(process.env) !== undefined
    ? undefined
    : await clamdStartupWarning(clamd);
if (scannerWarning) console.warn(`[agentbrowser] ${scannerWarning}`);
const limitWarning = downloadLimitWarning(
  process.env,
  egressGatewayFromEnvironment(process.env) &&
    !networkPolicy?.limitsResponses &&
    (policy?.kind !== 'file' || policy.limits.maxResponseBytes === undefined)
);
if (limitWarning) console.warn(`[agentbrowser] ${limitWarning}`);

// TD-BROWSER-7 Phase 2: real Safari via safaridriver, registered for
// capability discovery. The guarded service always attaches an egress policy,
// so Safari creation returns ENGINE_UNSUPPORTED / EGRESS_UNSUPPORTED even
// after driver enablement; direct-engine local use is a separate deployment.
const engines: Record<string, BrowserEngine> = {};
if (process.platform === 'darwin') {
  const { SafaridriverEngine } = await import('@agentbrowser/engine-safari');
  engines.safari = new SafaridriverEngine();
}
// ADR-038: a read-only preview that sessions have to ask for by name.
const obscuraPath = process.env.AGENTBROWSER_OBSCURA_PATH?.trim();
if (obscuraPath) {
  const { ObscuraPreviewEngine } = await import('@agentbrowser/engine-obscura');
  const obscura = new ObscuraPreviewEngine(obscuraPath);
  await obscura.check();
  engines.obscura = obscura;
}
const metrics = new MetricsRegistry();
const logLevel = parseLogLevel(process.env.AGENTBROWSER_LOG_LEVEL);
if (logLevel.warning !== undefined) console.warn(logLevel.warning);
const logger = new StructuredLogger({ level: logLevel.level });

/** Parse a positive-int env var; undefined when unset or garbage (loud default). */
const envMs = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[agentbrowser] Ignoring ${name}="${raw}" - must be a positive integer of milliseconds.`
    );
    return undefined;
  }
  return parsed;
};

// Operator-level session defaults (per-request values still win).
const defaultTtlMs = envMs('AGENTBROWSER_DEFAULT_TTL_MS');
const defaultIdleTimeoutMs = envMs('AGENTBROWSER_DEFAULT_IDLE_TIMEOUT_MS');

// Launch preflight: prove the browser can actually start BEFORE we accept
// traffic. engine.capabilities() is static metadata and succeeds even when
// Chromium cannot launch (e.g. a Playwright/browser build mismatch, a missing
// or stale binary), so the only honest readiness signal is a real launch.
// Open and close a throwaway session; on failure print the raw cause (this is
// the operator's own stdout, not a client response, so no redaction) and exit
// non-zero rather than start a service that fails every session with a generic
// INTERNAL. Set AGENTBROWSER_SKIP_ENGINE_PREFLIGHT=1 to opt out (e.g. an
// environment that launches browsers lazily or out-of-band).
if (process.env.AGENTBROWSER_SKIP_ENGINE_PREFLIGHT !== '1') {
  try {
    await preflight(engine);
    logger.info('engine.preflight_ok', { engine: engine.name, version: engine.version });
  } catch (error) {
    const cause = error instanceof Error ? (error.stack ?? error.message) : String(error);
    logger.error('engine.preflight_failed', { engine: engine.name });
    process.stderr.write(
      `[agentbrowser] Engine "${engine.name}" failed to launch a browser:\n${cause}\n` +
        '[agentbrowser] The service will not start. Common causes: a missing or stale ' +
        'Chromium build (reinstall it, e.g. `playwright install chromium`), or a wrong ' +
        'AGENTBROWSER_CHROME_PATH, or a page crash where the OS sandbox is unavailable ' +
        '(AGENTBROWSER_CHROMIUM_SANDBOX=0 turns it off). Set AGENTBROWSER_SKIP_ENGINE_PREFLIGHT=1 to bypass.\n'
    );
    await engine.close().catch(() => {});
    process.exit(1);
  }
}

const reload = loadPolicy && (async () => serverPolicyOption(await loadPolicy()));

const server = await startServer({
  ...(operatorCdp ? { operatorCdp } : {}),
  deploymentMode,
  ...(extractMaxBytes !== undefined ? { extractMaxBytes } : {}),
  ...(networkPolicy !== undefined ? { networkPolicy } : {}),
  ...(loginBrowserEnabled ? { loginBrowser: true } : {}),
  ...(policy !== undefined
    ? {
        policy: { ...serverPolicyOption(policy), ...(reload ? { reload } : {}) },
      }
    : {}),
  engine,
  engines,
  metrics,
  logger,
  ...(defaultTtlMs !== undefined ? { defaultTtlMs } : {}),
  ...(defaultIdleTimeoutMs !== undefined ? { defaultIdleTimeoutMs } : {}),
});

// Ensure the browser process goes down with the server. The close runs once:
// stdin EOF racing a signal must not close the server twice. A SECOND SIGNAL
// (not a signal after stdin EOF) while the close is still pending — e.g. a
// wedged browser — forces exit 1: the operator's way out of a hung shutdown.
let shuttingDown = false;
let signalled = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await server.close(); // onClose shuts the service down, which closes the engine
    process.exit(0);
  } catch (error) {
    console.error('[agentbrowser] shutdown failed:', error);
    process.exit(1);
  }
};
const onSignal = () => {
  if (signalled) process.exit(1);
  signalled = true;
  void shutdown();
};
const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
// Ctrl-Break / console close on Windows.
if (process.platform === 'win32') signals.push('SIGBREAK');
for (const signal of signals) process.on(signal, onSignal);

// Launcher lifeline (opt-in): a supervising launcher holds our stdin open and
// closes it to stop us — and if the launcher is killed outright (Windows
// TerminateProcess), the OS closes the pipe, so the server still shuts down
// cleanly and takes Chromium with it instead of leaking an orphan.
if (process.env.AGENTBROWSER_SHUTDOWN_ON_STDIN_EOF === '1') {
  process.stdin.on('end', () => void shutdown());
  process.stdin.on('close', () => void shutdown());
  process.stdin.resume();
}
