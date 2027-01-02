/**
 * BrowserEngine interface and engine-neutral types
 *
 * This package defines the contract that all browser engine implementations
 * must follow. This is the source of truth for engine integration.
 */

import type {
  ActionRequest,
  ActionResult,
  ArtifactRef,
  ElementTarget,
  EngineCapabilities,
  ObservationRequest,
  OverlayBlocker,
  PageState,
  PdfRequest,
  ScreenshotRequest,
  Viewport,
} from '@agentbrowser/protocol';
import type { FileContent } from './file-content.js';

// Re-export protocol types used in engine interface
export type {
  ActionRequest,
  ActionResult,
  ArtifactRef,
  EngineCapabilities,
  ObservationRequest,
  OverlayBlocker,
  PageState,
  PdfRequest,
  ScreenshotRequest,
  Viewport,
};

/**
 * Engine session creation options
 */
/** One request outcome, origin+path only (T10 M2 engagement ledger). */
export interface EngineRequestRecord {
  type: 'request.finished' | 'request.failed' | 'request.headersInjected';
  timestamp: string;
  data: Record<string, unknown>;
}

/** ADR-035: the only way out for a session's browser. What stands behind it is not said. */
export interface EgressProxy {
  readonly server: string;
  readonly username: string;
  readonly password: string;
  /** Answered by the proxy itself, once, so that the browser can log in before any page exists. */
  readonly greeting: string;
  /** Why the latest connection there failed, if it did. */
  failureOf(hostname: string, port: number): EgressFailure | undefined;
  /** The same for one answer, which is from the site unless this finds something. */
  failureIn(headers: Readonly<Record<string, string>>): EgressFailure | undefined;
}

export type EgressFailure =
  | {
      readonly blocked: true;
      readonly rule?: string;
      readonly scope?: import('@agentbrowser/protocol').ScopeDenialCode;
    }
  | {
      readonly blocked: false;
      readonly reason: import('@agentbrowser/protocol').NavigationFailureReason;
    };

export interface EngineSessionOptions {
  /**
   * Makes every connection of the session, instead of `requestPolicy` inside the browser. Engines
   * advertising `egressProxy` honour it; creation fails where it cannot be made to hold.
   */
  egressProxy?: EgressProxy;
  /**
   * T10 M2: called for every request outcome in the session — any page,
   * popup or worker, before any page attribution — so an engagement ledger
   * misses nothing. Engines advertising `requestRecording` honour it.
   */
  requestRecorder?: (record: EngineRequestRecord) => void;
  /** Use the explicitly configured local-operator CDP attachment lane. */
  cdpAttach?: boolean;
  downloadPolicy?: { allow: boolean; maxBytes: number };
  viewport?: Viewport;
  locale?: string;
  timezoneId?: string;
  headless?: boolean;
  userAgent?: string;
  /**
   * Seed cookies injected into the session's context before first navigation.
   * Lets a caller reuse an already-authenticated session (e.g. to skip an
   * SSO / device-trust login the automation browser cannot satisfy itself).
   */
  cookies?: NormalizedCookie[];
  /**
   * Per-session egress policy (overrides the engine's root policy). Engines
   * that can intercept network traffic enforce it as a choke point over
   * every outbound request, redirects and subresources included.
   */
  requestPolicy?: RequestPolicy;
  /**
   * ADR-019: engines that enforce a request policy via request interception
   * disable service workers by default, because service-worker-originated
   * requests bypass that interception (a still-open Playwright limitation -
   * microsoft/playwright#1090) and would otherwise be a hole in the choke
   * point. Set this to `true` to explicitly accept that trade-off for one
   * session - e.g. a destination whose own behavior (anti-fraud tooling that
   * keys off service-worker presence) needs a real service worker more than
   * this session needs service-worker traffic covered by the policy. Off by
   * default; never flips silently.
   */
  allowServiceWorkers?: boolean;
  /**
   * Per-session override for the whole-page ariaSnapshot budget observe()
   * uses before it degrades to a DOM-tag-only fallback (no name/value, no
   * custom-widget roles). Defaults to 5000ms; raise it for a session known
   * to navigate large/complex forms (e.g. many-field ATS applications with
   * custom combobox widgets) where the default budget would otherwise be
   * exceeded. Integer 1-30000ms.
   */
  snapshotTimeoutMs?: number;
}

