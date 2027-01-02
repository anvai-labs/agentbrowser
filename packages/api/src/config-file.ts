/**
 * The configuration file (ADR-037): `AGENTBROWSER_CONFIG_FILE` names a JSON file whose settings
 * become the variables that the rest of the service reads. A variable that says something else
 * stops the start, because nobody could tell which of the two was meant.
 */
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ONLY_VARIABLES, SETTINGS, type Setting } from './config-settings.js';

/** `message` lists every problem, one per line, and never a value: it could be a secret. */
export class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(problems.join('\n'));
    this.name = 'ConfigError';
  }
}

export interface LoadedConfig {
  /** The file, when there is one. */
  readonly path?: string;
  /** The variables that it filled in. */
  readonly variables: ReadonlySet<string>;
}

/** Fills in `env` from the configuration file and the files that hold secrets. */
export async function loadConfig(env: NodeJS.ProcessEnv): Promise<LoadedConfig> {
  const path = env.AGENTBROWSER_CONFIG_FILE?.trim();
  const fromFile = path ? variablesIn(await readConfig(path), env) : new Map<string, string>();
  for (const [name, text] of fromFile) env[name] = text;
  const problems: string[] = [];
  for (const secret of SECRETS)
    await fillIn(env, secret).catch(({ message }) => problems.push(message));
  if (problems.length > 0) throw new ConfigError(problems);
  return { ...(path ? { path } : {}), variables: new Set(fromFile.keys()) };
}

async function readConfig(path: string): Promise<unknown> {
  if (!isAbsolute(path))
    throw new ConfigError(['AGENTBROWSER_CONFIG_FILE must be an absolute path']);
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile()) throw new ConfigError([`${path} does not exist or is not a file`]);
  if (process.platform !== 'win32' && (file.mode & 0o002) !== 0)
    throw new ConfigError([`${path} can be changed by every user of this machine`]);
  const text = await readFile(path, 'utf8').catch(() => {
    throw new ConfigError([`${path} cannot be read`]);
  });
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file.
    throw new ConfigError([`${path} is not valid JSON`]);
  }
  const twice = repeatedName(text);
  if (twice !== undefined)
    throw new ConfigError([`${path} has ${JSON.stringify(twice)} twice in one place`]);
  return config;
}

/** A name that an object in valid JSON has twice. The parser would silently keep only the last. */
function repeatedName(text: string): string | undefined {
  const open: Array<Set<string>> = [];
  for (const [token, name] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === '{') open.push(new Set());
    else if (token === '}') open.pop();
    else if (name !== undefined) {
      const key = JSON.parse(name) as string;
      if (open.at(-1)?.has(key)) return key;
      open.at(-1)?.add(key);
    }
  }
  return undefined;
}

const GROUPS = new Set(
  SETTINGS.filter(({ path }) => path.includes('.')).map(({ path }) => path.split('.')[0])
);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function variablesIn(config: unknown, env: NodeJS.ProcessEnv): Map<string, string> {
  if (!isObject(config)) throw new ConfigError(['The configuration must be a JSON object']);
  const problems: string[] = [];
  const entries = Object.entries(config).flatMap(([name, value]): Array<[string, unknown]> => {
    if (!GROUPS.has(name) && !name.includes('.')) return [[name, value]];
    if (!GROUPS.has(name)) {
      problems.push(
        `Unknown setting: ${JSON.stringify(name)}. Groups are objects: {"listen": {"port": …}}`
      );
      return [];
    }
    if (isObject(value))
      return Object.entries(value).map(([key, part]) => [`${name}.${key}`, part]);
    problems.push(`${name} must be an object`);
    return [];
  });
  const variables = new Map<string, string>();
  for (const [path, value] of entries) {
    const settings = SETTINGS.filter((setting) => setting.path === path);
    if (settings.length === 0) problems.push(`Unknown setting: ${JSON.stringify(path)}`);
    const wrong = settings.find(({ kind }) => kind.write(value) === undefined);
    if (wrong) problems.push(`${path} must be ${wrong.kind.expects}`);
    else
      for (const setting of settings) {
        const text = setting.kind.write(value) as string;
        if (disagrees(setting, text, env[setting.variable]))
          problems.push(
            `${path} in the configuration file and the variable ${setting.variable} disagree. Remove one of them.`
          );
        variables.set(setting.variable, text);
      }
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return variables;
}

/** A blank variable counts as not set. */
const disagrees = ({ kind }: Setting, text: string, variable: string | undefined): boolean =>
  Boolean(variable?.trim()) && kind.normal(variable as string) !== kind.normal(text);

interface Secret {
  readonly variable: string;
  /** From the lines of the file; undefined when they do not fit. */
  read(lines: readonly string[]): string | undefined;
  readonly expects: string;
}

const SECRETS: readonly Secret[] = [
  {
    variable: 'AGENTBROWSER_API_KEYS',
    read: (lines) =>
      lines.length > 0 && lines.every((line) => /^[^,]+:[^,:]+$/.test(line))
        ? lines.join(',')
        : undefined,
    expects: 'one key:tenant on each line',
  },
  {
    variable: 'AGENTBROWSER_UPSTREAM_PROXY',
    read: (lines) => (lines.length === 1 ? lines[0] : undefined),
    expects: 'one line with the address of the proxy',
  },
];

async function fillIn(env: NodeJS.ProcessEnv, { variable, read, expects }: Secret): Promise<void> {
  const setting = `${variable}_FILE`;
  const path = env[setting]?.trim();
  if (!path) return;
  if (env[variable]?.trim())
    throw new Error(`${variable} and ${setting} are both set. Remove one of them.`);
  const file = await stat(path).catch(() => undefined);
  if (!isAbsolute(path) || !file?.isFile())
    throw new Error(`${setting} must be the absolute path of an existing file`);
  if (process.platform !== 'win32' && (file.mode & 0o077) !== 0)
    throw new Error(
      `Other users of this machine could read or change ${setting}. Run chmod 600 on it.`
    );
  const text = await readFile(path, 'utf8').catch(() => {
    throw new Error(`${setting} cannot be read`);
  });
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const value = read(lines);
  if (value === undefined) throw new Error(`${setting} must hold ${expects}`);
  env[variable] = value;
}

/** What is set and where it came from, one line each. Never shows a secret. */
export function describeSettings(env: NodeJS.ProcessEnv, { variables }: LoadedConfig): string[] {
  const lines = new Map<string, string>();
  for (const { path, variable, kind } of SETTINGS) {
    const text = env[variable];
    if (!text?.trim()) continue;
    const source = variables.has(variable) ? 'file' : variable;
    const value = (kind.shown ?? kind.normal)(text);
    // Addresses can hold a login, also where none belongs.
    lines.set(path, `${path} = ${value.includes('@') ? '(set, not shown)' : value}  (${source})`);
    if (kind.knows?.(text) === false)
      lines.set(variable, `Warning: ${variable} has a value that it does not know`);
  }
  for (const [name, why] of Object.entries(ONLY_VARIABLES))
    if (env[name] !== undefined && !why.endsWith('clients')) lines.set(name, `${name} is set`);
  return [...lines.values()];
}

/** Variables that look like settings but are none, such as misspelled ones. */
export function unknownVariables(env: NodeJS.ProcessEnv): string[] {
  const known = new Set([
    ...SETTINGS.map(({ variable }) => variable),
    ...Object.keys(ONLY_VARIABLES),
  ]);
  return Object.keys(env).filter((name) => name.startsWith('AGENTBROWSER_') && !known.has(name));
}
