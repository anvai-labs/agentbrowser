import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { policyDocumentFromEnvironment } from '@agentbrowser/policy-engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkConfig } from './config-check.js';
import { ConfigError, loadConfig } from './config-file.js';
import { ONLY_VARIABLES, SETTINGS } from './config-settings.js';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const posix = process.platform !== 'win32';
const KEY = 'agent-key-0123456789abcdef';
const OPERATOR = 'operator-key-0123456789abcdef';

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'config-'));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

async function file(name: string, content: unknown): Promise<string> {
  const path = join(folder, name);
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content), {
    mode: 0o600,
  });
  return path;
}
const withConfig = async (
  config: unknown,
  env: NodeJS.ProcessEnv = {}
): Promise<NodeJS.ProcessEnv> => ({
  AGENTBROWSER_CONFIG_FILE: await file('config.json', config),
  ...env,
});
const load = async (config: unknown, variables: NodeJS.ProcessEnv = {}) => {
  const env = await withConfig(config, variables);
  await loadConfig(env);
  return env;
};

/** One acceptable value for each setting. */
const inbox = resolve('/inbox');
const EXAMPLE = {
  profile: 'hosted',
  listen: {
    host: '127.0.0.1',
    port: 5710,
    allowedHosts: ['a.example', 'b.example'],
    corsOrigins: ['https://app.example'],
    allowUnauthenticated: false,
  },
  access: {
    policyFile: resolve('/etc/policy.json'),
    apiKeysFile: '',
    operatorKeysFile: resolve('/etc/operator'),
    policyAdminKeyFile: resolve('/etc/policy-admin'),
    grantsFile: resolve('/etc/grants'),
  },
  browser: {
    executable: resolve('/opt/chrome'),
    preferBundled: true,
    sandbox: false,
    arguments: ['--one', '--two=2'],
    assumeDisplay: true,
    obscura: resolve('/opt/obscura'),
  },
  network: {
    gateway: true,
    upstreamProxyFile: '',
    upstreamProxyNames: 'proxy',
  },
  uploads: { folders: [inbox, resolve('/out')] },
  downloads: {
    folders: [inbox],
    maxBytes: 20_000_000,
    clamd: 'tcp://127.0.0.1:3310',
    clamdAllowRemote: false,
    hook: [resolve('/bin/scan'), '-v'],
  },
  sessions: { mode: 'bounty', defaultTtlMs: 1000, defaultIdleTimeoutMs: 1000 },
  loginBrowser: { enabled: true, profileFolder: resolve('/login'), launchTimeoutMs: 6000 },
  attach: {
    endpoint: 'http://127.0.0.1:9444',
    allowUnenforcedEgress: true,
    profileHint: 'work',
    hostHint: 'desk',
  },
  journal: {
    folder: resolve('/j'),
    anchorFolder: resolve('/a'),
    keyFile: resolve('/k'),
    historyFile: resolve('/h'),
    restoreGeneration: 'one',
    acceptUntil: '2028-01-01T00:00:00Z',
    namespace: 'main',
    maxRecords: 10,
  },
  engagement: { folder: resolve('/e'), maxBytes: 2 ** 21 },
  artifacts: { maxTotalBytes: 2 ** 26, inlineMaxBytes: 0 },
  observations: {
    snapshotTimeoutMs: 100,
    emptyDomMinText: 1,
    emptyDomMinNodes: 1,
    nestedMaxTopElements: 1,
  },
  log: { level: 'warn' },
};
const example = async () => {
  const config = structuredClone(EXAMPLE);
  config.access.apiKeysFile = await file('keys', `# agents\n${KEY}:local\nother-key:local\n`);
  config.network.upstreamProxyFile = await file('proxy', 'http://user:secret@proxy.example:3128\n');
  return config;
};

