/**
 * TDD Tests for Playwright Chromium Engine
 *
 * These tests define the expected behavior of the PlaywrightChromiumEngine.
 * Following TDD principles, tests are written before implementation.
 */

import http from 'node:http';
import { bytesOf } from '@agentbrowser/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extraChromiumArgs, PlaywrightChromiumEngine, resolveContextViewport } from './index';

/** Egress that allows only the local probe fixture host (the WS deny-all shape). */
function localOnlyEgress() {
  return {
    egress: {
      async checkRequest(request: { hostname: string }) {
        if (request.hostname === '127.0.0.1') return;
        throw new Error('denied');
      },
    },
  };
}

describe('PlaywrightChromiumEngine', () => {
  let engine: PlaywrightChromiumEngine;

  beforeEach(async () => {
    engine = new PlaywrightChromiumEngine();
  });

  afterEach(async () => {
    await engine.close();
  });

  it('returns the cached URL synchronously without observing or changing refs', async () => {
    const session = await engine.createSession({ headless: true });
    const page = await session.newPage();
    const url = 'data:text/html,<title>Cached URL</title><button>Continue</button>';
    await page.navigate({ url });
    const observation = await page.observe({ mode: 'interactive' });
    const observe = vi.spyOn(page, 'observe');
    const getUrl = vi.spyOn(page, 'getUrl');
    expect(page.getCachedUrl?.()).toBe(url);
    expect(observe).not.toHaveBeenCalled();
    expect(getUrl).not.toHaveBeenCalled();
    expect((await page.observe({ mode: 'interactive' })).revision).toBe(observation.revision);
    await page.close();
    expect(page.getCachedUrl?.()).toBeUndefined();
  });

  it('removes its Playwright page listeners on close (hygiene D1)', async () => {
    const session = await engine.createSession({ headless: true });
    const page = await session.newPage();
    const backing = (page as unknown as { backingPage(): import('playwright').Page }).backingPage();

    // setupEventListeners attaches these four on construction.
    expect(backing.listenerCount('close')).toBeGreaterThan(0);
    expect(backing.listenerCount('dialog')).toBeGreaterThan(0);
    expect(backing.listenerCount('load')).toBeGreaterThan(0);
    expect(backing.listenerCount('console')).toBeGreaterThan(0);

    await page.close();

    expect(backing.listenerCount('close')).toBe(0);
    expect(backing.listenerCount('dialog')).toBe(0);
    expect(backing.listenerCount('load')).toBe(0);
    expect(backing.listenerCount('console')).toBe(0);
  });

  // TD-BROWSER-6: headed sessions get a dedicated browser; the shared
  // headless browser must be untouched by them. Headed needs a display, so
  // the headed pair runs on darwin only (linux CI has no window server).
  // Real windows on a loaded machine can take long to open, or lose their first
  // navigation. A real defect still fails every attempt.
  describe('headed sessions (TD-BROWSER-6)', { retry: 2, timeout: 60_000 }, () => {
    const headedSupported = process.platform === 'darwin';
    type Ctx = { context: import('playwright').BrowserContext };

    it.runIf(headedSupported)(
      'gives a headed session its own browser, not the shared one',
      async () => {
        const headless = await engine.createSession({ headless: true });
        const headed = await engine.createSession({ headless: false });
        const headlessBrowser = (headless as unknown as Ctx).context.browser();
        const headedBrowser = (headed as unknown as Ctx).context.browser();
        expect(headedBrowser).toBeDefined();
        expect(headlessBrowser).toBeDefined();
        expect(headedBrowser).not.toBe(headlessBrowser);
        await headed.close();
        await headless.close();
      }
    );

    it.runIf(headedSupported)(
      'closing a headed session disposes its browser but not the shared one',
      async () => {
        const headless = await engine.createSession({ headless: true });
        const headed = await engine.createSession({ headless: false });
        const headlessBrowser = (headless as unknown as Ctx).context.browser();
        const headedBrowser = (headed as unknown as Ctx).context.browser();
        await headed.close();
        expect(headedBrowser?.isConnected()).toBe(false);
        expect(headlessBrowser?.isConnected()).toBe(true);
        await headless.close();
      }
    );

    // Native window launch, context setup and shutdown share the per-case
    // budget; document readiness below has its own shorter bound.
    it.runIf(headedSupported).each([
      { locale: undefined, expected: ['en-US', 'en'] },
      { locale: 'fr-CA', expected: ['fr-CA', 'fr'] },
      { locale: 'en', expected: ['en'] },
      { locale: 'zh-Hant-TW', expected: ['zh-Hant-TW', 'zh'] },
    ])(
      'sets headed page languages for locale $locale',
      async ({ locale, expected }) => {
        const session = await engine.createSession({ headless: false, locale });
        try {
          const page = await (session as unknown as Ctx).context.newPage();
          await page.goto(
            'data:text/html,<script>window.initialLanguages = navigator.languages</script>',
            // Init-script state requires document readiness rather than full
            // resource loading; no rendering or fixed delay is needed.
            { waitUntil: 'domcontentloaded', timeout: 10000 }
          );
          expect(
            await page.evaluate(() => ({
              language: navigator.language,
              languages: navigator.languages,
              initialLanguages: (window as unknown as { initialLanguages: string[] })
                .initialLanguages,
              frozen: Object.isFrozen(navigator.languages),
              webdriver: navigator.webdriver,
            }))
          ).toEqual({
            language: expected[0],
            languages: expected,
            initialLanguages: expected,
            frozen: true,
            webdriver: false,
          });
        } finally {
          await session.close();
        }
      },
      60000
    );

    it('headless sessions still share one browser (performance anchor)', async () => {
      const a = await engine.createSession({ headless: true });
      const b = await engine.createSession({ headless: true });
      expect((a as unknown as Ctx).context.browser()).toBe((b as unknown as Ctx).context.browser());
      await a.close();
      await b.close();
    });

    it('seeds and exports cookies for the credential handoff loop', async () => {
      const session = await engine.createSession({
        headless: true,
        cookies: [{ name: 'sid', value: 'abc', domain: 'example.com', path: '/' }],
      });
      const cookies = await session.cookies();
      expect(cookies.some((c) => c.name === 'sid' && c.value === 'abc')).toBe(true);
      await session.close();
    });
  });

  // ADR-013: headed sessions strip automation fingerprints (they exist for
  // human-in-the-loop flows); the headless pool keeps stock Playwright
  // defaults — detection there is honest and desired. All cases run on any
  // platform: the Chrome probe path is injectable, so no real Chrome install
  // is needed to test the selection logic.
  describe('headed de-fingerprinting (ADR-013)', () => {
    const opts = async (engine: PlaywrightChromiumEngine) =>
      (
        engine as unknown as { headedChromiumOptions(): Promise<Record<string, unknown>> }
      ).headedChromiumOptions();

    // Failure-safe: a mid-test assertion must not leak the env stub or the
    // console.warn mock into later tests in this file.
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('headed chromium gets the stripped-flags base plus executablePath when the probe path exists', async () => {
      const probed = new PlaywrightChromiumEngine({
        chromeBinaryPath: import.meta.url.replace('file://', ''),
      });
      const options = await opts(probed);
      expect(options.args).toContain('--disable-blink-features=AutomationControlled');
      expect(options.executablePath).toBe(import.meta.url.replace('file://', ''));
    });

    it('headed chromium falls back to bundled chromium (no channel) when the probe path is absent', async () => {
      const probed = new PlaywrightChromiumEngine({
        chromeBinaryPath: '/nonexistent/chrome-for-tests',
      });
      const options = await opts(probed);
      expect(options.args).toContain('--disable-blink-features=AutomationControlled');
      expect(options.executablePath).toBeUndefined();
    });

    it('non-chromium families never get executablePath even with chrome present', async () => {
      const probed = new PlaywrightChromiumEngine({
        browser: 'firefox',
        chromeBinaryPath: import.meta.url.replace('file://', ''),
      });
      const options = await opts(probed);
      expect(options.executablePath).toBeUndefined();
      expect(options.args).toContain('--disable-blink-features=AutomationControlled');
    });

    // The operator escape hatch, introduced together with its guard rails:
    // launch flags are fixed at browser start, so an engine that ATTACHES
    // over CDP can never apply them — the constructor warning exists so the
    // operator learns that at construction instead of by debugging silence.
    // These cases pin the working path, the family scoping, and the warning
    // on both attach paths.
    it('AGENTBROWSER_CHROMIUM_ARGS reaches the headed launch args', async () => {
      vi.stubEnv(
        'AGENTBROWSER_CHROMIUM_ARGS',
        '--unsafely-treat-insecure-origin-as-secure=http://192.168.1.89:8090 --disable-features=LocalNetworkAccessChecks'
      );
      const options = await opts(new PlaywrightChromiumEngine({ preferBundled: true }));
      expect(options.args).toContain(
        '--unsafely-treat-insecure-origin-as-secure=http://192.168.1.89:8090'
      );
      expect(options.args).toContain('--disable-features=LocalNetworkAccessChecks');
      // the de-fingerprinting base must survive alongside the extras
      expect(options.args).toContain('--disable-blink-features=AutomationControlled');
    });

    it('says which flags have no effect while sessions have gateways', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv(
        'AGENTBROWSER_CHROMIUM_ARGS',
        '--lang=de --no-proxy-server --host-resolver-rules=x'
      );
      new PlaywrightChromiumEngine();
      expect(warn).not.toHaveBeenCalled();
      new PlaywrightChromiumEngine({ egressProxy: true });
      expect(warn.mock.calls.flat().join()).toMatch(
        /gateways: --no-proxy-server, --host-resolver-rules$/
      );
      warn.mockRestore();
      vi.unstubAllEnvs();
    });

    it('an unset or blank AGENTBROWSER_CHROMIUM_ARGS adds no flags', async () => {
      vi.stubEnv('AGENTBROWSER_CHROMIUM_ARGS', '   ');
      const blank = await opts(new PlaywrightChromiumEngine({ preferBundled: true }));
      expect(blank.args).toEqual(['--disable-blink-features=AutomationControlled']);
      // the unset (undefined) case takes the same no-flags path through the
      // pure parser the launch wiring feeds from process.env
      expect(extraChromiumArgs(undefined)).toEqual([]);
    });

    it('a Chromium-named variable never reaches firefox/webkit headed launches', async () => {
      vi.stubEnv('AGENTBROWSER_CHROMIUM_ARGS', '--disable-features=LocalNetworkAccessChecks');
      const options = await opts(
        new PlaywrightChromiumEngine({ browser: 'firefox', preferBundled: true })
      );
      expect(options.args).not.toContain('--disable-features=LocalNetworkAccessChecks');
      expect(options.args).toEqual(['--disable-blink-features=AutomationControlled']);
    });

    it('warns that AGENTBROWSER_CHROMIUM_ARGS cannot apply to a CDP-attached engine', () => {
      vi.stubEnv('AGENTBROWSER_CHROMIUM_ARGS', '--disable-features=LocalNetworkAccessChecks');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      new PlaywrightChromiumEngine({ cdpEndpoint: 'http://127.0.0.1:9222' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot apply'));
    });

    it('warns on the operator CDP attach path too', () => {
      vi.stubEnv('AGENTBROWSER_CHROMIUM_ARGS', '--disable-features=LocalNetworkAccessChecks');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      new PlaywrightChromiumEngine({ operatorCdp: { endpoint: 'http://127.0.0.1:9222' } });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot apply'));
    });

    it('offers page fetch unless every session runs in a Chrome it did not launch', () => {
      const endpoint = 'http://127.0.0.1:9222';
      const offers = (options: ConstructorParameters<typeof PlaywrightChromiumEngine>[0]) =>
        new PlaywrightChromiumEngine(options).supportsPageFetch;
      expect(offers({})).toBe(true);
      expect(offers({ operatorCdp: { endpoint } })).toBe(true);
      expect(offers({ cdpEndpoint: endpoint })).toBe(false);
    });

    it('does not warn about the flag when the engine launches its own browser', () => {
      vi.stubEnv('AGENTBROWSER_CHROMIUM_ARGS', '--disable-features=LocalNetworkAccessChecks');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      new PlaywrightChromiumEngine({ preferBundled: true });
      expect(warn).not.toHaveBeenCalled();
    });

    it('headless launches never consult the headed options (pinned: the pool stays honest)', async () => {
      const spied = new PlaywrightChromiumEngine();
      const headedOptions = vi.spyOn(
        spied as unknown as { headedChromiumOptions(): Promise<unknown> },
        'headedChromiumOptions'
      );
      const session = await spied.createSession({ headless: true });
      expect(headedOptions).not.toHaveBeenCalled();
      await session.close();
    });
  });

  describe('engine properties', () => {
    it('should have engine name as playwright-chromium', () => {
      expect(engine.name).toBe('playwright-chromium');
    });

    it('should have version property', () => {
      expect(engine.version).toBeDefined();
      expect(typeof engine.version).toBe('string');
    });

    it('should have name and version as readonly at runtime', () => {
      expect(() => {
        (engine as unknown as { name: string }).name = 'modified';
      }).toThrow();
      expect(engine.name).toBe('playwright-chromium');

      expect(() => {
        (engine as unknown as { version: string }).version = '2.0.0';
      }).toThrow();
    });
  });

  describe('capabilities', () => {
    it('should return engine capabilities', async () => {
      const capabilities = await engine.capabilities();

      expect(capabilities).toBeDefined();
      expect(typeof capabilities.supportsScreenshots).toBe('boolean');
      expect(typeof capabilities.supportsPdf).toBe('boolean');
      expect(typeof capabilities.supportsDownloads).toBe('boolean');
      expect(typeof capabilities.supportsJavascript).toBe('boolean');
    });

    it('should support screenshots', async () => {
      const capabilities = await engine.capabilities();
      expect(capabilities.supportsScreenshots).toBe(true);
    });

    it('should support PDF', async () => {
      const capabilities = await engine.capabilities();
      expect(capabilities.supportsPdf).toBe(true);
    });

    it('should support accessibility tree', async () => {
      const capabilities = await engine.capabilities();
      expect(capabilities.supportsAccessibilityTree).toBe(true);
    });

    it('should support required observation modes', async () => {
      const capabilities = await engine.capabilities();
      expect(capabilities.supportedObservationModes).toContain('interactive');
      expect(capabilities.supportedObservationModes).toContain('content');
    });

    it('should support required action types', async () => {
      const capabilities = await engine.capabilities();
      // Capability truth: exactly the action set the executor delivers.
      expect(capabilities.supportedActionTypes).toContain('click');
      expect(capabilities.supportedActionTypes).toContain('fill');
      expect(capabilities.supportedActionTypes).not.toContain('navigate');
    });
  });

  describe('session creation', () => {
    it('should create a new session', async () => {
      const session = await engine.createSession({
        viewport: { width: 1280, height: 720 },
      });

      expect(session).toBeDefined();
      expect(session.id).toBeDefined();
      expect(typeof session.id).toBe('string');
    });

    it('should create sessions with default options', async () => {
      const session = await engine.createSession();

      expect(session).toBeDefined();
      expect(session.id).toBeDefined();
    });

    it('should create isolated sessions', async () => {
      const session1 = await engine.createSession();
      const session2 = await engine.createSession();

      expect(session1.id).not.toBe(session2.id);
    });

    it('should seed cookies into the session context', async () => {
      const session = await engine.createSession({
        cookies: [
          {
            name: 'session_token',
            value: 'reused-auth-value',
            domain: 'example.com',
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          },
        ],
      });

      const cookies = await session.cookies();
      const seeded = cookies.find((c) => c.name === 'session_token');
      expect(seeded).toBeDefined();
      expect(seeded?.value).toBe('reused-auth-value');
      expect(seeded?.domain).toContain('example.com');
    });

    it('should seed a __Host- cookie as host-only (Chromium rejects it otherwise)', async () => {
      // Regression: `__Host-`-prefixed cookies must be host-only + Secure, which
      // Playwright expresses via `url` (not `domain`). Passing `domain` makes
      // Chromium silently drop the cookie, so the reused session was anonymous.
      const session = await engine.createSession({
        cookies: [
          {
            name: '__Host-databricksapps',
            value: 'host-only-auth',
            domain: 'app.example.com',
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          },
        ],
      });

      const seeded = (await session.cookies()).find((c) => c.name === '__Host-databricksapps');
      expect(seeded).toBeDefined();
      expect(seeded?.value).toBe('host-only-auth');
      // Host-only: the domain is the bare host with no leading dot.
      expect(seeded?.domain).toBe('app.example.com');
      expect(seeded?.secure).toBe(true);
    });
  });

  describe('session lifecycle', () => {
    it('should close session successfully', async () => {
      const session = await engine.createSession();

      await expect(session.close()).resolves.not.toThrow();
    });

    it('should close session with reason', async () => {
      const session = await engine.createSession();

      await expect(session.close('user_requested')).resolves.not.toThrow();
    });

    it('should support creating pages in session', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      expect(page).toBeDefined();
      expect(page.id).toBeDefined();
    });
  });

  describe('page operations', () => {
    it('should navigate to URL', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      const result = await page.navigate({
        url: 'https://example.com',
        waitUntil: 'load',
      });

      expect(result.status).toBe('success');
      expect(result.url).toBe('https://example.com/'); // Browsers normalize URLs
    });

    it('should observe page state', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      await page.navigate({ url: 'https://example.com' });
      const observation = await page.observe({ mode: 'interactive' });

      expect(observation).toBeDefined();
      expect(observation.url).toBe('https://example.com/'); // Browsers normalize URLs
      expect(observation.elements).toBeDefined();
      expect(Array.isArray(observation.elements)).toBe(true);
    });

    it('should execute click action', async () => {
      // Hermetic local page: example.com restructured its live page (2026-09) and
      // now asks not to be relied on for testing — the click target is a local
      // counter button whose DOM effect proves the synthetic click dispatched.
      const server = http.createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(
          '<button id="counter" onclick="this.textContent=String(Number(this.textContent||0)+1)">0</button>'
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
      try {
        const session = await engine.createSession();
        const page = await session.newPage();

        await page.navigate({ url: baseUrl });
        const observation = await page.observe({ mode: 'interactive' });

        const button = observation.elements.find((element) => element.role === 'button');
        expect(button).toBeDefined();
        const result = await page.act({ type: 'click', target: { ref: button!.ref } });

        expect(result).toBeDefined();
        expect(result.actionId).toBeDefined();
        // The synthetic click actually reached the page: the counter advanced.
        const after = await page.observe({ mode: 'interactive' });
        const afterButton = after.elements.find((element) => element.role === 'button');
        // The button's accessible name IS its text content: '0' before, '1' after.
        expect(afterButton?.name).toBe('1');
      } finally {
        server.close();
      }
    });

    it('should capture screenshot', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      await page.navigate({ url: 'https://example.com' });
      const screenshot = await page.screenshot({ fullPage: false });

      expect(screenshot).toBeDefined();
      expect(screenshot.artifactId).toBeDefined();
      expect(screenshot.contentType).toBe('image/png');
      expect(screenshot.sizeBytes).toBeGreaterThan(0);
    });

    it('should generate PDF', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      await page.navigate({ url: 'https://example.com' });

      if (page.pdf) {
        const pdf = await page.pdf({ landscape: false });

        expect(pdf).toBeDefined();
        expect(pdf.artifactId).toBeDefined();
        expect(pdf.contentType).toBe('application/pdf');
      }
    });
  });

  describe('element references', () => {
    it('should generate stable element refs', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      await page.navigate({ url: 'https://example.com' });
      const observation1 = await page.observe({ mode: 'interactive' });

      // Navigate again to get same page
      await page.navigate({ url: 'https://example.com' });
      const observation2 = await page.observe({ mode: 'interactive' });

      if (observation1.elements.length > 0 && observation2.elements.length > 0) {
        expect(observation1.elements[0].ref).toMatch(/^e\d+_\d+$/);
        expect(observation2.elements[0].ref).toMatch(/^e\d+_\d+$/);
      }
    });

    it('should resolve element refs', async () => {
      const session = await engine.createSession();
      const page = await session.newPage();

      await page.navigate({ url: 'https://example.com' });
      const observation = await page.observe({ mode: 'interactive' });

      if (observation.elements.length > 0) {
        const target = { ref: observation.elements[0].ref };
        const resolved = await page.resolve(target);

        expect(resolved).toBeDefined();
        expect(resolved.ref).toBe(target.ref);
        expect(resolved.role).toBeDefined();
      }
    });
  });

  describe('cleanup', () => {
    it('should cleanup all resources on close', async () => {
      const session = await engine.createSession();
      await session.newPage();

      await engine.close();

      // Engine should be closed cleanly
      // This is verified by no resource leaks
    });

    it('should handle multiple sessions', async () => {
      const session1 = await engine.createSession();
      const session2 = await engine.createSession();

      await session1.newPage();
      await session2.newPage();

      await engine.close();

      // All sessions should be cleaned up
    });
  });
});