/**
 * Egress policy port for engines. Satisfied structurally by the policy
 * package's NetworkPolicy and SessionHostPolicy - engines stay
 * dependency-free (dependency inversion).
 *
 * Engines recheck requests and DNS results before each fetch; no stale
 * hostname allow verdict may suppress resolved-address validation.
 *
 * Throw contract (ADR-015 B9): every gate blocks by THROWING - the thrown
 * error should carry the policy's code (e.g. POLICY_DENIED) and the rule
 * that fired, so engines can surface a typed refusal. Returning without
 * throwing means ALLOW.
 */
export interface RequestPolicy {
  /**
   * Destination-specific research markers; apply before policy checks and
   * dispatch. `undefined` means the policy has NO interaction with this
   * request's headers: omit header-policy replay and CDP header overrides,
   * while retaining independent policy checks and redirect hygiene. Only a returned object is
   * an override the engine dispatches. A `hostSuffix` entry therefore scopes
   * BOTH injection and enforcement — a non-matching host that carries no
   * configured marker name gets zero header-policy interaction.
   */
  headersForRequest?(
    hostname: string,
    headers: Record<string, string>
  ): Record<string, string> | undefined;
  injectedHeaderNames?(hostname: string): string[];
  /**
   * `method` and `headers` are additive, optional context the Playwright
   * engine passes at the choke point (initial request and per redirect
   * hop) so engagement-scope rules (T7 slice 2) can enforce methods and
   * identity bindings. Existing policies ignore them.
   */
  checkRequest(request: {
    hostname: string;
    url: string;
    resourceType?: string;
    initiatorHost?: string;
    method?: string;
    headers?: Record<string, string>;
  }): Promise<void>;
  /**
   * True when every redirect hop must be checked, including those after a
   * body-bearing request (POST/PUT/PATCH) that engines hand to the browser
   * natively. An engine that cannot watch such a request's redirects refuses
   * the request instead of letting a hop go unchecked. Engagement scopes set it.
   */
  readonly requireRedirectGuard?: boolean;
  /** Redirect targets, excluding the initial request; throw before following. */
  checkRedirectChain?(
    requests: Array<{ url: string; hostname?: string; method?: string }>
  ): Promise<void>;
  /**
   * Optional response-size gate enforced at the choke point (bytes).
   * Implementations throw to block an oversized response.
   */
  checkResponse?(response: { headers: Record<string, string> }): Promise<void>;
  /**
   * Optional actual-byte gate for responses without content-length
   * (chunked/streamed): reports actual bytes. A buffered adapter's check
   * does NOT bound peak transport memory. Streaming transports call this
   * incrementally. Throw to block.
   */
  checkBodySize?(bytes: number): Promise<void>;
  /**
   * Optional DNS-rebinding gate: engines that resolve hostnames call this
   * with EVERY resolved address before connecting. Verdict caches must key
   * on the resolved set so a changed resolution re-validates. Throw to
   * block. `destination` says what was looked up, so a policy can tell one
   * port of a host from another; pass it whenever it is known.
   */
  checkResolvedAddresses?(
    addresses: string[],
    destination?: { readonly hostname: string; readonly port?: number }
  ): Promise<void>;
}

/**
 * New page creation options
 */
export interface NewPageOptions {
  viewport?: Viewport;
}

/**
 * Navigation request
 */
export interface NavigationRequest {
  url: string;
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
}

/**
 * Navigation result
 */
export interface NavigationResult {
  /** T10 M5: scope denials attributed to this page during navigation. */
  scopeDenials?: Record<string, number>;
  status: 'success' | 'timeout' | 'blocked';
  url: string;
  redirectChain: string[];
  reason?: import('@agentbrowser/protocol').NavigationFailureReason;
  /** T10 M2: the engagement-scope sub-code when a scope blocked the navigation. */
  scope?: import('@agentbrowser/protocol').ScopeDenialCode;
  /** The policy rule that blocked the navigation, or a redirect during it. */
  rule?: string;
}

/**
 * Raw page state from engine (before normalization)
 */
/** One child frame the observation could not fully inspect (T6). */
export interface RawFrameCoverage {
  /** Bounded frame identity: URL origin+path, else the frame's name/ordinal. */
  frame: string;
  status: 'timeout' | 'unavailable' | 'depth_exceeded' | 'budget_exceeded' | 'loading';
  reason?: string;
}

