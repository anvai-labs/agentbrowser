/**
 * FakeEngine - In-memory implementation for contract testing
 *
 * This is a TDD implementation of the BrowserEngine interface that doesn't
 * require a real browser. It's used for contract testing and development.
 */

import type {
  ActionEffect,
  BrowserEngine,
  CapturedArtifact,
  EngineAction,
  EngineCapabilities,
  EngineEvent,
  EngineEventType,
  EnginePage,
  EngineSession,
  EngineSessionOptions,
  EngineTarget,
  ExtractionRequest,
  ExtractionResult,
  NavigationRequest,
  NavigationResult,
  NewPageOptions,
  NormalizedCookie,
  ObservationRequest,
  PdfRequest,
  RawElement,
  RawPageState,
  ResolvedTarget,
  ScreenshotRequest,
} from '@agentbrowser/engine';
import { EngineError } from '@agentbrowser/engine';
import {
  DELIVERED_ACTION_TYPES,
  DELIVERED_OBSERVATION_MODES,
  isRefTarget,
  type RefTarget,
} from '@agentbrowser/protocol';

/**
 * The ref form of an action's target, or undefined. FakeEngine addresses
 * elements by observed refs only: near-text targeting (TD-BROWSER-18 gap 6)
 * is a geometric resolution performed by live engines, refused at act().
 */
function refTargetOf(action: EngineAction): RefTarget | undefined {
  return action.target !== undefined && isRefTarget(action.target) ? action.target : undefined;
}

const NEAR_TEXT_UNSUPPORTED =
  'FakeEngine resolves ref targets only; near-text targeting needs a real engine';

/**
 * Fake engine for testing
 */
export class FakeEngine implements BrowserEngine {
  private _name = 'fake-engine';
  private _version = '1.0.0';

  private sessions: Map<string, FakeSession> = new Map();
  private sessionCounter = 0;

  get name(): string {
    return this._name;
  }

  get version(): string {
    return this._version;
  }

  async capabilities(): Promise<EngineCapabilities> {
    return {
      supportsScreenshots: true,
      supportsPdf: true,
      supportsDownloads: true,
      supportsUploads: true,
      supportsJavascript: true,
      supportsWebgl: false,
      supportsVideo: false,
      supportsPersistentStorage: true,
      supportsAccessibilityTree: true,
      supportsCdp: false,
      // Nothing is in or around another element here.
      exactTarget: true,
      // No network traffic, so every (zero) request outcome is recorded.
      requestRecording: true,
      supportedObservationModes: [...DELIVERED_OBSERVATION_MODES],
      supportedActionTypes: DELIVERED_ACTION_TYPES.filter(
        (type) => type !== 'clickAt' && type !== 'uploadAt'
      ),
    };
  }

  async createSession(options: EngineSessionOptions): Promise<EngineSession> {
    const sessionId = `fake-session-${this.sessionCounter++}`;
    const session = new FakeSession(sessionId, options);
    this.sessions.set(sessionId, session);
    return session;
  }

  async close(): Promise<void> {
    // Close all sessions
    for (const session of this.sessions.values()) {
      await session.close();
    }
    this.sessions.clear();
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getSession(sessionId: string): FakeSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Get a page's test handle for injecting state. Test-only surface: real
   * engines never expose their pages this way. Accepts either the engine's own
   * page id or a composite id that embeds it (e.g. `pg_1_fake-page-0`).
   */
  getFakePage(sessionId: string, pageId: string): FakePage | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return undefined;
    }
    const direct = session.getFakePage(pageId);
    if (direct) {
      return direct;
    }
    for (const page of session.getPageHandles()) {
      if (pageId.endsWith(`_${page.id}`)) {
        return page;
      }
    }
    return undefined;
  }

  /** Engine-internal session ids, for tests that need to reach into a page. */
  getSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  /** The fake session object, for tests asserting engine-side state (cookies). */
  getFakeSession(sessionId: string) {
    return this.sessions.get(sessionId);
  }
}

/**
 * Fake session for testing
 */
class FakeSession implements EngineSession {
  readonly id: string;
  private _pages: Map<string, FakePage> = new Map();
  private pageCounter = 0;
  private closed = false;
  private options: EngineSessionOptions;

  constructor(id: string, options: EngineSessionOptions) {
    this.id = id;
    this.options = options;
  }

