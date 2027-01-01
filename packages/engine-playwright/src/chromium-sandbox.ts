import { EngineError } from '@agentbrowser/engine';

/** Chromium accepts one or two dashes, and ignores a value given to a bare switch. */
const DISABLING_FLAG = /^--?(?:no-sandbox|disable-seatbelt-sandbox|single-process)(?:=|$)/;

/**
 * Whether launched Chromium runs its pages inside the OS sandbox. Playwright
 * turns it off unless asked, which leaves a renderer exploit with the service
 * user's full rights.
 *
 * Linux keeps it off for now, with a warning: containers and some distributions
 * deny the unprivileged user namespaces it needs. There is no automatic
 * fallback. Extra launch flags that disable it count, so this is what really runs.
 */
export function chromiumSandboxEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  const raw = env.AGENTBROWSER_CHROMIUM_SANDBOX?.trim().toLowerCase();
  const disabledByFlag = (env.AGENTBROWSER_CHROMIUM_ARGS ?? '')
    .split(/\s+/)
    .some((flag) => DISABLING_FLAG.test(flag));
  if (!raw) return platform !== 'linux' && !disabledByFlag;
  if (['0', 'false', 'no'].includes(raw)) return false;
  if (!['1', 'true', 'yes'].includes(raw))
    throw new Error('AGENTBROWSER_CHROMIUM_SANDBOX must be 1 or 0');
  if (disabledByFlag)
    throw new Error(
      'AGENTBROWSER_CHROMIUM_SANDBOX=1 conflicts with a flag in AGENTBROWSER_CHROMIUM_ARGS that disables the sandbox'
    );
  return true;
}

/** What an operator should know at startup; undefined when the sandbox is on. */
export function chromiumSandboxWarning(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (chromiumSandboxEnabled(env, platform)) return undefined;
  const remedy = env.AGENTBROWSER_CHROMIUM_SANDBOX?.trim()
    ? 'AGENTBROWSER_CHROMIUM_SANDBOX=0 turned it off.'
    : platform === 'linux'
      ? 'Where unprivileged user namespaces are allowed (often not inside a container), AGENTBROWSER_CHROMIUM_SANDBOX=1 turns it on.'
      : 'A flag in AGENTBROWSER_CHROMIUM_ARGS turned it off.';
  return `Chromium runs WITHOUT its OS sandbox: a page that exploits the browser gets this user's access. ${remedy}`;
}

/**
 * Chromium that cannot start its sandbox reports only a crashed page, or an
 * abort in its launch log. Name the setting, or nobody can find it.
 */
export function explainSandboxFailure(error: unknown, sandboxed: boolean): unknown {
  const message = error instanceof Error ? error.message : '';
  if (!sandboxed || !/Target crashed|Page crashed|no usable sandbox/i.test(message)) return error;
  return new EngineError(
    'ENGINE_UNSUPPORTED',
    'Chromium crashed while starting a page. Its OS sandbox may be unavailable here, for example when AgentBrowser itself runs inside a sandbox or container; AGENTBROWSER_CHROMIUM_SANDBOX=0 turns it off.',
    false,
    { reason: 'engine_error' }
  );
}