export interface RawPageState {
  interactionHint?: string;
  /** Child frames not fully inspected, present only when some are missing. */
  frameCoverage?: RawFrameCoverage[];
  /** Optional monotonic engine observation generation, including out-of-band DOM changes. */
  revision?: number;
  url: string;
  title: string;
  status: 'loading' | 'interactive' | 'complete';
  content: string;
  elements: RawElement[];
  /** Aggregated occluders, present only when the request included "overlays". */
  overlays?: OverlayBlocker[];
  metadata?: Record<string, unknown>;
  /**
   * dom-semantic-subset also sets this flag: a deliberate main-document DOM
   * interpretation without native AX, frames or shadow DOM. Increasing the
   * snapshot budget cannot upgrade that adapter's semantics.
   *
   * True when the whole-page ariaSnapshot budget (snapshotTimeoutMs) was
   * exceeded and `elements` came from the DOM-tag-only fallback instead of
   * the accessibility tree: roles are bare HTML tags with no name/value,
   * and any custom widget with no native form control (e.g. a div-based
   * combobox) is entirely absent. A caller should not trust role/name
   * matching on this response - retry with a larger snapshotTimeoutMs, or
   * narrow the observation (ref_id) instead.
   */
  degraded?: boolean;
  /**
   * Why the observation has reduced semantic coverage.
   * 'empty-snapshot-nonempty-dom': ariaSnapshot succeeded but surfaced no
   * elements while the DOM holds content (JS SPA not mounted/hydrated yet).
   * 'nested_content_unobservable' (TD-BROWSER-17): child frames or inline
   * iframes hold content this observation could not fold; the element list
   * is the reachable shell only.
   */
  degradedReason?:
    | 'aria-snapshot-timeout'
    | 'dom-semantic-subset'
    | 'empty-snapshot-nonempty-dom'
    | 'nested_content_unobservable';
}

/**
 * Raw element from engine
 */
export interface RawElement {
  /** The engine's own element ref, when the engine keys elements by ref. */
  ref?: string;
  role: string;
  name?: string;
  value?: string;
  /**
   * True when this element's value, if any, is withheld: classified sensitive
   * (password/hidden input, credential autocomplete semantics, or an explicit
   * sensitive fill), or its type could not be established at the DOM-binding
   * boundary and the value failed closed.
   */
  valueRedacted?: boolean;
  required?: boolean;
  visible: boolean;
  enabled: boolean;
  focused?: boolean;
  /** Risk classification carried through to normalized observations. */
  risk?:
    | 'read'
    | 'write-local'
    | 'external-message'
    | 'transaction'
    | 'account-security'
    | 'destructive';
  bounds?: ElementBounds;
  attributes?: Record<string, string>;
  /** Link destination, captured at observation time on role:"link" elements. */
  href?: string;
  /** True when the captured href exceeded the 2048-char capture limit. */
  hrefTruncated?: boolean;
  /** Checked state for checkbox/radio/switch roles; absent when unknowable (e.g. tri-state mixed). */
  checked?: boolean | undefined;
  /** Expanded state of a disclosure control (html-summary: whether its details is open). */
  expanded?: boolean | undefined;
  /**
   * 0-based nesting depth within the element's snapshot block (the a11y tree
   * flattened in document order). Absent means 0 (top level of the block).
   * Enables scope-by-ref projection without exposing a full tree shape.
   */
  depth?: number;
  /**
   * Snapshot block identity: 0 (absent) = main frame; each merged child-frame
   * block increments. Depth is block-local, so scope slices must respect this
   * boundary (frame content is appended at the end of the element list, not at
   * the iframe's document position).
   */
  block?: number;
  /**
   * Row/section context for controls whose accessible name is generic or
   * duplicated across the page ("Access: No access" style menus): the nearest
   * enclosing row label, optionally suffixed with the section heading
   * ("Contents — Repository permissions"). Populated by the formControls
   * enrichment; see docs/agent-handoffs/AGENTBROWSER_UI_GAPS_2026-10-10.md.
   */
  context?: string;
  /** True on enrichment-minted elements (the declared protocol marker). */
  minted?: boolean;
}

/**
 * Element bounds
 */
export interface ElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Engine element target - ADR-015: the protocol's ElementTarget is the
 * single declaration; this alias keeps the engine-facing name.
 */
export type EngineTarget = ElementTarget;

/**
 * Engine action (unified type)
 */
