/**
 * Every setting of the configuration file (ADR-037) and the variable it stands for. The file
 * only fills in variables, so each setting keeps the one parser it already has.
 */
import { delimiter, isAbsolute } from 'node:path';
import { captureAttachmentHint } from '@agentbrowser/protocol';

/** The longest session that a request may ask for. */
const DAY_MS = 86_400_000;

export interface Kind {
  /** Completes "must be …". */
  readonly expects: string;
  /** The variable's text for a value from the file; undefined when the value is not acceptable. */
  write(value: unknown): string | undefined;
  /** One spelling for all texts that mean the same. */
  normal(text: string): string;
  /** False when the setting's parser would not know the text. Absent: nothing to say. */
  knows?(text: string): boolean;
  /** What to print when the value may hold a secret. */
  shown?(text: string): string;
}

export interface Setting {
  /** Where it is in the file: `group.name`, or only a name. */
  readonly path: string;
  readonly variable: string;
  readonly kind: Kind;
}

// Control characters would cut a variable short or add a line to it.
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what it looks for
const PLAIN = /^[^\u0000-\u001f\u007f]+$/;
const isPlain = (value: unknown): value is string =>
  typeof value === 'string' && PLAIN.test(value) && value.trim() === value;

const text = (expects: string, accepts: (value: string) => boolean = () => true): Kind => ({
  expects,
  write: (value) => (isPlain(value) && accepts(value) ? value : undefined),
  normal: (raw) => raw.trim(),
});
const path = text('an absolute path', isAbsolute);
const label = text(
  'a short name of letters, digits, dots or dashes',
  (value) => captureAttachmentHint(value) !== undefined
);

const whole = (min: number, max = Number.MAX_SAFE_INTEGER): Kind => ({
  expects:
    max === Number.MAX_SAFE_INTEGER
      ? `a whole number from ${min}`
      : `a whole number from ${min} to ${max}`,
  write: (value) =>
    Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
      ? String(value)
      : undefined,
  normal: (raw) => (/^\s*\d+\s*$/.test(raw) ? String(Number(raw)) : raw.trim()),
  knows: (raw) => /^\s*\d+\s*$/.test(raw) && Number(raw) >= min && Number(raw) <= max,
});

/** The words that the setting's own parser knows; the first of each is written. */
interface Words {
  readonly on: readonly string[];
  readonly off: readonly string[];
  /** Upper and lower case mean the same. */
  readonly anyCase?: boolean;
}
const ONE: Words = { on: ['1'], off: ['0'] };
const YES: Words = { on: ['1', 'true', 'yes'], off: ['0', 'false', 'no'], anyCase: true };

const flag = ({ on, off, anyCase }: Words = ONE): Kind => {
  const word = (raw: string) => (anyCase ? raw.trim().toLowerCase() : raw.trim());
  return {
    expects: 'true or false',
    write: (value) => (typeof value === 'boolean' ? (value ? on : off)[0] : undefined),
    normal: (raw) =>
      on.includes(word(raw)) ? 'true' : off.includes(word(raw)) ? 'false' : '(not known)',
    knows: (raw) => [...on, ...off].includes(word(raw)),
  };
};

const choice = (words: readonly string[], anyCase = false): Kind => {
  const word = (raw: string) => (anyCase ? raw.trim().toLowerCase() : raw.trim());
  return {
    expects: words.map((known) => `"${known}"`).join(' or '),
    write: (value) => words.find((known) => known === value),
    normal: word,
    knows: (raw) => words.includes(word(raw)),
  };
};

/** An empty list is refused: as a variable it would mean that nothing is set, so no limit at all. */
const list = (item: Kind, separator: string, split: string | RegExp = separator): Kind => ({
  expects: `a list with at least one entry, each ${item.expects} without "${separator}"`,
  write: (value) => {
    if (!Array.isArray(value) || value.length === 0) return undefined;
    const parts = value.map((entry) => item.write(entry));
    return parts.every((part) => part !== undefined && part.split(split).length === 1)
      ? parts.join(separator)
      : undefined;
  },
  normal: (raw) =>
    raw
      .split(split)
      .map((part) => part.trim())
      .filter(Boolean)
      .join(separator),
});
const names = list(text('a text'), ',');
const folders = list(path, delimiter);

/** Flags can carry logins and tokens, so only their names are shown. */
const browserFlags: Kind = {
  ...list(text('a text'), ' ', /\s+/),
  shown: (raw) =>
    raw
      .trim()
      .split(/\s+/)
      .map((flagText) => flagText.replace(/=.*/s, '=…'))
      .join(' '),
};