  async newPage(options?: NewPageOptions): Promise<EnginePage> {
    if (this.closed) {
      throw new Error('Session is closed');
    }

    const pageId = `fake-page-${this.pageCounter++}`;
    const pageOptions = options ? { ...options } : undefined;
    const page = new FakePage(pageId, this.options, pageOptions);
    this._pages.set(pageId, page);
    page.registerRemoval(() => this._pages.delete(pageId));
    page.attachSession(this);
    return page;
  }

  /**
   * Emulate window.open from `openerPageId`: create a popup page in this
   * session and announce page.created on the opener's event stream.
   */
  async openPopup(openerPageId: string): Promise<FakePage> {
    if (this.closed) {
      throw new Error('Session is closed');
    }
    const opener = this._pages.get(openerPageId);
    if (!opener) {
      throw new Error(`Unknown opener page: ${openerPageId}`);
    }
    const popup = (await this.newPage()) as FakePage;
    opener.emitEvent('page.created', {
      openerPageId,
      pageId: popup.id,
      url: 'about:blank',
    });
    return popup;
  }

  async pages(): Promise<EnginePage[]> {
    return Array.from(this._pages.values());
  }

  /** TD-BROWSER-16 phase 6: the operator handoff's writes, recorded. */
  private readonly _cookies: NormalizedCookie[] = [];
  /** ADR-033: once replaced, the create-time seed is gone like a cleared jar. */
  private seedReplaced = false;
  /** TD-BROWSER-16 phase 6: init scripts applied to the live session. */
  readonly initScripts: string[] = [];

  async cookies(): Promise<NormalizedCookie[]> {
    // Create-time seeds (previously dropped) and live handoff writes, so the
    // cookie floor checks and the handoff tests observe real state. After a
    // reseed the jar was CLEARED — the seeds are gone.
    return [...(this.seedReplaced ? [] : (this.options.cookies ?? [])), ...this._cookies];
  }

  async addCookies(cookies: NormalizedCookie[]): Promise<void> {
    this._cookies.push(...cookies.map((cookie) => ({ ...cookie })));
  }

  /** ADR-033 live reseed: replacement semantics — the jar is cleared first. */
  private replaceFailures = 0;
  /** Test hook: make the next replaceCookies throw AFTER clearing (the ADR's
   * partial-outcome case: old authority must die, nothing replays). */
  failNextReplace(): void {
    this.replaceFailures += 1;
  }

  private replaceRefusals = 0;
  /** Test hook: make the next replaceCookies refuse BEFORE touching the jar. */
  refuseNextReplace(): void {
    this.replaceRefusals += 1;
  }

  async replaceCookies(cookies: NormalizedCookie[]): Promise<void> {
    if (this.replaceRefusals > 0) {
      this.replaceRefusals -= 1;
      throw new EngineError('ACTION_TIMEOUT', 'fake drain refused', true, { jarUnchanged: true });
    }
    this._cookies.length = 0;
    this.seedReplaced = true;
    if (this.replaceFailures > 0) {
      this.replaceFailures -= 1;
      throw new Error('fake replace failed after clearing');
    }
    this._cookies.push(...cookies.map((cookie) => ({ ...cookie })));
  }

  /** ADR-033: zero unless a test pins an in-flight count. */
  private pinnedInFlight = 0;

  pinInFlightRequests(count: number): void {
    this.pinnedInFlight = count;
  }

  async inFlightRequests(): Promise<number> {
    return this.pinnedInFlight;
  }

  async addInitScript(script: string): Promise<void> {
    this.initScripts.push(script);
  }

  async close(_reason?: string): Promise<void> {
    this.closed = true;
    // Close all pages
    for (const page of this._pages.values()) {
      await page.close();
    }
    this._pages.clear();
  }

  isClosed(): boolean {
    return this.closed;
  }

  getFakePage(pageId: string): FakePage | undefined {
    return this._pages.get(pageId);
  }

  getPageHandles(): FakePage[] {
    return Array.from(this._pages.values());
  }
}

/**
 * Fake page for testing
 */