describe('the configuration file', () => {
  it('fills in the variable of every setting', async () => {
    const env = await load(await example());
    expect(env).toMatchObject({
      PORT: '5710',
      AGENTBROWSER_HOSTED: 'true',
      AGENTBROWSER_PROFILE: 'hosted',
      AGENTBROWSER_ALLOWED_HOSTS: 'a.example,b.example',
      AGENTBROWSER_EGRESS_GATEWAY: 'on',
      AGENTBROWSER_CHROMIUM_SANDBOX: '0',
      AGENTBROWSER_CHROMIUM_ARGS: '--one --two=2',
      AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS: 'true',
      AGENTBROWSER_UPLOAD_ROOTS: [inbox, resolve('/out')].join(delimiter),
      AGENTBROWSER_DOWNLOAD_HOOK: JSON.stringify([resolve('/bin/scan'), '-v']),
      AGENTBROWSER_API_KEYS: `${KEY}:local,other-key:local`,
      AGENTBROWSER_UPSTREAM_PROXY: 'http://user:secret@proxy.example:3128',
    });
    for (const { variable } of SETTINGS) expect(env[variable], variable).toBeDefined();
    expect(await load({ profile: 'local' })).toMatchObject({
      AGENTBROWSER_PROFILE: 'local',
      AGENTBROWSER_HOSTED: 'false',
    });
  });

  it('changes nothing without a file', async () => {
    const env = { PORT: '5710', AGENTBROWSER_LOG_LEVEL: 'Warn' };
    const before = { ...env };
    await loadConfig(env);
    expect(env).toEqual(before);
  });

  it('accepts a variable that says the same, and refuses one that says something else', async () => {
    const same = {
      AGENTBROWSER_HOSTED: '1',
      AGENTBROWSER_EGRESS_GATEWAY: 'on',
      AGENTBROWSER_ALLOW_UNAUTHENTICATED_BIND: 'No',
      AGENTBROWSER_ALLOWED_HOSTS: ' a.example , b.example',
      AGENTBROWSER_CHROMIUM_ARGS: '--one   --two=2',
      AGENTBROWSER_LOG_LEVEL: 'WARN',
      PORT: '',
    };
    const env = await load(await example(), same);
    expect(env.PORT).toBe('5710');

    const refusal = load(
      { listen: { port: 5710 }, profile: 'hosted', browser: { sandbox: true } },
      { PORT: '5711', AGENTBROWSER_PROFILE: 'local', AGENTBROWSER_CHROMIUM_SANDBOX: '0' }
    );
    await expect(refusal).rejects.toThrow(
      'listen.port in the configuration file and the variable PORT'
    );
    await expect(refusal).rejects.toThrow('AGENTBROWSER_PROFILE');
    await expect(refusal).rejects.toThrow('AGENTBROWSER_CHROMIUM_SANDBOX');
    await expect(refusal).rejects.not.toThrow('5711');
  });

  it.each([
    ['HOSTED', 'no', { profile: 'hosted' }],
    ['EGRESS_GATEWAY', '1', { network: { gateway: true } }],
    ['CLAMD_ALLOW_REMOTE', 'true', { downloads: { clamdAllowRemote: true } }],
    ['LOGIN_BROWSER', 'true', { loginBrowser: { enabled: true } }],
    ['PREFER_BUNDLED', 'yes', { browser: { preferBundled: true } }],
    ['MODE', 'BOUNTY', { sessions: { mode: 'bounty' } }],
  ])(
    'does not take %s=%s, which its parser does not know, for agreement',
    async (name, text, config) => {
      await expect(load(config, { [`AGENTBROWSER_${name}`]: text })).rejects.toThrow('disagree');
    }
  );

  it.each([
    '{"uploads": {"folders": ["/tmp/x"]}, "uploads": {}}',
    '{"listen": {"port": 1, "p\\u006frt": 2}}',
  ])('refuses a name that appears twice: %s', async (text) => {
    await expect(load(text)).rejects.toThrow('twice in one place');
  });

  it('accepts the same name in different places', async () => {
    await load({ log: { level: 'info' }, listen: { allowedHosts: ['"listen": {', 'listen'] } });
  });

  it.each([
    [{ listn: {} }, 'Unknown setting: "listn"'],
    [{ listen: { prot: 1 } }, 'Unknown setting: "listen.prot"'],
    [{ 'listen.port': 5710 }, 'Unknown setting: "listen.port"'],
    [{ __proto__x: 1 }, 'Unknown setting'],
    [{ listen: 5710 }, 'listen must be an object'],
    [{ listen: { port: '5710' } }, 'listen.port must be a whole number from 1 to 65535'],
    [{ listen: { port: 0 } }, 'listen.port must be'],
    [{ profile: 'Local' }, 'profile must be "local" or "hosted"'],
    [{ uploads: { folders: [] } }, 'uploads.folders must be a list with at least one entry'],
    [{ uploads: { folders: ['relative'] } }, 'uploads.folders must be'],
    [{ uploads: { folders: [`/a${delimiter}/`] } }, 'uploads.folders must be'],
    [{ listen: { allowedHosts: ['a,b'] } }, 'listen.allowedHosts must be'],
    [{ browser: { arguments: ['--a --b'] } }, 'browser.arguments must be'],
    [{ browser: { executable: '/a\u0000b' } }, 'browser.executable must be'],
    [{ browser: { sandbox: null } }, 'browser.sandbox must be true or false'],
    [{ network: { upstreamProxy: 'http://u:hunter2@p.example' } }, 'without a password'],
    [{ access: { apiKeys: 'x' } }, 'Unknown setting'],
    [[], 'must be a JSON object'],
    ['{"access": hunter2', 'is not valid JSON'],
  ])('refuses %j', async (config, message) => {
    const refusal = load(config);
    await expect(refusal).rejects.toThrow(message);
    await expect(refusal).rejects.toBeInstanceOf(ConfigError);
    await expect(refusal).rejects.not.toThrow('hunter2');
  });

  it('must be a file that others cannot change', async () => {
    const env = (path: string) => ({ AGENTBROWSER_CONFIG_FILE: path });
    await expect(loadConfig(env('config.json'))).rejects.toThrow('absolute path');
    await expect(loadConfig(env(join(folder, 'none')))).rejects.toThrow('does not exist');
    if (!posix) return;
    const shared = await withConfig({});
    chmodSync(shared.AGENTBROWSER_CONFIG_FILE as string, 0o666);
    await expect(loadConfig(shared)).rejects.toThrow('can be changed by every user');
  });
});

