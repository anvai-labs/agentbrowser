import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chromiumSandboxEnabled,
  chromiumSandboxWarning,
  explainSandboxFailure,
} from './chromium-sandbox.js';
import { LoginBrowser, PlaywrightChromiumEngine } from './index.js';

const env = (value?: string) =>
  value === undefined ? {} : { AGENTBROWSER_CHROMIUM_SANDBOX: value };

describe('the setting', () => {
  it.each([
    ['darwin', undefined, true],
    ['win32', undefined, true],
    ['linux', undefined, false],
    ['linux', ' ', false],
    ['linux', '1', true],
    ['linux', 'true', true],
    ['darwin', '0', false],
    ['darwin', 'No', false],
  ] as const)('on %s with %s is %s', (platform, value, enabled) => {
    expect(chromiumSandboxEnabled(env(value), platform)).toBe(enabled);
    expect(chromiumSandboxWarning(env(value), platform) === undefined).toBe(enabled);
  });

  it('refuses a value it does not understand instead of guessing', () => {
    expect(() => chromiumSandboxEnabled(env('off'), 'darwin')).toThrow(
      'AGENTBROWSER_CHROMIUM_SANDBOX'
    );
  });
});

describe('extra launch flags', () => {
  const flags = (args: string, sandbox?: string) => ({
    AGENTBROWSER_CHROMIUM_ARGS: args,
    ...env(sandbox),
  });

  it.each(['--no-sandbox', '--mute-audio -no-sandbox', '--no-sandbox=1', '--single-process'])(
    '%s counts as off, with a warning',
    (args) => {
      expect(chromiumSandboxEnabled(flags(args), 'darwin')).toBe(false);
      expect(chromiumSandboxWarning(flags(args), 'darwin')).toContain('AGENTBROWSER_CHROMIUM_ARGS');
      expect(() => chromiumSandboxEnabled(flags(args, '1'), 'darwin')).toThrow('conflicts');
    }
  );

  it('leaves other flags alone', () => {
    expect(chromiumSandboxEnabled(flags('--mute-audio --no-sandbox-logs'), 'darwin')).toBe(true);
  });
});

describe('a bad value', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('fails when the engine or login browser is built, not per session', () => {
    vi.stubEnv('AGENTBROWSER_CHROMIUM_SANDBOX', 'off');
    expect(() => new PlaywrightChromiumEngine()).toThrow('AGENTBROWSER_CHROMIUM_SANDBOX');
    expect(() => new LoginBrowser({ profileDir: '/nonexistent' })).toThrow(
      'AGENTBROWSER_CHROMIUM_SANDBOX'
    );
    expect(() => new PlaywrightChromiumEngine({ browser: 'firefox' })).not.toThrow();
  });
});

describe('a sandbox that cannot start', () => {
  const crash = new Error('browserContext.newPage: Target crashed');
  it('names the setting, only when the sandbox was on', () => {
    expect(explainSandboxFailure(crash, true)).toMatchObject({
      code: 'ENGINE_UNSUPPORTED',
      message: expect.stringContaining('AGENTBROWSER_CHROMIUM_SANDBOX=0'),
    });
    expect(explainSandboxFailure(crash, false)).toBe(crash);
    const other = new Error('Target closed');
    expect(explainSandboxFailure(other, true)).toBe(other);
  });
});

describe('a real Chromium', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const commandLine = async () => {
    const launch = vi.spyOn(chromium, 'launch');
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({});
      const browser = await launch.mock.results[0]?.value;
      const cdp = await browser.newBrowserCDPSession();
      const { commandLine } = await cdp.send('SystemInfo.getInfo');
      return { args: commandLine.split(' '), diagnostics: session.diagnostics };
    } finally {
      await engine.close();
    }
  };

  it.skipIf(process.platform === 'linux')('runs sandboxed by default, and says so', async () => {
    vi.stubEnv('AGENTBROWSER_CHROMIUM_SANDBOX', undefined);
    const { args, diagnostics } = await commandLine();
    expect(args).not.toContain('--no-sandbox');
    expect(diagnostics).toMatchObject({ chromiumSandbox: 'on' });
  });

  it('runs without it only when told to, and says so', async () => {
    vi.stubEnv('AGENTBROWSER_CHROMIUM_SANDBOX', '0');
    const { args, diagnostics } = await commandLine();
    expect(args).toContain('--no-sandbox');
    expect(diagnostics).toMatchObject({ chromiumSandbox: 'off' });
  });
});