class FakePage implements EnginePage {
  readonly id: string;
  private removeSelf: () => void = () => {};
  private ownerSession: FakeSession | undefined;
  private destroyedAnnounced = false;
  private currentUrl = 'about:blank';
  /** Browsing history including the current entry (bounded). */
  private historyStack: string[] = ['about:blank'];
  private historyIndex = 0;
  private currentTitle = '';
  private pageStatus: 'loading' | 'interactive' | 'complete' = 'loading';
  private revision = 1;
  private elements: FakeElement[] = [];
  private elementByRef = new Map<string, FakeElement>();
  /** Tombstones of elements dropped from the set, for F2 remap emulation. */
  private removedByRef = new Map<string, { role: string; name: string }>();
  private closed = false;
  private crashed = false;
  private crashMessage = 'Page crashed';
  private contentOverride: string | undefined;
  private eventQueue: EngineEvent[] = [];
  private eventWaiters: Array<() => void> = [];
  private eventsFinished = false;
  private pendingDialog:
    | { type: string; message: string; defaultPrompt: string; timer: NodeJS.Timeout }
    | undefined;
  private dialogHandledListener: ((record: Record<string, unknown>) => void) | undefined;
  /** Held-dialog auto-settle grace (short default suits tests). */
  private readonly dialogGraceMs = 60;

  /**
   * Test hook: simulate a renderer crash. All subsequent ops throw `message`
   * (default: a fixed generic string) - pass one embedding page content or a
   * secret to exercise redaction at the crash-reporting boundary.
   */
  crash(message = 'Page crashed'): void {
    this.crashed = true;
    this.crashMessage = message;
    this.emitEvent('page.crashed');
  }