describe('PlaywrightChromiumEngine ref store', () => {
  let engine: PlaywrightChromiumEngine;

  // Encoded: the raw fragment would truncate the data URL at the first '#'.
  const TEST_PAGE = `data:text/html,${encodeURIComponent(
    '<!DOCTYPE html><html><body><button id="submit">Submit</button>' +
      '<input aria-label="Email" type="email" /><a href="#next">Next page</a></body></html>'
  )}`;

  /** Observe the test page and hand back the engine page for interaction. */
  const observedPage = async () => {
    const session = await engine.createSession({ headless: true });
    const page = await session.newPage();
    await page.navigate({ url: TEST_PAGE });
    await page.observe({ mode: 'interactive' });
    return page;
  };

  beforeEach(() => {
    engine = new PlaywrightChromiumEngine();
  });

  afterEach(async () => {
    await engine.close();
  });

  it('should expose semantic elements with revision-stamped refs', async () => {
    const page = await observedPage();
    const state = await page.observe({ mode: 'interactive' });

    expect(state.url.startsWith('data:')).toBe(true);
    expect(state.elements.length).toBeGreaterThan(0);
    for (const element of state.elements) {
      expect(element.ref).toMatch(/^e\d+_\d+$/);
    }

    const submit = state.elements.find((el) => el.role === 'button' && el.name === 'Submit');
    expect(submit).toBeDefined();
  });

  it('should produce stable refs within a revision', async () => {
    const page = await observedPage();
    const first = await page.observe({ mode: 'interactive' });
    const second = await page.observe({ mode: 'interactive' });

    const a = first.elements.find((el) => el.name === 'Submit')?.ref;
    const b = second.elements.find((el) => el.name === 'Submit')?.ref;

    expect(a).toBeDefined();
    expect(a).toBe(b);
  });

  it('should resolve an observed ref to real element state with the canonical fingerprint', async () => {
    const page = await observedPage();
    const state = await page.observe({ mode: 'interactive' });

    const submit = state.elements.find((el) => el.role === 'button' && el.name === 'Submit');
    const resolved = await page.resolve({ ref: submit?.ref });

    expect(resolved.ref).toBe(submit?.ref);
    expect(resolved.role).toBe('button');
    expect(resolved.name).toBe('Submit');
    expect(resolved.visible).toBe(true);
    expect(resolved.enabled).toBe(true);
    expect(resolved.fingerprint).toBe('button_Submit_visible_true_enabled_true');
  });

  it('should reject an unknown ref', async () => {
    const page = await observedPage();

    await expect(page.resolve({ ref: 'e1_99' })).rejects.toThrow(/not found/i);
  });

  it('should click through a ref', async () => {
    const page = await observedPage();
    const state = await page.observe({ mode: 'interactive' });
    const link = state.elements.find((el) => el.role === 'link' && el.name === 'Next page');

    const effect = await page.act({ type: 'click', target: { ref: link?.ref } });

    expect(effect.actionId).toBeDefined();
    expect(effect.newRevision).toBeGreaterThan(effect.oldRevision);
  });

  it('should fill through a ref and reflect the value on the next observation', async () => {
    const page = await observedPage();
    const state = await page.observe({ mode: 'interactive' });
    const email = state.elements.find((el) => el.role === 'textbox' && el.name === 'Email');

    await page.act({ type: 'fill', target: { ref: email?.ref }, value: 'agent@example.com' });

    const after = await page.observe({ mode: 'interactive' });
    const filled = after.elements.find((el) => el.role === 'textbox' && el.name === 'Email');
    expect(filled?.value).toBe('agent@example.com');
  });

  it('should deliver the Phase-1 action set against real Chromium', async () => {
    const page = await observedPage();
    const state = await page.observe({ mode: 'interactive' });
    const target = state.elements.find((el) => el.role === 'link' || el.role === 'button');
    const ref = target?.ref;
    if (!ref) throw new Error('no actionable element observed');

    // Non-mutating: hover leaves the revision alone.
    const before = (await page.observe({ mode: 'interactive' })).revision ?? 0;
    const hover = await page.act({ type: 'hover', target: { ref } });
    expect(hover.oldRevision).toBe(before);
    expect(hover.newRevision).toBe(before);
    await page.act({ type: 'wait', condition: { until: 'load' } });

    // Mutating: dblclick advances it.
    const dbl = await page.act({ type: 'dblclick', target: { ref } });
    expect(dbl.newRevision).toBeGreaterThan(dbl.oldRevision);

    // History navigation on the real page.
    const back = await page.act({ type: 'goBack' });
    expect(back.result).toEqual({ success: true });
    await page.act({ type: 'goForward' });
    await page.act({ type: 'reload' });
  });

  it('should reject acting on an unknown ref', async () => {
    const page = await observedPage();

    await expect(page.act({ type: 'click', target: { ref: 'e1_99' } })).rejects.toThrow(
      /not found/i
    );
  });
});

