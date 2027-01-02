/**
 * ADR-038: Obscura as an engine that sessions can ask for, to open and read public pages.
 *
 * Each session has its own process, started with the session's gateway as its proxy. Obscura does
 * not show all requests to who controls it, so rules cannot be applied in the browser.
 */

import { isAbsolute } from 'node:path';
import type {
  BrowserEngine,
  EngineCapabilities,
  EngineSession,
  EngineSessionOptions,
} from '@agentbrowser/engine';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { type ObscuraServer, startObscura } from './launcher.js';
import { PINNED_VERSION, requirePinned } from './pinned.js';
import { explainedBy, readOnlySession, unsupported } from './read-only.js';

const WARNINGS = [
  'Obscura is a preview. Some sites look different in it than in Chromium, or do not work.',
  'Pages get no live updates: WebSockets and server-sent events do not connect, and the page is not told.',
];

/** Obscura hides it. Chromium without a window does not, and neither do we (ADR-013). */
const SAY_AUTOMATED =
  "Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', { get: () => true, configurable: true });";

/** What a session may not ask for, and how to say so. */
function requireReadOnly(options: EngineSessionOptions): void {
  const {
    headless,
    cookies,
    allowServiceWorkers,
    downloadPolicy,
    requestPolicy,
    requestRecorder,
    userAgent,
  } = options;
  // First, because such sessions have a window unless they are told otherwise.
  if (requestPolicy)
    throw unsupported('a scope or a limit for page responses needs each request to be checked.');
  if (headless === false) throw unsupported('it has no window.');
  if (cookies?.length) throw unsupported('it takes no cookies.');
  if (allowServiceWorkers) throw unsupported('it runs no service workers.');
  if (downloadPolicy?.allow) throw unsupported('it downloads no files.');
  if (userAgent !== undefined) throw unsupported('its user agent is fixed.');
  if (requestRecorder) throw unsupported('it does not show all requests.');
}

export class ObscuraPreviewEngine implements BrowserEngine {
  readonly name = 'obscura';
  readonly version = PINNED_VERSION;
  private readonly running = new Set<ObscuraServer>();
  private readonly starting = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly binary: string) {
    // A bare name would be checked in this folder and then started from PATH.
    if (!isAbsolute(binary)) throw new Error('AGENTBROWSER_OBSCURA_PATH must be an absolute path');
  }

  /** Before the service starts: whether sessions can run this program at all. */
  check(): Promise<void> {
    return requirePinned(this.binary);
  }

  async capabilities(): Promise<EngineCapabilities> {
    return {
      supportsScreenshots: false,
      supportsPdf: false,
      supportsDownloads: false,
      supportsUploads: false,
      supportsJavascript: true,
      supportsWebgl: false,
      supportsVideo: false,
      supportsPersistentStorage: false,
      supportsAccessibilityTree: true,
      supportsCdp: false,
      egressProxy: true,
      supportedObservationModes: ['interactive', 'content', 'accessibility'],
      supportedActionTypes: [],
    };
  }

  controlPorts(): number[] {
    return [...this.running].map(({ port }) => port);
  }

  createSession(options: EngineSessionOptions): Promise<EngineSession> {
    const started = this.start(options);
    this.starting.add(started);
    void started.finally(() => this.starting.delete(started)).catch(() => {});
    return started;
  }

  private async start(options: EngineSessionOptions): Promise<EngineSession> {
    const { egressProxy: proxy } = options;
    if (proxy === undefined) throw unsupported('it needs AGENTBROWSER_EGRESS_GATEWAY=on.');
    requireReadOnly(options);
    if (this.closed) throw unsupported('the service is stopping.');
    const address = new URL(proxy.server);
    address.username = proxy.username;
    address.password = proxy.password;
    const server = await startObscura({
      binary: this.binary,
      proxy: address.href,
      // Its own rule knows loopback and private networks only as a whole. The gateway decides.
      args: ['--allow-private-network'],
    });
    this.running.add(server);
    void server.exited.then(() => this.running.delete(server));
    const browser = new PlaywrightChromiumEngine({
      cdpEndpoint: server.wsEndpoint,
      cdpHeaders: server.headers,
      startedWithProxy: true,
      explainNavigation: explainedBy(proxy),
      coordinateInput: false,
    });
    try {
      const session = await browser.createSession(options);
      await session.addInitScript?.(SAY_AUTOMATED);
      if (this.closed) throw unsupported('the service is stopping.');
      return readOnlySession(session, {
        warnings: WARNINGS,
        version: this.version,
        close: async (reason) => {
          // Not waited for first: a page can keep Obscura from ever answering. It fails when the
          // process ends before it is done, which is expected here.
          const closing = session.close(reason).catch(() => {});
          await server.stop();
          await closing;
          await browser.close().catch(() => {});
        },
      });
    } catch (error) {
      await server.stop();
      await browser.close().catch(() => {});
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.starting);
    await Promise.all([...this.running].map((server) => server.stop()));
  }
}