  /**
   * Test hook: end the event stream WITHOUT announcing page.destroyed -
   * real engines close pages silently; only the stream ending says so.
   */
  endStream(): void {
    this.eventsFinished = true;
    const waiters = this.eventWaiters;
    this.eventWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  /** Set by the owning session so page-initiated popups can be created. */
  attachSession(session: FakeSession): void {
    this.ownerSession = session;
  }

  /**
   * Test hook: emulate window.open from this page - the session gains a
   * popup page and this (opener) page's stream announces page.created.
   */
  async openPopup(): Promise<FakePage> {
    if (this.closed || this.crashed) {
      throw new Error('Page closed');
    }
    const owner = this.ownerSession;
    if (!owner) {
      throw new Error('openPopup requires an owning session');
    }
    return owner.openPopup(this.id);
  }

  /** Test hook: pin the page's HTML content for extraction-style consumers. */
  setContent(html: string): void {
    this.contentOverride = html;
  }

  /** Test hook: place elements (e.g. file inputs) on the page with explicit refs. */
  seedElements(elements: Array<Partial<FakeElement> & { ref: string; role: string }>): void {
    const added: FakeElement[] = elements.map((el) => normalizeElement(el, el.ref));
    this.elements = [...this.elements, ...added];
    this.syncElementIndex();
  }

  /** Test hook: open a dialog as a page would (held until acted on or grace). */
  emitDialog(dialog: { type: string; message: string; defaultPrompt?: string }): void {
    const timer = setTimeout(() => {
      this.settleDialog('auto', undefined);
    }, this.dialogGraceMs);
    this.pendingDialog = {
      type: dialog.type,
      message: dialog.message,
      defaultPrompt: dialog.defaultPrompt ?? '',
      timer,
    };
    this.emitEvent('dialog.opened', {
      dialogType: dialog.type,
      message: dialog.message,
      defaultPrompt: dialog.defaultPrompt ?? '',
    });
  }

  /** Test hook: observe how a held dialog was settled. */
  onDialogHandled(listener: (record: Record<string, unknown>) => void): void {
    this.dialogHandledListener = listener;
  }

  private settleDialog(reason: 'auto' | 'accepted' | 'dismissed', promptText?: string): void {
    const dialog = this.pendingDialog;
    if (!dialog) {
      return;
    }
    clearTimeout(dialog.timer);
    this.pendingDialog = undefined;
    const record: Record<string, unknown> = {
      dialog: reason,
      ...(promptText !== undefined ? { promptText } : {}),
      message: dialog.message,
    };
    try {
      this.dialogHandledListener?.(record);
    } finally {
      // A throwing listener must not swallow the close event (E4).
      this.emitEvent('dialog.closed', { reason, ...record });
    }
  }

  /** Test hook: emit an engine event to subscribers. */
  emitEvent(type: EngineEventType, data?: Record<string, unknown>): void {
    this.eventQueue.push({
      type,
      timestamp: new Date().toISOString(),
      sessionId: 'fake-engine',
      pageId: this.id,
      ...(data !== undefined ? { data } : {}),
    });
    const waiters = this.eventWaiters;
    this.eventWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  /** Throws when the page has crashed or been closed by the engine. */
  private assertNotDead(): void {
    if (this.crashed) {
      throw new Error(this.crashMessage);
    }
  }

  constructor(id: string, _sessionOptions: EngineSessionOptions, _pageOptions?: NewPageOptions) {
    this.id = id;
  }

  /** Registered by the owning session so close() removes it from the map. */
  registerRemoval(remove: () => void): void {
    this.removeSelf = remove;
  }

  async getUrl(): Promise<string> {
    this.assertNotDead();
    if (this.closed) throw new Error('Page is closed');
    return this.currentUrl;
  }

  async getTitle(): Promise<string | undefined> {
    return this.currentTitle;
  }

  getCachedUrl(): string | undefined {
    return this.closed || this.crashed ? undefined : this.currentUrl;
  }

  async navigate(request: NavigationRequest): Promise<NavigationResult> {
    this.assertNotDead();
    if (this.closed) {
      throw new Error('Page is closed');
    }

    // Classic history semantics: forward entries beyond the current
    // position are dropped, the new URL becomes the current entry.
    this.historyStack = [...this.historyStack.slice(0, this.historyIndex + 1), request.url];
    if (this.historyStack.length > 50) {
      this.historyStack = this.historyStack.slice(-50);
    }
    this.historyIndex = this.historyStack.length - 1;
    this.currentUrl = request.url;
    this.pageStatus = 'loading';
    this.revision++;

    // Simulate page load
    this.pageStatus = 'interactive';
    this.currentTitle = `Page: ${request.url}`;

    // Generate fake elements
    this.elements = this.generateFakeElements();

    return {
      status: 'success',
      url: request.url,
      redirectChain: [],
    };
  }

  async observe(request: ObservationRequest): Promise<RawPageState> {
    this.assertNotDead();
    if (this.closed) {
      throw new Error('Page is closed');
    }

    // Generate observation. Parity with the real engines: the accessibility-
    // derived observation never sees hidden <input type=file> elements - they
    // appear only when the caller asks via include:["fileInputs"].
    const includeFileInputs = request.include?.includes('fileInputs') === true;
    // role:"control" elements (formControls scan results) exist only under
    // their token, mirroring the real engine: without it they are not minted.
    const includeFormControls = request.include?.includes('formControls') === true;
    const observed = this.elements.filter(
      (el) =>
        (includeFileInputs || el.role !== 'fileinput' || el.visible !== false) &&
        (includeFormControls || el.role !== 'control')
    );
    const observation: RawPageState = {
      url: this.currentUrl,
      title: this.currentTitle,
      status: this.pageStatus,
      content:
        this.contentOverride ??
        `<html><head><title>${this.currentTitle}</title></head><body></body></html>`,
      elements: observed.map((el) => {
        const element: RawElement = {
          ref: el.ref,
          role: el.role,
          visible: el.visible,
          enabled: el.enabled,
        };

        if (el.name !== undefined) {
          element.name = el.name;
        }

        if (el.value !== undefined) {
          element.value = el.value;
        }

        if (el.required !== undefined) {
          element.required = el.required;
        }

        if (el.focused !== undefined) {
          element.focused = el.focused;
        }

        if (el.attributes !== undefined) {
          element.attributes = el.attributes;
        }

        if (el.expanded !== undefined) {
          element.expanded = el.expanded;
        }
        if (el.checked !== undefined) {
          element.checked = el.checked;
        }

        if (el.risk !== undefined) {
          element.risk = el.risk;
        }

        if (el.depth !== undefined) {
          element.depth = el.depth;
        }

        if (el.block !== undefined) {
          element.block = el.block;
        }

        if (el.context !== undefined) {
          element.context = el.context;
        }

        if (el.minted !== undefined) {
          element.minted = el.minted;
        }

        return element;
      }),
    };

    return observation;
  }

  async resolve(target: EngineTarget): Promise<ResolvedTarget> {
    this.assertNotDead();
    if (this.closed) {
      throw new Error('Page is closed');
    }
    if (!isRefTarget(target)) {
      throw new EngineError('ENGINE_UNSUPPORTED', NEAR_TEXT_UNSUPPORTED, false);
    }

    // Find element by ref using Map for O(1) lookup
    const element = this.elementByRef.get(target.ref);
    if (!element) {
      throw new Error('Element not found');
    }

    // C6: was Promise<any> with three extra fields (value/required/
    // focused) nothing downstream consumed (verified: action-executor
    // only reads .visible/.enabled/.fingerprint; the contract test only
    // asserts role/name/visible/enabled/fingerprint) - typed to the real
    // ResolvedTarget shape, dropping the dead extras.
    const result: ResolvedTarget = {
      ref: element.ref,
      fingerprint: this.generateFingerprint(element),
      role: element.role,
      visible: element.visible,
      enabled: element.enabled,
    };

    if (element.name !== undefined) {
      result.name = element.name;
    }

    return result;
  }

  async act(action: EngineAction): Promise<ActionEffect> {
    if (action.type === 'clickAt' || action.type === 'uploadAt')
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'FakeEngine cannot dispatch coordinate input',
        false
      );
    if (action.type === 'fetch')
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'FakeEngine is not qualified for origin-context API probes',
        false
      );
    this.assertNotDead();
    if (this.closed) {
      throw new Error('Page is closed');
    }
    if (action.target !== undefined && !isRefTarget(action.target)) {
      throw new EngineError('ENGINE_UNSUPPORTED', NEAR_TEXT_UNSUPPORTED, false);
    }

    const actionId = `action-${Date.now()}`;
    const startTimestamp = new Date().toISOString();
    const oldRevision = this.revision;

    // F2 remap emulation: a dead ref with remap opted in heals onto the
    // single surviving element matching the dropped element's role+name.
    const target = refTargetOf(action);
    if (action.remap === true && target !== undefined && !this.elementByRef.has(target.ref)) {
      const baseline = this.removedByRef.get(target.ref);
      if (baseline === undefined) {
        throw new Error('Element not found');
      }
      const candidates = this.elements.filter(
        (e) => e.role === baseline.role && e.name === baseline.name
      );
      if (candidates.length !== 1) {
        throw new Error(`Element not found: ${candidates.length} remap candidate(s)`);
      }
      const healed = candidates[0] as FakeElement;
      // Destructure `remap` out rather than `delete`-ing it: `delete`
      // deoptimizes the object's shape, and the intent reads better.
      const { remap: _remap, ...rest } = action as Record<string, unknown>;
      const retried: Record<string, unknown> = { ...rest, target: { ref: healed.ref } };
      const effect = await this.act(retried as EngineAction);
      return { ...effect, remap: { from: target.ref, to: healed.ref } };
    }

    // Process action
    switch (action.type) {
      case 'acceptDialog':
      case 'dismissDialog': {
        // Dialog actions are non-mutating: no revision bump.
        if (!this.pendingDialog) {
          throw new Error('no dialog open');
        }
        if (action.type === 'acceptDialog') {
          this.settleDialog('accepted', action.promptText as string | undefined);
        } else {
          this.settleDialog('dismissed');
        }
        return {
          actionId,
          startTimestamp,
          endTimestamp: new Date().toISOString(),
          oldRevision,
          newRevision: this.revision,
          result:
            action.type === 'acceptDialog'
              ? { dialog: 'accepted', promptText: action.promptText }
              : { dialog: 'dismissed' },
        };
      }
      case 'click': {
        this.revision++;
        const target = refTargetOf(action);
        const clicked = target ? this.elementByRef.get(target.ref) : undefined;
        const revealIndex = clicked
          ? this.pendingReveals.findIndex((r) => r.matchName === clicked.name)
          : -1;
        if (revealIndex !== -1) {
          const reveal = this.pendingReveals[revealIndex] as (typeof this.pendingReveals)[number];
          this.pendingReveals.splice(revealIndex, 1);
          setTimeout(() => {
            const baseIndex = this.elements.length;
            const added: FakeElement[] = reveal.elements.map((el, i) =>
              normalizeElement(el, `e${this.revision}_${baseIndex + i + 1}`)
            );
            this.elements = [...this.elements, ...added];
            this.syncElementIndex();
          }, reveal.delayMs);
        }
        break;
      }
      case 'fill': {
        // A real page keeps the typed value; so does the fake.
        const target = refTargetOf(action);
        if (target) {
          const element = this.elementByRef.get(target.ref);
          if (element && typeof action.value === 'string') {
            element.value = action.value;
          }
        }
        this.revision++;
        break;
      }
      case 'select': {
        const target = refTargetOf(action);
        if (target) {
          const element = this.elementByRef.get(target.ref);
          const values = action.values as string[] | undefined;
          if (element && values && values[0] !== undefined) {
            element.value = values[0];
          }
        }
        this.revision++;
        break;
      }
      case 'upload': {
        // Evidence mirrors the real engines: stat the paths (honest caller
        // mistakes fail as INVALID_REQUEST before page contact, revision
        // untouched) and report what was attached.
        const paths = (action.paths as string[] | undefined) ?? [];
        if (paths.length === 0) {
          throw new Error('upload requires at least one path');
        }
        const { stat } = await import('node:fs/promises');
        const { basename } = await import('node:path');
        const files: Array<{ name: string; size: number }> = [];
        for (const p of paths) {
          try {
            const s = await stat(p);
            if (!s.isFile()) {
              throw new EngineError('INVALID_REQUEST', `Not a regular file: ${p}`);
            }
            files.push({ name: basename(p), size: s.size });
          } catch (error) {
            if (error instanceof EngineError) throw error;
            throw new EngineError('INVALID_REQUEST', `File not found: ${p}`);
          }
        }
        // Refusal parity with the real engines, checked BEFORE the revision
        // bump: a targeted ref must exist, and un-targeted uploads need
        // exactly one file input on the page.
        const uploadTarget = refTargetOf(action);
        if (uploadTarget !== undefined) {
          if (!this.elementByRef.has(uploadTarget.ref)) {
            throw new EngineError('TARGET_NOT_FOUND', `Element not found: ${uploadTarget.ref}`);
          }
        } else {
          const fileInputs = this.elements.filter((el) => el.role === 'fileinput');
          if (fileInputs.length === 0) {
            throw new EngineError('TARGET_NOT_FOUND', 'No file input found on the page');
          }
          if (fileInputs.length > 1) {
            throw new EngineError(
              'TARGET_AMBIGUOUS',
              `Page has ${fileInputs.length} file inputs; observe with include:["fileInputs"] and target one by ref`,
              false,
              {
                count: fileInputs.length,
                inputs: fileInputs.map((el, index) => ({
                  index,
                  ...(el.name !== '' ? { name: el.name } : {}),
                  ...(el.attributes.id !== undefined && el.attributes.id !== ''
                    ? { id: el.attributes.id }
                    : {}),
                  ...(el.attributes.accept !== undefined && el.attributes.accept !== ''
                    ? { accept: el.attributes.accept }
                    : {}),
                  multiple: el.attributes.multiple === 'true',
                  visible: el.visible,
                })),
                advice:
                  'Call observe with include:["fileInputs"] to mint refs for every file input (hidden ones included), then pass target: { ref } to upload.',
              }
            );
          }
        }
        this.revision++;
        return {
          actionId,
          startTimestamp,
          endTimestamp: new Date().toISOString(),
          oldRevision,
          newRevision: this.revision,
          result: { success: true, files },
        };
      }
      case 'navigate':
        await this.navigate({ url: action.url as string });
        break;
      case 'dblclick':
        this.revision++;
        break;
      case 'hover':
      case 'wait':
        // Non-mutating: no state change, no revision bump.
        break;
      case 'clear': {
        const target = refTargetOf(action);
        if (target) {
          const element = this.elementByRef.get(target.ref);
          if (element) {
            element.value = '';
          }
        }
        this.revision++;
        break;
      }
      case 'check':
      case 'uncheck': {
        const target = refTargetOf(action);
        if (target) {
          const element = this.elementByRef.get(target.ref);
          if (element) {
            element.checked = action.type === 'check';
          }
        }
        this.revision++;
        break;
      }
      case 'goBack': {
        if (this.historyIndex > 0) {
          this.historyIndex--;
          this.currentUrl = this.historyStack[this.historyIndex] as string;
          this.revision++;
        }
        break;
      }
      case 'goForward': {
        if (this.historyIndex < this.historyStack.length - 1) {
          this.historyIndex++;
          this.currentUrl = this.historyStack[this.historyIndex] as string;
          this.revision++;
        }
        break;
      }
      case 'reload':
        this.revision++;
        break;
      default:
        this.revision++;
    }

    const endTimestamp = new Date().toISOString();

    return {
      actionId,
      startTimestamp,
      endTimestamp,
      oldRevision,
      newRevision: this.revision,
      result: { success: true },
    };
  }