describe('files that hold secrets', () => {
  it('are refused when others can read them, or when nobody knows which secret counts', async () => {
    const keys = await file('keys', `${KEY}:local`);
    await expect(
      loadConfig({ AGENTBROWSER_API_KEYS_FILE: keys, AGENTBROWSER_API_KEYS: 'a:local' })
    ).rejects.toThrow('AGENTBROWSER_API_KEYS and AGENTBROWSER_API_KEYS_FILE are both set');
    const env = { AGENTBROWSER_API_KEYS_FILE: keys, AGENTBROWSER_API_KEYS: '' };
    await loadConfig(env);
    expect(env.AGENTBROWSER_API_KEYS).toBe(`${KEY}:local`);
    if (!posix) return;
    chmodSync(keys, 0o640);
    await expect(loadConfig({ AGENTBROWSER_API_KEYS_FILE: keys })).rejects.toThrow('chmod 600');
  });

  it.each(['', '# nothing', 'no-tenant', `${KEY}:a,b:c`])(
    'must hold keys, not %j',
    async (text) => {
      const refusal = loadConfig({ AGENTBROWSER_API_KEYS_FILE: await file('keys', text) });
      await expect(refusal).rejects.toThrow('must hold one key:tenant on each line');
      await expect(refusal).rejects.not.toThrow(KEY);
    }
  );
});