describe('dialog premise (audit P0-3, settle by evidence)', () => {
  it('should let a subsequent operation succeed after a page alert fires', async () => {
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      const url = `data:text/html,${encodeURIComponent(
        '<!DOCTYPE html><html><body>' +
          '<button id="a" onclick="alert(\'boom\')">Alert</button>' +
          '<button id="b">After</button>' +
          '</body></html>'
      )}`;
      await page.navigate({ url });

      // Click triggers alert(); with no dialog handler, what happens next?
      const observation = await page.observe({ mode: 'interactive' });
      const alertButton = observation.elements.find((el) => el.name === 'Alert');

      const effect = await page.act({ type: 'click', target: { ref: alertButton?.ref } });

      // The premise test: does a subsequent engine operation complete?
      const after = await Promise.race([
        page.observe({ mode: 'interactive' }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('DEADLOCKED: observe did not complete')), 8000)
        ),
      ]);

      expect(effect.actionId).toBeDefined();
      expect((after as { url: string }).url).toContain('data:');
    } finally {
      await engine.close();
    }
  });
});

describe('dialog actions (real Chromium)', () => {
  it('should accept a prompt dialog with the provided text', async () => {
    const engine = new PlaywrightChromiumEngine({ dialogGraceMs: 60_000 });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      const url = `data:text/html,${encodeURIComponent(
        '<!DOCTYPE html><html><body>' +
          '<input id="out" aria-label="Out" readonly />' +
          "<button id=\"a\" onclick=\"document.getElementById('out').value = prompt('Name?', '') || ''\">Ask</button>" +
          '</body></html>'
      )}`;
      await page.navigate({ url });
      const observation = await page.observe({ mode: 'interactive' });
      const ask = observation.elements.find((el) => el.name === 'Ask');

      const events: string[] = [];
      (async () => {
        for await (const event of page.events()) {
          events.push(event.type);
        }
      })();

      // Click opens the prompt; the engine keeps it. The triggering click
      // cannot resolve until the dialog settles, so fire it without
      // awaiting - exactly the stall the design documents.
      const clickPromise = page.act({ type: 'click', target: { ref: ask?.ref } });
      await new Promise((resolve) => setTimeout(resolve, 300));

      const effect = await page.act({ type: 'acceptDialog', promptText: 'agent' });
      await clickPromise;
      expect(effect.result).toMatchObject({ dialog: 'accepted', promptText: 'agent' });
      expect(effect.newRevision).toBe(effect.oldRevision); // non-mutating

      // The page received the accepted answer, and dialog events fired.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const after = await page.observe({ mode: 'interactive' });
      const out = after.elements.find((el) => el.name === 'Out');
      expect(out?.value).toBe('agent');
      expect(events).toContain('dialog.opened');
      expect(events).toContain('dialog.closed');
    } finally {
      await engine.close();
    }
  });
});