  async extract(_request: ExtractionRequest): Promise<ExtractionResult> {
    return {
      data: { extracted: true },
      evidence: [],
    };
  }

  async pdf(request: PdfRequest): Promise<CapturedArtifact> {
    const content = `%PDF-1.4\nfake-page:${this.currentUrl}\nprinted:${request.printBackground === true}\n%%EOF`;
    return {
      artifactId: `pdf-${Date.now()}`,
      type: 'pdf',
      contentType: 'application/pdf',
      sizeBytes: content.length,
      url: '/v1/artifacts/pdf-1',
      bytesBase64: Buffer.from(content, 'utf8').toString('base64'),
    };
  }

  async screenshot(request: ScreenshotRequest): Promise<CapturedArtifact> {
    const format = request.format || 'png';
    const content = `fake-screenshot:${this.currentUrl}:${format}:full=${request.fullPage === true}`;
    const bytes = Buffer.from(content, 'utf8');
    return {
      artifactId: `screenshot-${Date.now()}`,
      type: 'screenshot',
      contentType: `image/${format}`,
      sizeBytes: bytes.length,
      url: '/v1/artifacts/screenshot-1',
      bytesBase64: bytes.toString('base64'),
    };
  }

  async *events(): AsyncIterable<EngineEvent> {
    while (true) {
      while (this.eventQueue.length > 0) {
        yield this.eventQueue.shift() as EngineEvent;
      }
      if (this.eventsFinished || this.closed) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.eventWaiters.push(resolve);
      });
    }
  }

  async close(): Promise<void> {
    if (!this.destroyedAnnounced && !this.crashed) {
      this.destroyedAnnounced = true;
      this.emitEvent('page.destroyed', { reason: 'closed' });
    }
    this.closed = true;
    this.eventsFinished = true;
    if (this.pendingDialog) {
      clearTimeout(this.pendingDialog.timer);
      this.pendingDialog = undefined;
    }
    this.removeSelf();
    const waiters = this.eventWaiters;
    this.eventWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  private generateFakeElements(): FakeElement[] {
    const elements: FakeElement[] = [];

    // Generate some fake interactive elements
    const roleTypes = ['button', 'textbox', 'link', 'heading'] as const;

    for (let i = 0; i < 5; i++) {
      const roleIndex = i % roleTypes.length;
      const role = roleTypes[roleIndex];

      if (!role) {
        continue; // Skip if role is somehow undefined (shouldn't happen)
      }

      const element: FakeElement = {
        ref: `e${this.revision}_${i + 1}`,
        role: role,
        name: `Element ${i + 1}`,
        value: '',
        required: false,
        visible: true,
        enabled: true,
        focused: i === 0,
        attributes: { 'data-testid': `element-${i + 1}` },
      };

      elements.push(element);
    }

    // Update the ref->element Map index
    this.elementByRef.clear();
    for (const element of elements) {
      this.elementByRef.set(element.ref, element);
    }

    return elements;
  }

  /**
   * Canonical semantic fingerprint required by the engine contract:
   * `role_name_visible_X_enabled_Y[_value_Z]`. Core compares resolved
   * fingerprints against this derivation, so engines must match it exactly.
   */
  private generateFingerprint(element: FakeElement): string {
    return [
      element.role,
      element.name ?? '',
      `visible_${element.visible}`,
      `enabled_${element.enabled}`,
      element.value !== undefined && element.value !== '' ? `value_${element.value}` : '',
    ]
      .filter(Boolean)
      .join('_');
  }

  private pendingReveals: Array<{
    matchName: string;
    elements: Array<Partial<FakeElement>>;
    delayMs: number;
  }> = [];

  /**
   * Test hook (TD-BROWSER-8 Phase 2 pressure matrix): after a click on the
   * element named `matchName`, ASYNCHRONOUSLY (setTimeout) append
   * `elements` to the page - simulating an onclick-revealed field (e.g. a
   * password field shown after a "Continue" click). Deliberately async: a
   * synchronous reveal would pass even if waitForLabel's poll loop only
   * checked once. Matched by NAME rather than ref: the service re-mints
   * its own refs on top of the engine's (see the refMap bridge in
   * service.ts observe()), so a caller-visible ref never equals the raw
   * ref this engine's click case receives.
   */
  revealAfterClick(matchName: string, elements: Array<Partial<FakeElement>>, delayMs = 100): void {
    this.pendingReveals.push({ matchName, elements, delayMs });
  }

  private revealedSelectors = new Set<string>();

  /**
   * Test hook for the `selectorVisible` wait condition: `selector` becomes
   * "visible" after `delayMs`. Emulated - a FakeElement has no CSS box - so
   * waitForSelector polls this registry rather than the DOM.
   */
  revealSelector(selector: string, delayMs = 0): void {
    if (delayMs <= 0) {
      this.revealedSelectors.add(selector);
      return;
    }
    setTimeout(() => this.revealedSelectors.add(selector), delayMs);
  }

  /** Emulated `selectorVisible` primitive: polls the revealSelector registry. */
  async waitForSelector(selector: string, options: { timeoutMs?: number } = {}): Promise<void> {
    const deadline = Date.now() + (options.timeoutMs ?? 5000);
    while (true) {
      if (this.revealedSelectors.has(selector)) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `Timeout ${options.timeoutMs ?? 5000}ms exceeded waiting for selector '${selector}'`
        );
      }
      await new Promise((wake) => setTimeout(wake, 25));
    }
  }

  /** Emulated load-state wait: the fake page is always settled. */
  async waitForLoadState(): Promise<void> {}

  /**
   * Replace the page's elements (test hook for injecting specific state,
   * including risk classification).
   */
  setElements(elements: Array<Partial<FakeElement>>): void {
    this.elements = elements.map((el, index) =>
      normalizeElement(el, `e${this.revision}_${index + 1}`)
    );
    // Keep the ref index in sync: resolve() and act() read the Map.
    this.syncElementIndex();
  }

  /** Rebuild the ref->element index after this.elements is replaced. */
  private syncElementIndex(): void {
    for (const [ref, element] of this.elementByRef) {
      if (!this.elements.includes(element)) {
        this.removedByRef.set(ref, { role: element.role, name: element.name });
      }
    }
    this.elementByRef.clear();
    for (const element of this.elements) {
      this.elementByRef.set(element.ref, element);
    }
  }
}