const command: Kind = {
  shown: (raw) => {
    const normal = command.normal(raw);
    const parts: unknown = normal.startsWith('[') ? JSON.parse(normal) : undefined;
    if (!Array.isArray(parts)) return '(not valid)';
    return parts.length === 1 ? String(parts[0]) : `${parts[0]} and ${parts.length - 1} more`;
  },
  expects: 'a list: the absolute path of a program, then its arguments',
  write: (value) =>
    Array.isArray(value) &&
    value.every((part) => typeof part === 'string' && !part.includes('\u0000')) &&
    path.write(value[0]) !== undefined
      ? JSON.stringify(value)
      : undefined,
  normal: (raw) => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('[')) return JSON.stringify([trimmed]);
    try {
      return JSON.stringify(JSON.parse(trimmed));
    } catch {
      return '';
    }
  },
};

/** The profile decides two variables, so it has a row for each. */
const profile = (local: string, hosted: string, normal: Kind['normal']): Kind => ({
  expects: '"local" or "hosted"',
  write: (value) => (value === 'local' ? local : value === 'hosted' ? hosted : undefined),
  normal,
});

const setting = (at: string, variable: string, kind: Kind): Setting => ({
  path: at,
  variable: `AGENTBROWSER_${variable}`,
  kind,
});

const HOSTED_WORDS: Readonly<Record<string, string>> = {
  '0': 'local',
  false: 'local',
  '1': 'hosted',
  true: 'hosted',
};

export const SETTINGS: readonly Setting[] = [
  setting(
    'profile',
    'HOSTED',
    profile('false', 'true', (raw) => HOSTED_WORDS[raw.trim()] ?? raw.trim())
  ),
  setting(
    'profile',
    'PROFILE',
    profile('local', 'hosted', (raw) => raw.trim())
  ),

  { path: 'listen.host', variable: 'HOST', kind: text('a host name or address') },
  { path: 'listen.port', variable: 'PORT', kind: whole(1, 65535) },
  setting('listen.allowedHosts', 'ALLOWED_HOSTS', names),
  setting('listen.corsOrigins', 'CORS_ORIGINS', names),
  setting('listen.allowUnauthenticated', 'ALLOW_UNAUTHENTICATED_BIND', flag(YES)),

  setting('access.policyFile', 'POLICY_FILE', path),
  setting('access.apiKeysFile', 'API_KEYS_FILE', path),
  setting('access.operatorKeysFile', 'OPERATOR_KEYS_FILE', path),
  setting('access.policyAdminKeyFile', 'POLICY_ADMIN_KEY_FILE', path),
  setting('access.grantsFile', 'GRANTS_FILE', path),

  setting('browser.executable', 'CHROME_PATH', path),
  setting(
    'browser.preferBundled',
    'PREFER_BUNDLED',
    flag({ on: ['1', 'true'], off: ['0', 'false'] })
  ),
  setting('browser.sandbox', 'CHROMIUM_SANDBOX', flag(YES)),
  setting('browser.arguments', 'CHROMIUM_ARGS', browserFlags),
  setting('browser.assumeDisplay', 'ASSUME_DISPLAY', flag()),
  setting('browser.obscura', 'OBSCURA_PATH', path),

  setting('network.gateway', 'EGRESS_GATEWAY', flag({ on: ['on'], off: ['off'] })),
  setting(
    'network.upstreamProxy',
    'UPSTREAM_PROXY',
    text(
      'an address without a password; one with a password goes into the file that network.upstreamProxyFile names',
      (value) => !value.includes('@')
    )
  ),
  setting('network.upstreamProxyFile', 'UPSTREAM_PROXY_FILE', path),
  setting('network.upstreamProxyNames', 'UPSTREAM_PROXY_NAMES', choice(['here', 'proxy'])),

  setting('uploads.folders', 'UPLOAD_ROOTS', folders),

  setting('downloads.folders', 'DOWNLOAD_ROOTS', folders),
  setting('downloads.maxBytes', 'MAX_DOWNLOAD_BYTES', whole(1, 2 ** 31)),
  setting('downloads.clamd', 'CLAMD', text('a socket path or tcp://host:port')),
  setting('downloads.clamdAllowRemote', 'CLAMD_ALLOW_REMOTE', flag()),
  setting('downloads.hook', 'DOWNLOAD_HOOK', command),

  setting('sessions.mode', 'MODE', choice(['bounty'])),
  setting('sessions.defaultTtlMs', 'DEFAULT_TTL_MS', whole(1, DAY_MS)),
  setting('sessions.defaultIdleTimeoutMs', 'DEFAULT_IDLE_TIMEOUT_MS', whole(1, DAY_MS / 24)),

  setting('loginBrowser.enabled', 'LOGIN_BROWSER', flag()),
  setting('loginBrowser.profileFolder', 'LOGIN_PROFILE_DIR', path),
  setting('loginBrowser.launchTimeoutMs', 'LOGIN_LAUNCH_TIMEOUT_MS', whole(5000, 600_000)),

  setting(
    'attach.endpoint',
    'CDP_ENDPOINT',
    text('a loopback address such as http://127.0.0.1:9333')
  ),
  setting(
    'attach.allowUnenforcedEgress',
    'CDP_ALLOW_UNENFORCED_EGRESS',
    flag({ on: ['true'], off: ['false'] })
  ),
  setting('attach.profileHint', 'CDP_PROFILE_HINT', label),
  setting('attach.hostHint', 'HOST_HINT', label),

  setting('journal.folder', 'JOURNAL_DIR', path),
  setting('journal.anchorFolder', 'JOURNAL_ANCHOR_DIR', path),
  setting('journal.keyFile', 'JOURNAL_KEY_FILE', path),
  setting('journal.historyFile', 'JOURNAL_HISTORY_FILE', path),
  setting('journal.restoreGeneration', 'JOURNAL_RESTORE_GENERATION', text('a text')),
  setting(
    'journal.acceptUntil',
    'JOURNAL_ACCEPT_UNTIL',
    text('a time such as 2028-01-01T00:00:00Z')
  ),
  setting('journal.namespace', 'JOURNAL_NAMESPACE', text('a text')),
  setting('journal.maxRecords', 'JOURNAL_MAX_RECORDS', whole(1, 1_000_000)),

  setting('engagement.folder', 'ENGAGEMENT_DIR', path),
  setting('engagement.maxBytes', 'ENGAGEMENT_MAX_BYTES', whole(2 ** 20, 2 ** 30)),

  setting('artifacts.maxTotalBytes', 'ARTIFACT_MAX_TOTAL_BYTES', whole(10 * 2 ** 20)),
  setting('artifacts.inlineMaxBytes', 'INLINE_ARTIFACT_MAX_BYTES', whole(0, 10 * 2 ** 20)),

  setting('observations.snapshotTimeoutMs', 'SNAPSHOT_TIMEOUT_MS', whole(1, 30_000)),
  setting('observations.emptyDomMinText', 'EMPTY_DOM_MIN_TEXT', whole(1)),
  setting('observations.emptyDomMinNodes', 'EMPTY_DOM_MIN_NODES', whole(1)),
  setting('observations.nestedMaxTopElements', 'NESTED_UNOBSERVABLE_MAX_TOP_ELEMENTS', whole(1)),

  setting('log.level', 'LOG_LEVEL', choice(['debug', 'info', 'warn', 'error'], true)),
];