export interface EngineAction {
  type: string;
  target?: EngineTarget;
  /**
   * Opt-in healing (F2): when the targeted control was replaced, re-observe
   * and act on the single role+name match. Engines that decline report the
   * refusal with candidate counts; live semantic-evidence mismatches are
   * never remapped.
   */
  remap?: boolean;
  /** Act only while the page is on this origin. Input in several steps stops when it changes. */
  onOrigin?: string;
  /**
   * Press, type or choose only in the target itself: never in a control within, around or over it.
   * With `'name'`, one with the same visible name in or around it is fine too.
   * Refuses with reason `exact_target`, and `started: false` while the page has received nothing.
   */
  exactTarget?: true | 'name';
  [key: string]: unknown;
}

/**
 * Action effect from engine - ADR-015: the protocol's ActionResult is the
 * single declaration of the result shape; the engine interface extends it
 * with the engine-only `effect` tag instead of redeclaring the fields.
 */
export interface ActionEffect extends ActionResult {
  effect?: string;
  /** Present only when the engine healed a replaced target (F2). */
  remap?: { from: string; to: string };
}

/**
 * Extraction request
 */
export interface ExtractionRequest {
  schema?: Record<string, unknown>;
  selector?: string;
  format?: 'json' | 'markdown' | 'text' | 'html';
}

/**
 * Extraction result
 */
export interface ExtractionResult {
  data: unknown;
  evidence?: ExtractionEvidence[];
  warnings?: string[];
  modelUsed?: string;
  tokenUsage?: { input: number; output: number };
}

/**
 * Extraction evidence
 */
export interface ExtractionEvidence {
  url: string;
  revision: number;
  ref?: string;
  /** Zero-based position within a repeating extraction (records mode). */
  index?: number;
  text?: string;
  hash?: string;
}

/**
 * Engine event types
 */
export type EngineEventType =
  | 'scope.denied'
  | 'scope.dependency-starved'
  | 'page.created'
  | 'page.destroyed'
  | 'page.navigated'
  | 'page.loaded'
  | 'page.crashed'
  | 'console.log'
  | 'console.error'
  | 'console.warning'
  | 'page.error'
  | 'request.started'
  | 'request.finished'
  | 'request.failed'
  | 'download.created'
  | 'download.finished'
  | 'download.failed'
  | 'dialog.opened'
  | 'dialog.closed'
  | 'worker.created'
  | 'worker.destroyed';

/**
 * Engine event
 */
export interface EngineEvent {
  type: EngineEventType;
  timestamp: string;
  sessionId: string;
  pageId?: string;
  data?: Record<string, unknown>;
  /** Set on events carrying page-derived text (hostile until redacted). */
  untrustedContent?: boolean;
}

// ============================================================================
// BrowserEngine Interface (The Core Contract)
// ============================================================================

/**
 * BrowserEngine interface
 *
 * All browser engine implementations must implement this interface.
 * This is the source of truth for engine integration.
 */
export interface BrowserEngine {
  /**
   * Engine name (e.g., 'playwright-chromium', 'obscura')
   */
  readonly name: string;

  /**
   * Engine version
   */
  readonly version: string;

  /**
   * Get engine capabilities
   */
  capabilities(): Promise<EngineCapabilities>;

  /**
   * Create a new engine session
   */
  createSession(options: EngineSessionOptions): Promise<EngineSession>;

  /**
   * Restore session from snapshot (optional)
   */
  restoreSession?(snapshot: Uint8Array, options: EngineSessionOptions): Promise<EngineSession>;

  /**
   * Ports on this machine through which the engine controls its browsers. Who reaches one controls
   * that browser, so no session may.
   */
  controlPorts?(): Iterable<number>;

  /**
   * Close engine and cleanup resources
   */
  close(): Promise<void>;
}

/**
 * Engine session interface
 */
export interface EvidenceState {
  cookies: NormalizedCookie[];
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

export interface EngineSession {
  /** ADR-027: server-internal, operator-authorized exact-origin capture; never a wire export. */
  captureEvidenceState?(origins: string[]): Promise<EvidenceState>;
  /** Only a fresh contained context may receive this state. */
  seedEvidenceState?(state: EvidenceState): Promise<void>;
  /**
   * One-shot evidence that this session's backing browser or context became
   * unusable outside its intentional close path. Consumers must not inspect
   * or publish AbortSignal.reason.
   */
  readonly disconnected?: AbortSignal | undefined;
  /** Immutable launch/context facts, captured by the adapter that owns them. */
  readonly diagnostics?: import('@agentbrowser/protocol').SessionDiagnostics | undefined;
  /** Set when `egressProxy` was applied; a session without it may connect by itself. */
  readonly egressProxied?: true;
  /** Diagnostics from the engine host, shared by all consumption surfaces. */
  readonly warnings?: readonly string[];
  /**
   * Consume a captured download by unique ID, or an unambiguous legacy filename. The caller
   * disposes of the content, which may end with the session.
   */
  takeDownload?(
    pageId: string,
    downloadId: string
  ): Promise<{ downloadId: string; filename: string; content: FileContent } | undefined>;
  /**
   * Which captured download a later `takeDownload` would give, without consuming it.
   * `source` is its address or, when that names no site, the site of the page that made it.
   */
  findDownload?(
    pageId: string,
    downloadId: string
  ): { downloadId: string; source: string; size?: number } | undefined;
  /**
   * Session ID
   */
  id: string;