/**
 * Fake element
 */
interface FakeElement {
  /** Toggled state for check/uncheck semantics. */
  checked?: boolean;
  /** Disclosure state (role html-summary). */
  expanded?: boolean;
  ref: string;
  role: string;
  name: string;
  value: string;
  required: boolean;
  visible: boolean;
  enabled: boolean;
  focused: boolean;
  risk?:
    | 'read'
    | 'write-local'
    | 'external-message'
    | 'transaction'
    | 'account-security'
    | 'destructive';
  /** Scope-projection metadata: block-local nesting depth (absent = 0). */
  depth?: number;
  /** Snapshot block identity (absent = 0 main frame; frames increment). */
  block?: number;
  /** Row/section context for generic-named controls (G1). */
  context?: string;
  /** Enrichment-minted marker (protocol). */
  minted?: boolean;
  attributes: Record<string, string>;
}

/** Normalize a partial element spec into a full FakeElement: contract fields default,
 * present-optionals spread through (absent stays absent). The one definition for
 * seedElements, setElements and the click-reveal path, so the three intake paths carry
 * identical optional-field semantics (previously each dropped a different subset). */
function normalizeElement(el: Partial<FakeElement>, fallbackRef: string): FakeElement {
  return {
    ref: el.ref ?? fallbackRef,
    role: el.role ?? 'unknown',
    name: el.name ?? '',
    value: el.value ?? '',
    required: el.required ?? false,
    visible: el.visible ?? true,
    enabled: el.enabled ?? true,
    focused: el.focused ?? false,
    ...(el.risk !== undefined ? { risk: el.risk } : {}),
    ...(el.checked !== undefined ? { checked: el.checked } : {}),
    ...(el.depth !== undefined ? { depth: el.depth } : {}),
    ...(el.block !== undefined ? { block: el.block } : {}),
    ...(el.context !== undefined ? { context: el.context } : {}),
    ...(el.minted !== undefined ? { minted: el.minted } : {}),
    ...(el.expanded !== undefined ? { expanded: el.expanded } : {}),
    attributes: el.attributes ?? {},
  };
}