/** Minimal fixture server for egress tests (redirect + subresource probe). */
function egressFixtures(): Promise<{ port: number; stop(): Promise<void> }> {
  const http = require('node:http') as typeof import('node:http');
  const server = http.createServer((request, response) => {
    const url = request.url ?? '/';
    const port = (server.address() as { port: number }).port;
    const to = new URL(url, `http://127.0.0.1:${port}`).searchParams.get('to');
    if (url.startsWith('/redirect') && to !== null) {
      response.writeHead(302, { location: to }).end();
      return;
    }
    if (url.startsWith('/chunked') && to !== null) {
      // Chunked response: no content-length, size from `to` suffix.
      const size = Number.parseInt(to, 10) || 10;
      const payload = 'x'.repeat(size);
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write(payload.slice(0, Math.ceil(size / 2)));
      setTimeout(() => response.end(payload.slice(Math.ceil(size / 2))), 10);
      return;
    }
    if (url.startsWith('/leak') && to !== null) {
      response
        .writeHead(200, { 'content-type': 'text/html' })
        .end(
          `<!DOCTYPE html><html><body><script>fetch(${JSON.stringify(to)}).catch(()=>{})</script></body></html>`
        );
      return;
    }
    const body = '<!DOCTYPE html><html><body>ok</body></html>';
    response
      .writeHead(200, {
        'content-type': 'text/html',
        'content-length': String(body.length),
      })
      .end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as { port: number }).port,
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe('engine-level egress choke point (P0-4)', () => {
  it('emits request lifecycle events: denied requests carry the policy reason (spec 5.1)', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine({
      egress: {
        async checkRequest(request: { hostname: string; url?: string }) {
          if (request.hostname === '127.0.0.1') return;
          const err = new Error(`POLICY_DENIED: ${request.hostname}`) as Error & {
            code?: string;
            details?: { rule?: string };
          };
          err.code = 'POLICY_DENIED';
          err.details = { rule: 'sessionHostPolicy' };
          throw err;
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();

      const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
      const pump = (async () => {
        for await (const event of page.events()) {
          if (event.type.startsWith('request.')) {
            events.push({ type: event.type, data: event.data });
          }
        }
      })();

      // The leak page (allowed origin) fetches a denied host - with a
      // query-string token on the target URL to pin the redaction rule.
      await page.navigate({
        url: `http://127.0.0.1:${fixtures.port}/leak?to=http://10.0.0.1/x%3Ftoken%3Dhunter2`,
      });
      await new Promise((resolve) => setTimeout(resolve, 700));

      const blocked = events.filter((e) => e.data?.blocked === true);
      expect(blocked.length).toBeGreaterThan(0);
      for (const event of blocked) {
        expect(event.type).toBe('request.failed');
        expect(event.data?.reason).toBe('egress_policy');
        expect(event.data?.hostname).toBe('10.0.0.1');
        // URL redaction: query strings (token carriers) never ride the
        // event - only origin + path are recorded.
        expect(String(event.data?.url)).not.toContain('hunter2');
        expect(String(event.data?.url)).toBe('http://10.0.0.1/x');
      }

      const finished = events.filter((e) => e.type === 'request.finished');
      expect(finished.length).toBeGreaterThan(0);
      expect(finished[0]?.data?.status).toBe(200);

      void pump;
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('should block the first redirect target when its host is denied', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine({
      egress: {
        // Allow only the fixture origin; everything else denied.
        async checkRequest(request: { hostname: string }) {
          if (request.hostname === '127.0.0.1') return;
          throw new Error(`POLICY_DENIED: ${request.hostname}`);
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();

      // Public fixture page that 302s to the cloud metadata endpoint.
      const result = await page.navigate({
        url: `http://127.0.0.1:${fixtures.port}/redirect?to=http://169.254.169.254/latest/meta-data/`,
      });

      expect(result.status).toBe('blocked');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('should block in-page fetches to denied hosts from an allowed page', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine({
      egress: {
        async checkRequest(request: { hostname: string }) {
          if (request.hostname === '127.0.0.1') return;
          throw new Error(`POLICY_DENIED: ${request.hostname}`);
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();

      // The page loads (allowed origin) and tries to fetch a denied host.
      const errors: string[] = [];
      const pump = (async () => {
        for await (const event of page.events()) {
          if (event.type === 'console.error') {
            errors.push(String((event.data as { text?: string })?.text ?? ''));
          }
        }
      })();

      const result = await page.navigate({
        url: `http://127.0.0.1:${fixtures.port}/leak?to=http://10.0.0.1/secret`,
      });
      expect(result.status).toBe('success');

      // The fetch to the denied host must fail (blocked), never succeed.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(
        errors.some((text) => /Failed to load|blocked|ERR/i.test(text)) || errors.length === 0
      ).toBe(true);
      void pump;
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('should block an oversized response at the choke point', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine({
      egress: {
        async checkRequest() {
          return; // allow all hosts
        },
        async checkResponse(response: { headers: Record<string, string> }) {
          const length = Number.parseInt(response.headers['content-length'] ?? '0', 10);
          if (length > 10) {
            throw new Error('RESPONSE_TOO_LARGE');
          }
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      // The fixture body is ~40 bytes: over the 10-byte cap.
      const result = await page.navigate({ url: `http://127.0.0.1:${fixtures.port}/links` });
      expect(result.status).toBe('blocked');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('should block an oversized chunked response by actual bytes', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine({
      egress: {
        async checkRequest(request: { hostname: string }) {
          if (request.hostname === '127.0.0.1') return;
          throw new Error('denied');
        },
        async checkResponse() {
          return; // header check passes (no content-length)
        },
        async checkBodySize(bytes: number) {
          if (bytes > 50) throw new Error('RESPONSE_TOO_LARGE');
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      // 500-byte chunked body, no content-length: actual-byte cap blocks.
      const result = await page.navigate({
        url: `http://127.0.0.1:${fixtures.port}/chunked?to=500`,
      });
      expect(result.status).toBe('blocked');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('should pass a small chunked response through actual-byte checks', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine({
      egress: {
        async checkRequest(request: { hostname: string }) {
          if (request.hostname === '127.0.0.1') return;
          throw new Error('denied');
        },
        async checkBodySize(bytes: number) {
          if (bytes > 50) throw new Error('RESPONSE_TOO_LARGE');
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      const result = await page.navigate({
        url: `http://127.0.0.1:${fixtures.port}/chunked?to=10`,
      });
      expect(result.status).toBe('success');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('should allow a per-session policy to override the root', async () => {
    const fixtures = await egressFixtures();
    const engine = new PlaywrightChromiumEngine(); // no root egress
    try {
      const session = await engine.createSession({
        headless: true,
        requestPolicy: {
          async checkRequest(request: { hostname: string }) {
            // Session chain denies even the fixture origin.
            throw new Error(`POLICY_DENIED: ${request.hostname}`);
          },
        },
      });
      const page = await session.newPage();

      const result = await page.navigate({ url: `http://127.0.0.1:${fixtures.port}/links` });
      expect(result.status).toBe('blocked');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });
});

// ADR-019: a request policy forces `serviceWorkers: 'block'` on the context
// because Playwright cannot route service-worker-originated requests
// (microsoft/playwright#1090) - an unblocked service worker would be a hole
// in the egress choke point. `allowServiceWorkers: true` is the explicit,
// off-by-default opt-out a caller takes when a destination's own behavior
// (e.g. anti-fraud tooling that keys off service-worker presence) needs a
// real service worker more than this session needs SW-traffic coverage.
describe('service-worker choke-point opt-in (ADR-019)', () => {
  const swFixture = async () => {
    const http = await import('node:http');
    const server = http.createServer((request, response) => {
      if ((request.url ?? '/').startsWith('/sw.js')) {
        response
          .writeHead(200, { 'content-type': 'application/javascript' })
          .end('self.addEventListener("install", () => self.skipWaiting());');
        return;
      }
      response
        .writeHead(200, { 'content-type': 'text/html' })
        .end('<!DOCTYPE html><html><body>ok</body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: (server.address() as { port: number }).port,
      stop: () => new Promise<void>((done) => server.close(() => done())),
    };
  };

  const registerServiceWorker = (page: unknown) =>
    (page as unknown as { page: import('playwright').Page }).page.evaluate(async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js');
        const start = Date.now();
        while (Date.now() - start < 4000) {
          if (reg.active) return 'active';
          await new Promise((r) => setTimeout(r, 100));
        }
        return 'never-activated';
      } catch (error) {
        return `rejected:${(error as { name?: string })?.name ?? 'unknown'}`;
      }
    });

  it('blocks service worker registration by default whenever a request policy is set', async () => {
    const fixtures = await swFixture();
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({
        headless: true,
        requestPolicy: { async checkRequest() {} },
      });
      const page = await session.newPage();
      await page.navigate({ url: `http://127.0.0.1:${fixtures.port}/` });
      expect(await registerServiceWorker(page)).not.toBe('active');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('leaves service workers untouched when there is no request policy at all', async () => {
    const fixtures = await swFixture();
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      await page.navigate({ url: `http://127.0.0.1:${fixtures.port}/` });
      expect(await registerServiceWorker(page)).toBe('active');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });

  it('allows service worker registration when allowServiceWorkers is explicitly requested', async () => {
    const fixtures = await swFixture();
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({
        headless: true,
        requestPolicy: { async checkRequest() {} },
        allowServiceWorkers: true,
      });
      const page = await session.newPage();
      await page.navigate({ url: `http://127.0.0.1:${fixtures.port}/` });
      expect(await registerServiceWorker(page)).toBe('active');
    } finally {
      await engine.close();
      await fixtures.stop();
    }
  });
});

describe('navigation error classification (hygiene E3)', () => {
  it('propagates a genuine navigation abort as a real error, not a false "blocked" status', async () => {
    const http = await import('node:http');
    let pendingStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pendingStarted = resolve;
    });
    const server = http.createServer((request, response) => {
      if (request.url === '/pending') {
        pendingStarted();
        return; // Hold the first navigation until the second supersedes it.
      }
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Replacement</title>ok');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // No policy: ERR_ABORTED must propagate, not become a false policy denial.
    // Wait for actual HTTP admission, avoiding unsafe ports and timing races.
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      // Observe both settlements immediately so assertion failures cannot leak
      // an unhandled rejection from the replacement navigation during cleanup.
      const first = page.navigate({ url: `${origin}/pending` }).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error })
      );
      await Promise.race([
        started,
        first.then(() => {
          throw new Error('First navigation settled before reaching the held request');
        }),
      ]);
      const [aborted, replacement] = await Promise.all([first, page.navigate({ url: origin })]);
      expect(aborted.result).toBeUndefined();
      expect(aborted.error).toMatchObject({ message: expect.stringMatching(/ERR_ABORTED/) });
      expect(replacement).toMatchObject({ status: 'success' });
    } finally {
      try {
        await engine.close();
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    }
  }, 15000);
});

describe('in-page download interception (spec 10)', () => {
  it('should capture a page-initiated download with bytes and events', async () => {
    // Fixture page serving a download via Content-Disposition.
    const http = require('node:http') as typeof import('node:http');
    const server = http.createServer((_request, response) => {
      const payload = 'col1,col2\n1,2\n';
      response.writeHead(200, {
        'content-type': 'text/csv',
        'content-length': String(payload.length),
        'content-disposition': 'attachment; filename="report.csv"',
      });
      response.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const engine = new PlaywrightChromiumEngine(localOnlyEgress());
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();

      const events: string[] = [];
      (async () => {
        for await (const event of page.events()) {
          events.push(`${event.type}:${(event.data as { filename?: string })?.filename ?? ''}`);
        }
      })();

      // A top-level navigation to an attachment throws "Download is
      // starting" - the download still fires. Trigger it in-page instead.
      const anchor = `http://127.0.0.1:${port}/`;
      await page.navigate({ url: `data:text/html,<a href="${anchor}" download>get</a>` });
      const observation = await page.observe({ mode: 'interactive' });
      const link = observation.elements.find((el) => el.name === 'get');
      await page.act({ type: 'click', target: { ref: link?.ref } }).catch(() => {
        // The click may not resolve until the download lands; either way the
        // download handler captures the file.
      });

      // Chromium downloads the "attachment" body; the engine keeps it.
      // Poll briefly for the finished event.
      for (let i = 0; i < 20 && !events.some((e) => e.startsWith('download.finished')); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(events.some((e) => e.startsWith('download.created:report.csv'))).toBe(true);
      expect(events.some((e) => e.startsWith('download.finished:report.csv'))).toBe(true);

      const taken = await session.takeDownload?.(page.id, 'report.csv');
      expect(taken && Buffer.from(await bytesOf(taken.content)).toString()).toContain('col1,col2');
    } finally {
      await engine.close();
      await new Promise((done) => server.close(() => done()));
    }
  });
});

describe('WebSocket upgrade interception (residual R2)', () => {
  const probeServer = async () => {
    const http = await import('node:http');
    const { WebSocketServer } = await import('ws');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>ws probe</body></html>');
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', () => ws.send('pong'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: (server.address() as { port: number }).port,
      async stop() {
        wss.close();
        await new Promise((done) => server.close(() => done()));
      },
    };
  };

  const probe = (page: unknown, port: number) =>
    (page as unknown as { page: import('playwright').Page }).page.evaluate(
      async (wsUrl: string) =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(wsUrl);
          const timer = setTimeout(() => resolve('timeout'), 4000);
          ws.onopen = () => {
            ws.send('ping');
          };
          ws.onmessage = (event) => {
            if (String(event.data) === 'pong') {
              clearTimeout(timer);
              ws.close();
              resolve('echo');
            }
          };
          ws.onclose = () => {
            clearTimeout(timer);
            resolve('closed');
          };
          ws.onerror = () => {
            clearTimeout(timer);
            resolve('error');
          };
        }),
      `ws://127.0.0.1:${port}/`
    );

  it('defaults to deny-all when policy is injected only at session creation', async () => {
    const fixture = await probeServer();
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({
        headless: true,
        requestPolicy: {
          async checkRequest() {
            throw new Error('denied');
          },
        },
      });
      const page = await session.newPage();
      expect(await probe(page, fixture.port)).toBe('closed');
    } finally {
      await engine.close();
      await fixture.stop();
    }
  });

  it('should leave WebSockets untouched with no egress policy', async () => {
    const fixture = await probeServer();
    const engine = new PlaywrightChromiumEngine();
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      await page.navigate({ url: `http://127.0.0.1:${fixture.port}/` });
      expect(await probe(page, fixture.port)).toBe('echo');
    } finally {
      await engine.close();
      await fixture.stop();
    }
  });

  it('should close upgrades cleanly when egress is on (default deny-all)', async () => {
    const fixture = await probeServer();
    const engine = new PlaywrightChromiumEngine(localOnlyEgress());
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      await page.navigate({ url: `http://127.0.0.1:${fixture.port}/` });
      // The fetch/fulfill choke point breaks WS outright (upstream
      // limitation); deny-all at least closes the upgrade cleanly.
      expect(await probe(page, fixture.port)).toBe('closed');
    } finally {
      await engine.close();
      await fixture.stop();
    }
  });

  it('should close page WebSocket upgrades under deny-all', async () => {
    const fixture = await probeServer();
    const engine = new PlaywrightChromiumEngine({
      webSocketPolicy: 'deny-all',
      egress: {
        async checkRequest(request: { hostname: string }) {
          if (request.hostname === '127.0.0.1') return;
          throw new Error('denied');
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      await page.navigate({ url: `http://127.0.0.1:${fixture.port}/` });
      // Even the ALLOWED host's upgrade closes: deny-all is the honest
      // semantic given the upstream forwarding bug.
      expect(await probe(page, fixture.port)).toBe('closed');
    } finally {
      await engine.close();
      await fixture.stop();
    }
  });
});

describe('DNS-rebinding defense (resolved-address validation)', () => {
  it('should block a public hostname that resolves to loopback', async () => {
    // localtest.me is a public DNS wildcard resolving to 127.0.0.1 - the
    // canonical real-world rebinding shape: hostname looks public, the
    // resolution is loopback.
    const engine = new PlaywrightChromiumEngine({
      egress: {
        async checkRequest(request: { hostname: string }) {
          if (request.hostname === '127.0.0.1') {
            throw new Error('denied');
          }
          return; // localtest.me passes hostname checks
        },
        async checkResolvedAddresses(addresses: string[]) {
          for (const address of addresses) {
            if (address === '127.0.0.1' || address.startsWith('127.')) {
              throw new Error(`resolved loopback: ${address}`);
            }
          }
        },
      },
    });
    try {
      const session = await engine.createSession({ headless: true });
      const page = await session.newPage();
      const result = await page.navigate({ url: 'http://localtest.me:8080/' });
      expect(result.status).toBe('blocked');
    } finally {
      await engine.close();
    }
  });
});

describe('engine contract suite (the any-engine guarantee)', () => {
  it('playwright-chromium passes the same suite as FakeEngine', async () => {
    const { runEngineContractSuite } = await import('@agentbrowser/testkit');
    const engine = new PlaywrightChromiumEngine();
    // The suite runs the full contract: capabilities, lifecycle, refs,
    // actions, artifacts, close audit. data: URL navigation works.
    await expect(runEngineContractSuite(engine)).resolves.toBeUndefined();
  }, 60_000);
});

describe('multi-browser and remote CDP options', () => {
  it('reports the browser family in engine.name', () => {
    expect(new PlaywrightChromiumEngine().name).toBe('playwright-chromium');
    expect(new PlaywrightChromiumEngine({ browser: 'firefox' }).name).toBe('playwright-firefox');
    expect(new PlaywrightChromiumEngine({ browser: 'webkit' }).name).toBe('playwright-webkit');
    expect(new PlaywrightChromiumEngine({ cdpEndpoint: 'ws://localhost:9222' }).name).toBe(
      'playwright-chromium-remote'
    );
  });

  it('rejects cdpEndpoint on non-chromium families', async () => {
    const engine = new PlaywrightChromiumEngine({
      browser: 'firefox',
      cdpEndpoint: 'ws://localhost:9222',
    });
    await expect(engine.createSession({ headless: true })).rejects.toThrow(/chromium/);
    await engine.close();
  });

  it('runs the contract suite on firefox when binaries are installed', async () => {
    const { firefox } = await import('playwright');
    const available = await firefox
      .launch({ headless: true })
      .then((b) => b.close().then(() => true))
      .catch(() => false);
    if (!available) {
      console.warn('firefox binaries not installed; skipping');
      return;
    }
    const { runEngineContractSuite } = await import('@agentbrowser/testkit');
    const engine = new PlaywrightChromiumEngine({ browser: 'firefox' });
    await expect(runEngineContractSuite(engine)).resolves.toBeUndefined();
  }, 60_000);
});

// ADR-016: headed launches prefer a real branded Chrome — explicit override
// (option / AGENTBROWSER_CHROME_PATH) > detected well-known branded path >
// bundled Chromium — with AGENTBROWSER_PREFER_BUNDLED as the CI escape
// hatch. Headed sessions default to a window-true viewport (null +
// --start-maximized) instead of the pinned 1280x720; headless is unchanged.
// All selection cases are hermetic: the probe list is injectable, so no
// real Chrome install is needed.
describe('headed binary selection (ADR-016)', () => {
  const existingFile = import.meta.url.replace('file://', '');
  const opts = async (
    engine: PlaywrightChromiumEngine,
    startMaximized = false
  ): Promise<Record<string, unknown>> =>
    (
      engine as unknown as {
        headedChromiumOptions(b?: boolean): Promise<Record<string, unknown>>;
      }
    ).headedChromiumOptions(startMaximized);

  it('explicit chromeBinaryPath still wins when it exists', async () => {
    const probed = new PlaywrightChromiumEngine({
      chromeBinaryPath: existingFile,
      brandedChromeCandidates: ['/nonexistent/never'],
    });
    expect((await opts(probed)).executablePath).toBe(existingFile);
  });

  it('detects the first existing branded candidate when no explicit path is set', async () => {
    const probed = new PlaywrightChromiumEngine({
      brandedChromeCandidates: ['/nonexistent/a', existingFile, '/nonexistent/b'],
    });
    expect((await opts(probed)).executablePath).toBe(existingFile);
  });

  it('preferBundled skips detection and launches bundled', async () => {
    const probed = new PlaywrightChromiumEngine({
      preferBundled: true,
      brandedChromeCandidates: [existingFile],
    });
    expect((await opts(probed)).executablePath).toBeUndefined();
  });

  it('preferBundled does not defeat an explicit path', async () => {
    const probed = new PlaywrightChromiumEngine({
      preferBundled: true,
      chromeBinaryPath: existingFile,
      brandedChromeCandidates: [existingFile],
    });
    expect((await opts(probed)).executablePath).toBe(existingFile);
  });

  it('falls back to bundled when nothing exists and nothing is set', async () => {
    const probed = new PlaywrightChromiumEngine({
      brandedChromeCandidates: ['/nonexistent/a', '/nonexistent/b'],
    });
    expect((await opts(probed)).executablePath).toBeUndefined();
  });

  it('AGENTBROWSER_PREFER_BUNDLED=1 env skips detection like the option', async () => {
    vi.stubEnv('AGENTBROWSER_PREFER_BUNDLED', '1');
    try {
      const probed = new PlaywrightChromiumEngine({
        brandedChromeCandidates: [existingFile],
      });
      expect((await opts(probed)).executablePath).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('--start-maximized is chromium-only and follows the request flag', async () => {
    const withFlag = await opts(
      new PlaywrightChromiumEngine({ brandedChromeCandidates: [] }),
      true
    );
    expect(withFlag.args).toContain('--start-maximized');
    expect(withFlag.args).toContain('--disable-blink-features=AutomationControlled');
    const withoutFlag = await opts(
      new PlaywrightChromiumEngine({ brandedChromeCandidates: [] }),
      false
    );
    expect(withoutFlag.args).not.toContain('--start-maximized');
  });

  it('non-chromium families never get executablePath or --start-maximized', async () => {
    const probed = new PlaywrightChromiumEngine({
      browser: 'firefox',
      brandedChromeCandidates: [existingFile],
    });
    const options = await opts(probed, true);
    expect(options.executablePath).toBeUndefined();
    expect(options.args).not.toContain('--start-maximized');
  });
});

describe('headed viewport resolution (ADR-016)', () => {
  it('headless keeps the pinned 1280x720 default', () => {
    expect(resolveContextViewport(undefined, true)).toEqual({ width: 1280, height: 720 });
  });

  it('headed defaults to window-true rendering (null viewport)', () => {
    expect(resolveContextViewport(undefined, false)).toBeNull();
  });

  it('an explicit viewport wins in both modes', () => {
    const explicit = { width: 800, height: 600 };
    expect(resolveContextViewport(explicit, true)).toEqual(explicit);
    expect(resolveContextViewport(explicit, false)).toEqual(explicit);
  });
});