  /**
   * Create a new page in this session
   */
  newPage(options?: NewPageOptions): Promise<EnginePage>;

  /**
   * Get all pages in this session
   */
  pages(): Promise<EnginePage[]>;

  /**
   * Get cookies from this session
   */
  cookies(): Promise<NormalizedCookie[]>;

  /**
   * TD-BROWSER-16 phase 6 (ADR-025 §3): write cookies into the LIVE context
   * (the operator cookie handoff). Optional so engines without a live
   * context cookie API can omit it; callers must refuse (never silently
   * skip) when absent.
   */
  addCookies?(cookies: NormalizedCookie[]): Promise<void>;

  /**
   * ADR-033 live reseed: the QUALIFIED replacement operation — clear every
   * cookie in the live context and install the given set as one engine-owned
   * step. Callers gate this behind network quiescence (see inFlightRequests)
   * and must refuse (never silently skip) when the engine omits it. A failed
   * call may leave the jar cleared: the caller stops the session's authority
   * rather than replaying under old cookies. An EngineError whose details carry
   * `jarUnchanged: true` refused before touching the jar.
   */
  replaceCookies?(cookies: NormalizedCookie[]): Promise<void>;

  /**
   * ADR-033 live reseed: requests currently mid-flight — authorized but whose
   * response has not fully settled (a late Set-Cookie on an outstanding
   * response is exactly what overwrite the reseeded jar). Engines that cannot
   * measure this omit it; callers refuse the reseed then. Bounded,
   * best-effort count, never a liveness claim.
   */
  inFlightRequests?(): Promise<number>;

  /**
   * TD-BROWSER-16 phase 6 (ADR-025 §3): an all-frames init script on the live
   * context — applies to every future document and every child frame/popup
   * in this session. Optional for the same reason as addCookies.
   */
  addInitScript?(script: string): Promise<void>;

  /**
   * Create snapshot for resume (optional)
   */
  snapshot?(): Promise<Uint8Array>;

  /**
   * Close session and cleanup
   */
  close(reason?: string): Promise<void>;
}

/**
 * Engine page interface
 */
/** Bounded complete native main-document form inventory; private values, not page attestation. */
export interface NativeFormEvidence {
  url: string;
  documentId: string;
  form: { nodeId: string; id: string; name: string; action: string; method: string };
  controls: NativeFormControlEvidence[];
}

export interface NativeFormControlEvidence {
  nodeId: string;
  blockId: string | null;
  id: string;
  name: string;
  tag: 'input' | 'textarea' | 'select' | 'button';
  type: string;
  value: string;
  /**
   * True when the control is classified credential-sensitive (password input,
   * credential autocomplete semantics, or an explicit sensitive-fill mark)
   * and `value` was withheld at capture. Hidden inputs are the documented
   * exception: their page-generated tokens stay for the witness tamper
   * comparison. Always present; parser validation requires the exact key set.
   */
  valueRedacted: boolean;
  disabled: boolean;
  required: boolean;
  visible: boolean;
  checked?: boolean;
  selectedIndex?: number;
  options?: { value: string; label: string; selected: boolean; disabled: boolean }[];
  files?: { name: string; type: string; size: number; lastModified: number; sha256: string }[];
  /** Cooperative diagnostic text only, never authoritative commit evidence. */
  text?: string;
}

export interface CoordinateAuthority {
  readonly signal?: AbortSignal;
  assertCurrent(): void;
}
export interface PreparedCoordinateAction {
  readonly identity: string;
  readonly token: object;
  dispose(): void;
}

export interface EnginePage {
  prepareCoordinate?(
    action: EngineAction,
    authority?: CoordinateAuthority
  ): Promise<PreparedCoordinateAction>;