it('covers every variable that the service reads', () => {
  const known = new Set([
    ...SETTINGS.map(({ variable }) => variable),
    ...Object.keys(ONLY_VARIABLES),
  ]);
  const found = new Set<string>();
  const sources = (name: string) =>
    readdirSync(join(PACKAGES, name, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.ts') && !/\.test\.ts$|test-support/.test(path))
      .map((path) => readFileSync(join(PACKAGES, name, 'src', path), 'utf8'));
  const outside = [
    'benchmarks',
    'cli',
    'engine-obscura',
    'mcp-server',
    'sdk-typescript',
    'testkit',
  ];
  for (const name of readdirSync(PACKAGES))
    if (!outside.includes(name))
      for (const text of sources(name))
        for (const [, variable] of text.matchAll(/(?:env\.|')(AGENTBROWSER_[A-Z_]+)(?='|\b)/g))
          found.add(variable as string);
  expect(found.size).toBeGreaterThan(40);
  // The service sets this one itself, for a program that it starts.
  known.add('AGENTBROWSER_PRIVATE_PATH');
  expect([...found].filter((name) => !known.has(name))).toEqual([]);
});

it('is documented, setting by setting', () => {
  const docs = readFileSync(join(PACKAGES, '../docs/operations.md'), 'utf8');
  for (const { path, variable } of SETTINGS)
    expect(docs, path).toMatch(new RegExp(`\\| \`${path}\` \\|.*\`${variable}\``));
});

describe('config check', () => {
  it('prints what is set and where it came from, without secrets', async () => {
    const env = await withConfig(
      {
        listen: { port: 5710 },
        access: { apiKeysFile: await file('keys', `${KEY}:local`) },
        network: { gateway: true },
      },
      {
        AGENTBROWSER_LOG_LEVEL: 'WARN',
        AGENTBROWSER_UPSTREAM_PROXY: 'http://user:hunter2@proxy.example:3128',
        AGENTBROWSER_UPLOAD_ROOT: '/typo',
      }
    );
    const before = { ...env };
    const { lines, problems } = await checkConfig(env);
    expect(problems).toEqual([]);
    expect(lines).toEqual(
      expect.arrayContaining([
        'listen.port = 5710  (file)',
        'network.gateway = true  (file)',
        'log.level = warn  (AGENTBROWSER_LOG_LEVEL)',
        'network.upstreamProxy = (set, not shown)  (AGENTBROWSER_UPSTREAM_PROXY)',
        'Warning: AGENTBROWSER_UPLOAD_ROOT is not a setting of this version',
      ])
    );
    expect(lines.join()).not.toMatch(new RegExp(`${KEY}|hunter2`));
    expect(env).toEqual(before);
  });

  it('makes no keys for the local profile, but says where they will be', async () => {
    const env = await withConfig(
      { profile: 'local' },
      { HOME: folder, XDG_STATE_HOME: folder, LOCALAPPDATA: folder }
    );
    const { lines, problems } = await checkConfig(env);
    expect(problems).toEqual([]);
    expect(lines).toContain('profile = local  (file)');
    expect(lines.join()).toMatch(/Keys and decisions: in .*, made at the first start/);
    expect(readdirSync(folder)).toEqual(['config.json']);
  });

  it.each([
    [{ profile: 'local', listen: { host: '0.0.0.0' } }, 'HOST must stay a loopback address'],
    [{ listen: { host: '0.0.0.0' } }, 'without authentication'],
    [
      { network: { upstreamProxy: 'http://p.example:1' } },
      'requires AGENTBROWSER_EGRESS_GATEWAY=on',
    ],
    [{ network: { upstreamProxy: 'ftp://p.example' } }, 'AGENTBROWSER_UPSTREAM_PROXY must be'],
    [{ browser: { obscura: resolve('/o') } }, 'requires AGENTBROWSER_EGRESS_GATEWAY=on'],
    [{ loginBrowser: { enabled: true } }, 'requires AGENTBROWSER_OPERATOR_KEYS_FILE'],
    [{ access: { grantsFile: resolve('/g') } }, 'requires AGENTBROWSER_OPERATOR_KEYS_FILE'],
    [{ access: { policyFile: resolve('/no/such') } }, 'cannot read or parse the policy file'],
    [{ access: { operatorKeysFile: resolve('/no/such') } }, 'no such file'],
    [{ attach: { endpoint: 'http://127.0.0.1:9444' } }, 'requires both'],
    [{ downloads: { clamd: 'nonsense' } }, 'AGENTBROWSER_CLAMD must be'],
    [{ downloads: { clamd: 'tcp://scan.example:3310' } }, 'names another machine'],
    [{ downloads: { hook: [resolve('/no/such')] } }, 'does not name a file'],
    [{ journal: { historyFile: resolve('/h') } }, 'requires the durable journal configuration'],
    [{ sessions: { defaultTtlMs: 86_400_001 } }, 'sessions.defaultTtlMs must be'],
    [{ journal: { namespace: 'x' } }, 'the durable journal requires'],
    [{ engagement: { maxBytes: 2 ** 21 } }, 'requires AGENTBROWSER_ENGAGEMENT_DIR'],
    [
      { browser: { sandbox: true, arguments: ['--no-sandbox'] } },
      'conflicts with a flag in AGENTBROWSER_CHROMIUM_ARGS',
    ],
    [{ listen: { corsOrigins: ['nonsense'] } }, 'AGENTBROWSER_CORS_ORIGINS has an entry'],
  ])('finds what would stop a start: %j', async (config, message) => {
    const { problems } = await checkConfig(await withConfig(config, { HOME: folder }));
    expect(problems.join('\n')).toContain(message);
  });

  it('finds what is wrong with files, and with older variables', async () => {
    const operators = await file('operator', `${OPERATOR}:local`);
    const keys = await file('keys', `${KEY}:local`);
    const grants = (path: string) => ({
      access: { grantsFile: path, operatorKeysFile: operators, apiKeysFile: keys },
    });
    const found = async (config: unknown, env: NodeJS.ProcessEnv = {}) =>
      (await checkConfig(await withConfig(config, { HOME: folder, ...env }))).problems.join('\n');
    expect(await found(grants(join(folder, 'grants')))).toBe('');
    expect(await found(grants(join(folder, 'none', 'grants')))).toContain('does not exist');
    expect(await found(grants(await file('damaged', 'nonsense')))).toContain(
      'Cannot use the grant'
    );
    expect(await found({}, { AGENTBROWSER_APPROVAL_POLICY: '{"rules":5}' })).toContain('Invalid');
    expect(await found({ profile: 'local' }, { HOME: 'relative', XDG_STATE_HOME: '' })).toContain(
      posix ? 'no folder for its keys' : ''
    );
    // One bad file is one problem.
    const broken = await file('broken', 'nonsense');
    const report = await checkConfig(
      await withConfig({
        access: { ...grants(join(folder, 'g')).access, operatorKeysFile: broken },
      })
    );
    expect(report.problems).toHaveLength(1);
    if (!posix) return;
    await mkdir(join(folder, 'agentbrowser', 'operator'), { recursive: true });
    chmodSync(join(folder, 'agentbrowser', 'operator'), 0o755);
    expect(await found({ profile: 'local' }, { XDG_STATE_HOME: folder })).toContain(
      'Other users of this machine can open'
    );
  });

  it('shows no secret that stands in the wrong place', async () => {
    const config = {
      browser: { arguments: ['--proxy-server=http://u:hunter2@p:1', '--mute-audio'] },
      downloads: { hook: [process.execPath, '--token=hunter2'], clamd: 'tcp://u:hunter2@h:1' },
      attach: { endpoint: 'http://u:hunter2@127.0.0.1:9444' },
      listen: { corsOrigins: ['https://u:hunter2@x.example'] },
      access: { policyFile: await file('keys', 'hunter2hunter2:local') },
    };
    const { lines, problems } = await checkConfig(await withConfig(config, { HOME: folder }));
    expect([...lines, ...problems].join('\n')).not.toContain('hunter2');
    expect(lines).toContain('browser.arguments = --proxy-server=… --mute-audio  (file)');
    expect(lines).toContain(`downloads.hook = ${process.execPath} and 1 more  (file)`);
  });

  it('warns about a variable whose value has no effect', async () => {
    const env = {
      HOME: folder,
      AGENTBROWSER_LOGIN_BROWSER: 'true',
      AGENTBROWSER_LOG_LEVEL: 'loud',
    };
    const { lines } = await checkConfig(env);
    expect(lines).toContain(
      'Warning: AGENTBROWSER_LOGIN_BROWSER has a value that it does not know'
    );
    expect(lines).toContain('Warning: AGENTBROWSER_LOG_LEVEL has a value that it does not know');
  });

  it('names every problem at once', async () => {
    const { problems } = await checkConfig(
      await withConfig({ loginBrowser: { enabled: true }, downloads: { clamd: 'nonsense' } })
    );
    expect(problems).toHaveLength(2);
  });
});

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

describe('the program', () => {
  const run = (args: string[], env: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: folder, ...env },
    });
    const output = { text: '' };
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        output.text += data;
      });
    return { child, output, exit: once(child, 'exit') };
  };

  it('checks a file and says by its exit code whether a start would work', async () => {
    const good = run(['config', 'check', await file('good.json', { listen: { port: 5710 } })], {});
    expect((await good.exit)[0]).toBe(0);
    expect(good.output.text).toContain('listen.port = 5710  (file)');
    const bad = run(['config', 'check', await file('bad.json', { listen: { prot: 1 } })], {});
    expect((await bad.exit)[0]).toBe(1);
    expect(bad.output.text).toContain('Unknown setting: "listen.prot"');
  }, 30_000);

  it('starts with the settings of the file', async () => {
    const port = await freePort();
    const env = await withConfig(
      {
        listen: { port },
        access: {
          apiKeysFile: await file('keys', `${KEY}:local`),
          operatorKeysFile: await file('operator', `${OPERATOR}:local`),
        },
      },
      { AGENTBROWSER_SKIP_ENGINE_PREFLIGHT: '1' }
    );
    const { child, output, exit } = run([], env);
    try {
      await expect.poll(() => output.text, { timeout: 30_000 }).toContain('Server listening');
      const ask = (key: string) =>
        fetch(`http://127.0.0.1:${port}/v1/sessions`, {
          headers: { authorization: `Bearer ${key}` },
        });
      expect((await ask('wrong')).status).toBe(401);
      expect((await ask(KEY)).status).not.toBe(401);
      expect(output.text).not.toMatch(new RegExp(`${KEY}|${OPERATOR}`));
    } finally {
      child.kill();
      await exit;
    }
  }, 60_000);

  it('starts the local profile with a policy file, as the documentation shows', async () => {
    const port = await freePort();
    const config = {
      profile: 'local',
      listen: { port },
      access: { policyFile: await file('policy.json', policyDocumentFromEnvironment({})) },
      network: { gateway: true },
      uploads: { folders: [folder] },
      downloads: { folders: [folder] },
    };
    const own = { XDG_STATE_HOME: folder, LOCALAPPDATA: folder };
    const env = await withConfig(config, { ...own, AGENTBROWSER_SKIP_ENGINE_PREFLIGHT: '1' });
    expect((await checkConfig({ HOME: folder, ...env })).problems).toEqual([]);
    const { child, output, exit } = run([], env);
    try {
      await expect.poll(() => output.text, { timeout: 30_000 }).toContain('Server listening');
    } finally {
      child.kill();
      await exit;
    }
  }, 60_000);
});