/** Variables that have no place in the file, and why. */
export const ONLY_VARIABLES: Readonly<Record<string, string>> = {
  AGENTBROWSER_CONFIG_FILE: 'names the file',
  AGENTBROWSER_API_KEYS: 'holds secrets: use access.apiKeysFile',
  AGENTBROWSER_ARTIFACT_KEY: 'holds a secret, and nothing needs it',
  AGENTBROWSER_ALLOW_LOOPBACK: 'belongs in the policy file',
  AGENTBROWSER_ALLOWED_CIDRS: 'belongs in the policy file',
  AGENTBROWSER_APPROVAL_POLICY: 'belongs in the policy file',
  AGENTBROWSER_MAX_RESPONSE_BYTES: 'belongs in the policy file',
  AGENTBROWSER_EXTRACT_MAX_BYTES: 'belongs in the policy file',
  AGENTBROWSER_POLICY_SHADOW: 'compares these older variables with a policy',
  AGENTBROWSER_JOURNAL_INITIALIZE: 'is for one start only',
  AGENTBROWSER_SKIP_ENGINE_PREFLIGHT: 'is for whoever starts the service',
  AGENTBROWSER_SHUTDOWN_ON_STDIN_EOF: 'is for whoever starts the service',
  AGENTBROWSER_HOME: 'is for the Windows launcher',
  AGENTBROWSER_SKIP_BROWSER_INSTALL: 'is for the Windows launcher',
  AGENTBROWSER_ARTIFACT_DIR: 'is for clients',
  AGENTBROWSER_API_KEY: 'is for clients',
  AGENTBROWSER_API_KEY_FILE: 'is for clients',
  AGENTBROWSER_BASE_URL: 'is for clients',
  AGENTBROWSER_SESSION_ID: 'is for clients',
  AGENTBROWSER_MCP_VERSION: 'is for clients',
};