  /**
   * ADR-030: bind a `fetch` action to the page's current document, main frame
   * and loader before consent. The opaque token conveys no wire authority; it
   * is consumed exactly once by the matching `act` dispatch, which refuses a
   * replaced document. Unsupported/unqualified engines omit the method and the
   * service refuses the action before input.
   */
  prepareFetch?(
    action: EngineAction,
    authority?: CoordinateAuthority
  ): Promise<PreparedCoordinateAction>;

  /**
   * Page ID
   */
  id: string;

  /** Internal bounded native-form capture; unsupported/partial inventories refuse. */
  captureNativeForm?(options?: { signal?: AbortSignal }): Promise<NativeFormEvidence>;

  /**
   * Document-only source for extraction/export; no interactive references are built
   * or replaced. URL/title/HTML are best-effort reads, not an atomic document lease.
   * Absence permits the legacy observe fallback; failures must not trigger fallback.
   */
  readDocument?(): Promise<Pick<RawPageState, 'url' | 'title' | 'content'>>;

  /** Live document URL without creating an observation or changing refs. */
  getUrl?(): Promise<string>;

  /**
   * Wait until a CSS selector is visible. Optional primitive backing the
   * `selectorVisible` wait condition; engines without it degrade to
   * ENGINE_UNSUPPORTED at the service boundary.
   */
  waitForSelector?(selector: string, options?: { timeoutMs?: number }): Promise<void>;

  /**
   * Best-effort cached URL for page discovery. Synchronous: no browser I/O,
   * operation queue, observation, or ref changes. May lag navigation; omit
   * when unavailable or closed. Never use this cache for security decisions.
   */
  getCachedUrl?(): string | undefined;
  /**
   * Best-effort current page title. Optional: engines that cannot read a
   * title cheaply (or at all) omit the method, and callers must treat a
   * missing value as "unknown", never as evidence of page state.
   */
  getTitle?(): Promise<string | undefined>;

  /**
   * Navigate to URL
   */
  navigate(request: NavigationRequest): Promise<NavigationResult>;

  /**
   * Observe page state
   */
  observe(request: ObservationRequest): Promise<RawPageState>;

  /**
   * Resolve target to element
   */
  resolve(target: EngineTarget): Promise<ResolvedTarget>;

  /**
   * Execute action
   */
  act(action: EngineAction): Promise<ActionEffect>;

  /**
   * Extract data from page.
   *
   * VESTIGIAL: extraction in the shipped stack is service-level (the
   * service observes the page and runs the extraction package's pure
   * functions over the raw state); no engine's implementation of this
   * method is consulted in production. Kept on the interface for
   * compatibility; do not build on it.
   */
  extract(request: ExtractionRequest): Promise<ExtractionResult>;

  /**
   * Capture screenshot
   */
  screenshot(request: ScreenshotRequest): Promise<CapturedArtifact>;

  /**
   * Generate PDF (optional)
   */
  pdf?(request: PdfRequest): Promise<CapturedArtifact>;

  /**
   * Get page events stream
   */
  events(): AsyncIterable<EngineEvent>;

  /**
   * Close page
   */
  close(): Promise<void>;
}

/**
 * Normalized cookie
 */
export interface NormalizedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

/**
 * An ArtifactRef plus the actual captured bytes. The service builds the
 * real, artifact-store-backed ArtifactRef from these bytes (put() mints
 * its own artifactId/url) - the engine's artifactId/url fields above are
 * placeholders, never surfaced to a caller. bytesBase64 is not optional:
 * a capture method with no bytes to report should not implement
 * screenshot/pdf at all (pdf is already optional on EnginePage for
 * exactly this reason).
 *
 * PRODUCTION BUG this type exists to prevent recurring: the real
 * Playwright and Safari engines used to return bare ArtifactRef with no
 * bytes, and the service's Buffer.from(undefined ?? '', 'base64') dropped
 * the mismatch silently - every real screenshot/PDF was a 0-byte artifact,
 * caught by nothing (every prior service-level test ran against
 * FakeEngine, which happened to include the field despite the looser
 * `Promise<any>` it was typed with).
 */
export interface CapturedArtifact extends ArtifactRef {
  bytesBase64: string;
}

/**
 * Resolved target with fingerprint
 */
export interface ResolvedTarget {
  ref: string;
  fingerprint: string;
  role: string;
  name?: string;
  visible: boolean;
  enabled: boolean;
}
