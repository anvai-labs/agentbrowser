import { chromiumSandboxEnabled, explainSandboxFailure } from './chromium-sandbox.js';
import { CoordinateController } from './coordinate-input.js';
import { checkDestination } from './destination-check.js';
import { type SummaryInfo, selectDisclosureRows } from './disclosure-rows.js';
import {
  assertField,
  assertNoChoice,
  assertPlainOptions,
  assertTakesText,
  keysOnly,
  pressOnly,
} from './exact-target.js';
import {
  assertConnected,
  failureBehind,
  logIn,
  PROXY_ONLY_ARGS,
  proxyOptions,
  watchRequests,
} from './gateway-lane.js';
import { InFlightRequests } from './in-flight-requests.js';
import { denyWorkersInDocument } from './worker-document-policy.js';
/**
 * Playwright Chromium Browser Engine Implementation
 *
 * This implements the BrowserEngine interface using Playwright and Chromium.
 */

import { randomUUID } from 'node:crypto';
import type {
  ActionEffect,
  BrowserEngine,
  CapturedArtifact,
  EngineAction,
  EngineCapabilities,
  EngineEvent,
  EnginePage,
  EngineSession,
  EngineSessionOptions,
  EngineTarget,
  ExtractionRequest,
  ExtractionResult,
  NativeFormControlEvidence,
  NativeFormEvidence,
  NavigationRequest,
  NavigationResult,
  NewPageOptions,
  NormalizedCookie,
  ObservationRequest,
  OverlayBlocker,
  PdfRequest,
  RawFrameCoverage,
  RawPageState,
  RequestPolicy,
  ResolvedTarget,
  ScreenshotRequest,
} from '@agentbrowser/engine';
import {
  childEnvironment,
  classifyNavigationFailure,
  type EgressProxy,
  EngineError,
  NATIVE_FORM_EVIDENCE_LIMITS,
  normalizeEngineError,
  normalizeNavigationFailure,
  parseNativeFormEvidence,
  readVerifiedUpload,
} from '@agentbrowser/engine';
import {
  captureBrowserVersion,
  captureSessionDiagnostics,
  DELIVERED_ACTION_TYPES,
  DELIVERED_OBSERVATION_MODES,
  headedDisplayWarnings,
  isNavigationFailureReason,
  isNearTextTarget,
  isRefTarget,
  isScopeDenialCode,
  MAX_FORM_CONTROLS_PER_ROOT,
  type NavigationFailureReason,
  type NearTextTarget,
  refusalRule,
  type ScopeDenialCode,
  type SessionDiagnostics,
  validateUploadIntegrity,
} from '@agentbrowser/protocol';
import {
  type Browser,
  type BrowserContext,
  chromium,
  type ElementHandle,
  type JSHandle,
  type Locator,
  type Page,
} from 'playwright';
import { BodyRedirectGuard, followMethod, type GuardProbeLane } from './body-redirect-guard.js';
import {
  defaultBrandedChromeCandidates,
  extraChromiumArgs,
  preferBundledEnv,
  resolveBrandedChrome,
} from './chrome-binary.js';
import { admitPageFetchResponse } from './page-fetch-admission.js';
import { PageFetchLane, PROBE_NONCE_HEADER, type ProbeClaim } from './page-fetch-lane.js';
import { PageFetchController } from './page-fetch-probe.js';

/** Each scoped context's redirect guard, so new pages wait until it is armed. */
const redirectGuards = new WeakMap<BrowserContext, BodyRedirectGuard>();

/** Each scoped context's probe claim registry (ADR-030 P0-2). */
const pageFetchLanes = new WeakMap<BrowserContext, PageFetchLane>();

const inFlightByContext = new WeakMap<BrowserContext, InFlightRequests>();
/** Contexts whose service workers run, in a browser that does not report their requests. */
const hiddenWorkerRequests = new WeakSet<BrowserContext>();

const withoutCookies = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'cookie'));

/**
 * Each routed context's admission gate (ADR-033 review F1): a cookie
 * replacement freezes new admissions for the duration of the write, so the
 * window between the last quiescence read and the write cannot be raced by a
 * request that was admitted but uncounted.
 */
const admissionByContext = new WeakMap<
  BrowserContext,
  {
    frozen: Promise<void> | null;
    release: (() => void) | null;
    parked: Set<import('playwright').Request>;
  }
>();

import { g1CollectNamesPageFunction, g1DescribePageFunction } from './form-control-context.js';
import {
  classifyNestedContentUnobservable,
  type FrameContentProbe,
  frameElementProbePageFunction,
  hasLargeVisibleIframeSlot,
  iframeSlotPageFunction,
} from './nested-content.js';
import { ObservationReads } from './observation-read.js';
import {
  classifyEmptyObservation,
  frameSliceMs,
  SnapshotBudget,
  type SnapshotEvidence,
  sameSnapshotEvidence,
  snapshotDigest,
  snapshotTimeout,
} from './snapshot-evidence.js';

// Re-export engine types
export * from '@agentbrowser/engine';

/** An element captured at observation time, addressable by ref. */
interface StoredElement {
  ref?: string;
  role: string;
  name?: string;
  value?: string;
  /**
   * Value parsed from the ARIA snapshot before the DOM-binding boundary has
   * classified sensitivity. Untrusted by construction: promoted to `value`
   * only after the bound node is proven non-sensitive, and never serialized.
   */
  untrustedValue?: string;
  /** True when this element is classified sensitive and its values withheld. */
  valueRedacted?: boolean;
  visible: boolean;
  enabled: boolean;
  href?: string;
  hrefTruncated?: boolean;
  /**
   * Checked state for the aria checked roles (checkbox, radio, switch,
   * menuitemcheckbox, menuitemradio, option, treeitem); absent when
   * unknowable (tri-state mixed, or the authoritative read failed).
   */
  checked?: boolean | undefined;
  /** Set on role:"fileinput" elements: binds by ordinal over input[type=file]. */
  fileInputIndex?: number;
  /**
   * Set on role:"control" elements (form controls the ARIA snapshot missed):
   * binds by ordinal over the formControls candidate selector.
   */
  formControlIndex?: number;
  /**
   * Set on role:"html-summary" elements (a details' first summary, which the ARIA snapshot
   * cannot emit): binds by ordinal over SUMMARY_SELECTOR.
   */
  summaryIndex?: number;
  /**
   * An aria-haspopup summary: include:["formControls"] mints it as `control` instead, so it
   * never counts toward the base rows (switching the include must not bump the revision).
   */
  menuSummary?: boolean;
  /** Expanded state of a disclosure control (html-summary: its details' `open`). */
  expanded?: boolean;
  attributes?: Record<string, string>;
  /** Block-local nesting depth from the aria snapshot (absent = 0). */
  depth?: number;
  /** Snapshot block identity (absent = 0 main frame; frames increment). */
  block?: number;
  /** Row/section context for generic-named custom controls (G1). */
  context?: string;
  /** Enrichment-minted marker (protocol, round-15/F2). */
  minted?: boolean;
}

/** The DOM surface the page function touches (the engine compiles without the DOM lib). */
interface SummaryDomNode {
  nodeType: number;
  tagName?: string;
  textContent: string | null;
  childNodes: ArrayLike<SummaryDomNode>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): { width: number; height: number };
  parentElement: { open?: boolean } | null;
  ownerDocument: {
    getElementById(id: string): SummaryDomNode | null;
    defaultView: {
      getComputedStyle(
        node: unknown,
        pseudo?: string
      ): { visibility: string; display: string; content: string };
    } | null;
  };
}

/**
 * Self-contained (serialized into the page by evaluateAll). The accessible name follows the
 * browser's name computation for a summary, pinned against Chromium's own AX names: valid
 * aria-labelledby targets (each by its aria-label, else its text), then aria-label, then the
 * rendered subtree (display:none, visibility:hidden, aria-hidden and script/style/template
 * excluded; a nested element's aria-label replaces its text; img alt; <br> as a space; ::before
 * and ::after content), then title.
 */
function summaryInfoPageFunction(nodes: SummaryDomNode[]): SummaryInfo[] {
  const ROLES = new Set(
    (
      'alert alertdialog application article banner blockquote button caption cell checkbox code ' +
      'columnheader combobox complementary contentinfo definition deletion dialog directory ' +
      'document emphasis feed figure form generic grid gridcell group heading img insertion link ' +
      'list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox ' +
      'menuitemradio meter navigation none note option paragraph presentation progressbar radio ' +
      'radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider ' +
      'spinbutton status strong subscript superscript switch tab table tablist tabpanel term ' +
      'textbox time timer toolbar tooltip tree treegrid treeitem'
    ).split(' ')
  );
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
  const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();
  const styleOf = (node: SummaryDomNode, pseudo?: string) =>
    node.ownerDocument.defaultView?.getComputedStyle(node, pseudo);
  const pseudoText = (node: SummaryDomNode, pseudo: string): string => {
    const content = styleOf(node, pseudo)?.content ?? 'none';
    return /^"(.*)"$/.test(content) ? content.slice(1, -1) : '';
  };
  const hidden = (el: SummaryDomNode): boolean => {
    const style = styleOf(el);
    return (
      el.getAttribute('aria-hidden') === 'true' ||
      style?.display === 'none' ||
      style?.visibility === 'hidden'
    );
  };
  const subtreeText = (node: SummaryDomNode): string => {
    let text = pseudoText(node, '::before');
    for (const child of Array.prototype.slice.call(node.childNodes) as SummaryDomNode[]) {
      if (child.nodeType === 3) {
        text += child.textContent ?? '';
        continue;
      }
      if (child.nodeType !== 1 || SKIP_TAGS.has(child.tagName ?? '') || hidden(child)) continue;
      if (child.tagName === 'BR') {
        text += ' ';
        continue;
      }
      if (child.tagName === 'IMG') {
        text += ` ${child.getAttribute('alt') ?? ''} `;
        continue;
      }
      const label = collapse(child.getAttribute('aria-label') ?? '');
      text += label ? ` ${label} ` : subtreeText(child);
    }
    return text + pseudoText(node, '::after');
  };
  return Array.prototype.map.call(nodes, (node: SummaryDomNode, index: number): SummaryInfo => {
    const labelledBy = (node.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => {
        const target = node.ownerDocument.getElementById(id);
        if (!target) return '';
        return collapse(target.getAttribute('aria-label') ?? '') || collapse(subtreeText(target));
      })
      .join(' ');
    const name =
      collapse(labelledBy) ||
      collapse(node.getAttribute('aria-label') ?? '') ||
      collapse(subtreeText(node)) ||
      collapse(node.getAttribute('title') ?? '');
    const rect = node.getBoundingClientRect();
    const role = (node.getAttribute('role') ?? '').trim().split(/\s+/)[0] ?? '';
    return {
      index,
      name,
      expanded: node.parentElement?.open === true,
      visible: rect.width > 0 && rect.height > 0 && styleOf(node)?.visibility !== 'hidden',
      explicitRole: ROLES.has(role.toLowerCase()),
      hasPopup: node.hasAttribute('aria-haspopup'),
    };
  }) as SummaryInfo[];
}

/**
 * The page function runs in the page's world, so its output is untrusted: a page that patches
 * built-ins can return anything. Rows are kept only when every field has the right type and the
 * index is a real position among the `count` matches; names are clamped like any element name.
 */
export function validateSummaryInfos(
  raw: unknown,
  count: number
): { valid: SummaryInfo[]; dropped: number } {
  if (!Array.isArray(raw)) return { valid: [], dropped: count };
  const valid: SummaryInfo[] = [];
  const seen = new Set<number>();
  let dropped = 0;
  for (const row of raw.slice(0, count)) {
    const candidate = row as Partial<Record<keyof SummaryInfo, unknown>> | null;
    const ok =
      candidate !== null &&
      typeof candidate === 'object' &&
      Number.isInteger(candidate.index) &&
      (candidate.index as number) >= 0 &&
      (candidate.index as number) < count &&
      !seen.has(candidate.index as number) &&
      typeof candidate.name === 'string' &&
      typeof candidate.expanded === 'boolean' &&
      typeof candidate.visible === 'boolean' &&
      typeof candidate.explicitRole === 'boolean' &&
      typeof candidate.hasPopup === 'boolean';
    if (!ok) {
      dropped += 1;
      continue;
    }
    seen.add(candidate.index as number);
    valid.push({
      index: candidate.index as number,
      name: (candidate.name as string).slice(0, 512),
      expanded: candidate.expanded as boolean,
      visible: candidate.visible as boolean,
      explicitRole: candidate.explicitRole as boolean,
      hasPopup: candidate.hasPopup as boolean,
    });
  }
  return { valid, dropped: dropped + Math.max(0, raw.length - count) };
}

/** Per-input metadata shared by the fileInputs observe scan and ambiguity details. */
interface FileInputInfo {
  index: number;
  name?: string;
  id?: string;
  accept?: string;
  multiple?: boolean;
  visible: boolean;
}

/** Per-control metadata shared by the formControls observe scan and binding. */
interface FormControlInfo {
  /** Position within the full CONTROL_SELECTOR match list (document order). */
  index: number;
  name?: string;
  /**
   * Row/section context for controls whose accessible name is generic or
   * duplicated ("Access: No access" style Primer menus): the nearest
   * enclosing row label, plus the section heading when one is found. See
   * docs/agent-handoffs/AGENTBROWSER_UI_GAPS_2026-10-10.md (G1).
   */
  context?: string;
  tag: string;
  id?: string;
  automationId?: string;
  visible: boolean;
  /** Enrichment-minted marker (protocol, round-15/F2). */
  minted?: boolean;
}

interface NodeBinding extends SnapshotEvidence {
  handle: ElementHandle;
  locator: Locator;
  /**
   * A disclosure's observed state: its own snapshot omits it, so an act re-reads the parent
   * details' `open` attribute (in Playwright's isolated world) and refuses on a change.
   */
  expectedOpen?: boolean;
  formEvidence?: Record<string, string>;
  /** Owning child frame for frame-scoped form-identity evidence (T6). */
  frame?: import('playwright').Frame;
}

/** Read-only DOM evidence. WeakMap identities survive reordering, never replacement/navigation. */
interface FormEvidenceNode {
  tagName: string;
  id: string;
  type?: string;
  multiple?: boolean;
  value?: string;
  ownerDocument: FormEvidenceDocument;
  getBoundingClientRect(): { width: number; height: number };
  getAttribute(name: string): string | null;
  matches(selector: string): boolean;
  closest(selector: string): FormEvidenceNode | null;
  querySelector(selector: string): { textContent: string | null } | null;
  querySelectorAll(selector: string): ArrayLike<{ textContent: string | null }>;
}
interface FormEvidenceDocument {
  activeElement: FormEvidenceNode | null;
  querySelectorAll(selector: string): ArrayLike<FormEvidenceNode>;
  defaultView: { getComputedStyle(node: FormEvidenceNode): { visibility: string } } | null;
}
interface FormPopupEvidence {
  state: 'ready' | 'pending' | 'invalid';
  popup?: FormEvidenceNode;
  owner?: FormEvidenceNode;
}
interface FormIdentityState {
  nodes: WeakMap<object, string>;
  next: number;
  document: string;
  root: object;
  ownerDocument: object;
  token(node: object): string;
  popups?: WeakMap<object, FormPopupEvidence>;
}

// --- TD-BROWSER-18 gap 1: custom combobox driving --------------------------
// Structural DOM views for the click-open combobox flow (this package
// compiles without DOM lib, mirroring the FormEvidence* pattern above).

interface ComboboxControlNode {
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}

interface ComboboxOptionNode {
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number };
  textContent: string | null;
}

interface ComboboxDocument {
  getElementById(id: string): {
    querySelectorAll(selector: string): ArrayLike<ComboboxOptionNode>;
  } | null;
  querySelectorAll(selector: string): ArrayLike<ComboboxOptionNode>;
  defaultView: {
    getComputedStyle(node: ComboboxOptionNode): { display: string; visibility: string };
  } | null;
}

interface ComboboxPattern {
  /** role=combobox or aria-haspopup=listbox — widget-shaped like a combobox. */
  combobox: boolean;
  /** combobox AND a drivable open affordance (see comboboxPattern below). */
  drivable: boolean;
  expanded: string | null;
  scopeId: string | null;
  autocomplete: string | null;
}

interface ComboboxRow {
  /** Index in the UNfiltered [role="option"] list, so Playwright can
   * re-address the row for a real (trusted) click after visibility filtering. */
  index: number;
  text: string;
  disabled: boolean;
}

/**
 * Classify a select target as a drivable ARIA combobox (TD-18 gap 1).
 * `combobox` admits role=combobox or aria-haspopup=listbox; `drivable` also
 * requires an open affordance — aria-expanded present, an id-referenced popup
 * (aria-controls/aria-owns), or the listbox popup token itself — so a bare
 * widget-shaped div keeps the tier-1 fast-fail instead of a blind click.
 */
function comboboxPattern(node: ComboboxControlNode): ComboboxPattern {
  const role = (node.getAttribute('role') ?? '').toLowerCase();
  const popup = (node.getAttribute('aria-haspopup') ?? '').toLowerCase();
  const listboxPopup = popup.split(/\s+/).includes('listbox');
  const combobox = role === 'combobox' || listboxPopup;
  const scopeId = node.getAttribute('aria-controls') ?? node.getAttribute('aria-owns');
  const drivable =
    combobox && (node.hasAttribute('aria-expanded') || scopeId !== null || listboxPopup);
  return {
    combobox,
    drivable,
    expanded: node.getAttribute('aria-expanded'),
    scopeId,
    autocomplete: node.getAttribute('aria-autocomplete'),
  };
}

/**
 * Visible option rows for an open combobox: scoped to the aria-controls /
 * aria-owns popup when it resolves, document-wide otherwise (portaled
 * popups), with hidden rows filtered out. Capped at 100 rows — options are
 * page data, and the list only feeds matching and a bounded not-found report.
 */
function visibleComboboxOptions(scopeId: string | null): ComboboxRow[] {
  const doc = (globalThis as unknown as { document: ComboboxDocument }).document;
  const view = doc.defaultView;
  const scope = (scopeId !== null ? doc.getElementById(scopeId) : null) ?? doc;
  const nodes = scope.querySelectorAll('[role="option"]');
  const rows: ComboboxRow[] = [];
  const limit = Math.min(nodes.length, 500);
  for (let i = 0; i < limit; i++) {
    const node = nodes[i];
    if (!node) continue;
    const box = node.getBoundingClientRect();
    const style = view?.getComputedStyle(node);
    if (box.width <= 0 || box.height <= 0) continue;
    if (
      style !== undefined &&
      (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')
    ) {
      continue;
    }
    rows.push({
      index: i,
      text: (node.getAttribute('aria-label') ?? node.textContent ?? '').trim().replace(/\s+/g, ' '),
      disabled: node.getAttribute('aria-disabled') === 'true',
    });
  }
  return rows.slice(0, 100);
}

/**
 * Re-resolve one scanned row for the click, inside the SAME root the scan
 * used (popup element when its id resolves, else the document) so the
 * ordinal can never drift because a second DOM-resident listbox sits
 * earlier in the DOM. The row's text is re-verified: if the widget
 * re-rendered between scan and click, refusing (stale) beats clicking a
 * neighboring row.
 */
function comboboxOptionAt(args: {
  scopeId: string | null;
  index: number;
  text: string;
}): ComboboxOptionNode | null {
  const doc = (globalThis as unknown as { document: ComboboxDocument }).document;
  const scope = (args.scopeId !== null ? doc.getElementById(args.scopeId) : null) ?? doc;
  const node = scope.querySelectorAll('[role="option"]')[args.index];
  if (!node) return null;
  const text = (node.getAttribute('aria-label') ?? node.textContent ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  return text === args.text ? node : null;
}

/** Browser-only structural views keep this engine free of DOM runtime/type dependencies. */
interface NativeCaptureNode extends FormEvidenceNode {
  name: string;
  action: string;
  method: string;
  form: NativeCaptureNode | null;
  disabled: boolean;
  required: boolean;
  checked: boolean;
  indeterminate: boolean;
  selectedIndex: number;
  textContent: string | null;
  shadowRoot: object | null;
  isContentEditable: boolean;
  options: ArrayLike<{ value: string; label: string; selected: boolean; disabled: boolean }>;
  files: ArrayLike<NativeCaptureFile> | null;
}
interface NativeCaptureFile {
  name: string;
  type: string;
  size: number;
  lastModified: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}
interface NativeCaptureDocument {
  documentElement: NativeCaptureNode;
  URL: string;
  createTreeWalker(
    root: NativeCaptureNode,
    whatToShow: number
  ): {
    nextNode(): NativeCaptureNode | null;
  };
  defaultView: {
    getComputedStyle(node: NativeCaptureNode): { visibility: string };
    crypto: { subtle: { digest(algorithm: string, bytes: ArrayBuffer): Promise<ArrayBuffer> } };
  } | null;
}

/** Cooperative native pages only; opaque closed roots are outside this bounded contract. */
async function captureNativeFormEvidence({
  state,
  limits,
}: {
  state: FormIdentityState;
  limits: typeof NATIVE_FORM_EVIDENCE_LIMITS;
}): Promise<NativeFormEvidence> {
  const doc = (globalThis as unknown as { document: NativeCaptureDocument }).document;
  const root = doc.documentElement;
  const documentId = state.document;
  const refuse = (): never => {
    throw new Error('Native form evidence unavailable');
  };
  const bounded = (value: unknown, maximum: number = limits.identifier): string => {
    if (typeof value !== 'string' || value.length > maximum) return refuse();
    return value;
  };
  const inventory = () => {
    if (
      state.ownerDocument !== doc ||
      state.root !== root ||
      doc.documentElement !== root ||
      state.document !== documentId
    )
      refuse();
    const forms: NativeCaptureNode[] = [];
    const nodes: NativeCaptureNode[] = [];
    const ids = new Set<string>();
    const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
    let node: NativeCaptureNode | null = root;
    let visited = 0;
    while (node) {
      if (++visited > limits.treeElements) refuse();
      const tag = node.tagName.toLowerCase();
      if (
        node.shadowRoot ||
        node.isContentEditable ||
        tag.includes('-') ||
        ['iframe', 'frame', 'object', 'embed', 'output', 'meter', 'progress', 'optgroup'].includes(
          tag
        ) ||
        node.getAttribute('role') !== null ||
        node.getAttribute('shadowrootmode') !== null
      )
        refuse();
      if (node.id) {
        if (ids.has(node.id)) refuse();
        ids.add(node.id);
      }
      if (tag === 'form') {
        forms.push(node);
        if (forms.length > 1) refuse();
      }
      if (['input', 'textarea', 'select', 'button'].includes(tag)) {
        nodes.push(node);
        if (nodes.length > limits.controls) refuse();
      }
      node = walker.nextNode();
    }
    const form = forms[0];
    if (!form || nodes.length === 0) return refuse();
    const files: NativeCaptureFile[] = [];
    const controls = nodes.map((control): NativeFormControlEvidence => {
      if (control.form !== form) return refuse();
      const tag = control.tagName.toLowerCase() as NativeFormControlEvidence['tag'];
      const type = bounded(control.type ?? tag);
      if (tag === 'input' && !limits.inputTypes.includes(type)) refuse();
      if (control.multiple || control.indeterminate) refuse();
      const block = control.closest('fieldset');
      const rect = control.getBoundingClientRect();
      const visibility = doc.defaultView?.getComputedStyle(control).visibility;
      // Same sensitivity policy as observed values, with one documented
      // exception: hidden inputs keep their value here. This inventory feeds
      // the application-witness tamper comparison, whose hidden-drift check
      // needs those page-generated tokens; hidden inputs are not a user-
      // typeable channel, so credentials do not flow through them by fill.
      // That exception never overrides an explicit sensitive-fill mark: a
      // marked node stays redacted whatever its type. A missing policy falls
      // back to the type/autocomplete check, never to disclosure.
      const policy = (globalThis as SensitiveInputPolicyGlobals).__agentbrowserSensitivePolicy;
      const credentialSensitive = policy
        ? policy.classify(control)
        : type === 'password' ||
          /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)(\s|$)/.test(
            (control.getAttribute('autocomplete') ?? '').toLowerCase()
          );
      const sensitive =
        (credentialSensitive && type !== 'hidden') || (policy?.marked(control) ?? false);
      const item: NativeFormControlEvidence = {
        nodeId: state.token(control),
        blockId: block ? state.token(block) : null,
        id: bounded(control.id),
        name: bounded(control.name),
        tag,
        type,
        value: sensitive ? '' : bounded(control.value, limits.value),
        valueRedacted: sensitive,
        disabled: control.matches(':disabled'),
        required: Boolean(control.required),
        visible:
          rect.width > 0 && rect.height > 0 && visibility !== 'hidden' && visibility !== 'collapse',
      };
      if (type === 'checkbox' || type === 'radio') item.checked = control.checked;
      if (tag === 'select') {
        if (control.options.length > limits.options) refuse();
        item.selectedIndex = control.selectedIndex;
        item.options = Array.from(control.options, (option) => ({
          value: bounded(option.value, limits.value),
          label: bounded(option.label),
          selected: option.selected,
          disabled: option.disabled,
        }));
      }
      if (tag === 'button') item.text = bounded(control.textContent ?? '', limits.text);
      if (type === 'file') {
        if (!control.files || control.files.length > limits.files) return refuse();
        item.files = Array.from(control.files, (file) => {
          if (
            !Number.isSafeInteger(file.size) ||
            file.size < 0 ||
            file.size > limits.fileBytes ||
            !Number.isFinite(file.lastModified)
          )
            refuse();
          files.push(file);
          if (files.length > limits.files) refuse();
          return {
            name: bounded(file.name),
            type: bounded(file.type, limits.mimeType),
            size: file.size,
            lastModified: file.lastModified,
            sha256: '',
          };
        });
      }
      return item;
    });
    const evidence: NativeFormEvidence = {
      url: bounded(doc.URL, limits.url),
      documentId,
      form: {
        nodeId: state.token(form),
        id: bounded(form.id),
        name: bounded(form.name),
        action: bounded(form.action, limits.url),
        method: bounded(form.method),
      },
      controls,
    };
    const serialized = JSON.stringify(evidence);
    if (new TextEncoder().encode(serialized).byteLength > limits.serializedBytes) refuse();
    return { evidence, serialized, form, nodes, files };
  };
  const before = inventory();
  const hashes: string[] = [];
  for (const file of before.files) {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size || bytes.byteLength > limits.fileBytes) refuse();
    const digest = await doc.defaultView?.crypto.subtle.digest('SHA-256', bytes);
    if (!digest) return refuse();
    hashes.push(
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    );
  }
  const after = inventory();
  if (
    before.serialized !== after.serialized ||
    before.form !== after.form ||
    before.nodes.some((node, index) => node !== after.nodes[index]) ||
    before.files.some((file, index) => file !== after.files[index])
  )
    refuse();
  let index = 0;
  for (const control of before.evidence.controls) {
    for (const file of control.files ?? []) file.sha256 = hashes[index++] ?? refuse();
  }
  return before.evidence;
}

/** One bounded ownership index per observation; refreshed again before dispatch. */
function refreshFormPopupEvidence(state: FormIdentityState): void {
  const doc = (globalThis as unknown as { document: FormEvidenceDocument }).document;
  const nodes = doc.querySelectorAll('[id], [role="combobox"], [role="listbox"]');
  const evidence = new WeakMap<object, FormPopupEvidence>();
  state.popups = evidence;
  // If the index cannot be complete, omitted evidence is invalid, never a guess.
  if (nodes.length > 10_000) return;
  const ids = new Map<string, FormEvidenceNode[]>();
  const controls: FormEvidenceNode[] = [];
  const popups: FormEvidenceNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node) continue;
    if (node.id) {
      const matches = ids.get(node.id) ?? [];
      matches.push(node);
      ids.set(node.id, matches);
    }
    const role = node.getAttribute('role');
    if (role === 'combobox' && node.tagName !== 'SELECT') controls.push(node);
    if (role === 'listbox') popups.push(node);
  }
  const owners = new Map<FormEvidenceNode, Set<FormEvidenceNode>>();
  const candidates = new Map<FormEvidenceNode, FormEvidenceNode>();
  for (const control of controls) {
    const controlsValue = control.getAttribute('aria-controls') ?? '';
    const ownsValue = control.getAttribute('aria-owns') ?? '';
    if (controlsValue.length + ownsValue.length > 1024) {
      state.popups = new WeakMap();
      return;
    }
    const references = [
      ...new Set(`${controlsValue} ${ownsValue}`.trim().split(/\s+/).filter(Boolean)),
    ];
    if (references.length > 32) {
      state.popups = new WeakMap();
      return;
    }
    let invalid = false;
    let missing = references.length === 0;
    const resolved = new Set<FormEvidenceNode>();
    for (const reference of references) {
      const matches = ids.get(reference) ?? [];
      if (matches.length === 0) missing = true;
      else if (matches.length !== 1 || matches[0]?.getAttribute('role') !== 'listbox')
        invalid = true;
      // Record every declared owner, even an ambiguous one, so another control
      // cannot claim a popup simply because its competitor has invalid markup.
      for (const popup of matches) {
        if (popup.getAttribute('role') !== 'listbox') continue;
        const declaredOwners = owners.get(popup) ?? new Set<FormEvidenceNode>();
        declaredOwners.add(control);
        owners.set(popup, declaredOwners);
        resolved.add(popup);
      }
    }
    if (invalid || resolved.size > 1 || (missing && references.length > 1)) {
      evidence.set(control, { state: 'invalid' });
    } else if (missing) evidence.set(control, { state: 'pending' });
    else {
      const popup = [...resolved][0];
      if (popup) candidates.set(control, popup);
      else evidence.set(control, { state: 'invalid' });
    }
  }
  for (const popup of popups) evidence.set(popup, { state: 'invalid' });
  for (const [owner, popup] of candidates) {
    if (owners.get(popup)?.size !== 1) {
      evidence.set(owner, { state: 'invalid' });
      continue;
    }
    const box = popup.getBoundingClientRect();
    const visibility = doc.defaultView?.getComputedStyle(popup).visibility;
    const visible =
      box.width > 0 && box.height > 0 && visibility !== 'hidden' && visibility !== 'collapse';
    const entry: FormPopupEvidence = visible
      ? { state: 'ready', popup, owner }
      : { state: 'pending' };
    evidence.set(owner, entry);
    evidence.set(popup, entry);
  }
}
function captureFormEvidence(
  node: FormEvidenceNode,
  state: FormIdentityState
): { attributes: Record<string, string>; value?: string } {
  const token = (element: FormEvidenceNode) => state.token(element);
  const identity = (element: FormEvidenceNode): Record<string, string> => {
    const block = element.closest('fieldset');
    const attributes: Record<string, string> = {
      tag: element.tagName.toLowerCase(),
      'autofill-node': token(element),
      'autofill-block': block ? token(block) : '',
    };
    for (const name of ['id', 'data-automation-id', 'aria-autocomplete']) {
      const value = element.getAttribute(name);
      if (value !== null) attributes[name] = value.slice(0, 512);
    }
    if (block) {
      attributes['fieldset-id'] = block.id.slice(0, 512);
      attributes['fieldset-label'] = (block.querySelector(':scope > legend')?.textContent ?? '')
        .trim()
        .slice(0, 512);
    }
    return attributes;
  };
  const attributes = identity(node);
  if (node.tagName === 'INPUT') attributes.type = node.type ?? 'text';
  if (node.tagName === 'SELECT' && node.multiple) attributes.multiple = 'true';
  const role = node.getAttribute('role');
  if (role === 'combobox' && node.tagName !== 'SELECT') {
    const popup = state.popups?.get(node);
    attributes['autofill-popup-state'] = popup?.state ?? 'invalid';
    attributes['autofill-focused'] = String(node.ownerDocument.activeElement === node);
    if (popup?.popup) attributes['autofill-popup'] = token(popup.popup);
  } else if (role === 'option' && node.tagName !== 'OPTION') {
    const parent = node.closest('[role="listbox"]');
    const popup = parent ? state.popups?.get(parent) : undefined;
    attributes['autofill-popup-state'] = popup?.state ?? 'invalid';
    if (popup?.popup && popup.owner) {
      attributes['autofill-popup'] = token(popup.popup);
      attributes['autofill-owner'] = token(popup.owner);
      attributes['autofill-owner-context'] = JSON.stringify(identity(popup.owner));
      attributes['autofill-owner-focused'] = String(
        node.ownerDocument.activeElement === popup.owner
      );
      const box = popup.owner.getBoundingClientRect();
      const visibility = node.ownerDocument.defaultView?.getComputedStyle(popup.owner).visibility;
      attributes['autofill-owner-visible'] = String(
        box.width > 0 && box.height > 0 && visibility !== 'hidden' && visibility !== 'collapse'
      );
      attributes['autofill-owner-enabled'] = String(
        !popup.owner.matches(':disabled') && popup.owner.getAttribute('aria-disabled') !== 'true'
      );
    }
  }
  // Known React-Select markup keeps the committed selection outside the input,
  // whose value only contains transient query text. Capture bounded committed
  // labels; absence or incomplete capture can never be treated as a commit.
  const valueContainer = node.tagName === 'INPUT' ? node.closest('.select__value-container') : null;
  if (valueContainer) {
    const single = valueContainer.querySelector('.select__single-value')?.textContent?.trim();
    if (single && single.length <= 512) attributes['autofill-committed'] = single;

    // T6 W2: only a multi-value container can hold a chip set.
    attributes['autofill-multi'] = String(
      valueContainer.matches('.select__value-container--is-multi')
    );
    const candidates = valueContainer.querySelectorAll('.select__multi-value__label');
    let complete = candidates.length <= 32;
    const members: string[] = [];
    if (complete) {
      for (let index = 0; index < candidates.length; index++) {
        const label = candidates[index]?.textContent?.trim() ?? '';
        if (label.length > 512) {
          complete = false;
          break;
        }
        members.push(label);
      }
    }
    const encoded = complete ? JSON.stringify(members) : '';
    if (encoded.length > 16_384) complete = false;
    attributes['autofill-committed-members-complete'] = String(complete);
    if (complete) attributes['autofill-committed-members'] = encoded;
  }
  // T6 W2: a known React-Select chip remove control is tied to the combobox that owns its value
  // container and to its chip's label, so a removal can never reach another widget's chip. (The
  // label is also the control's accessible name, "Remove <label>", so it reveals nothing new.)
  if (role === 'button' && node.matches('.select__multi-value__remove')) {
    const chip = node.closest('.select__multi-value');
    const owner = node
      .closest('.select__value-container')
      ?.querySelector('input[role="combobox"]') as FormEvidenceNode | null | undefined;
    const label = chip?.querySelector('.select__multi-value__label')?.textContent?.trim();
    if (owner && label !== undefined && label.length > 0 && label.length <= 512) {
      attributes['autofill-chip-owner'] = token(owner);
      attributes['autofill-chip-label'] = label;
    }
  }
  // Credentials never become additional observation evidence.
  const readable =
    node.tagName === 'TEXTAREA' ||
    node.tagName === 'SELECT' ||
    (node.tagName === 'INPUT' && node.type !== 'password' && node.type !== 'hidden');
  return { attributes, ...(readable && node.value !== undefined ? { value: node.value } : {}) };
}

/**
 * Candidates for include:["formControls"]: interactive elements the ARIA
 * snapshot can miss because they carry no role attribute. Role-attributed
 * elements are excluded here - they are presumed covered by the snapshot.
 */
/** Bounded child-frame traversal depth for observation (T6). */
const MAX_FRAME_DEPTH = 3;
const MAX_FILENAME_LENGTH = 255;

/**
 * Evaluated in ANY frame context to mint that context's form-identity
 * state: stable per-node tokens scoped to the frame's current document.
 */
function formIdentityStateInit(id: string): FormIdentityState {
  const doc = (globalThis as unknown as { document: NativeCaptureDocument }).document;
  return {
    nodes: new WeakMap(),
    next: 0,
    document: id,
    root: doc.documentElement,
    ownerDocument: doc,
    token(node: object) {
      let value = this.nodes.get(node);
      if (!value) {
        value = `${this.document}:${++this.next}`;
        this.nodes.set(node, value);
      }
      return value;
    },
  };
}

const FORM_CONTROL_SELECTOR = [
  '[aria-haspopup]:not([role])',
  '[data-automation-id]:not(button):not(a):not(input):not(select):not(textarea):not([role])',
  'div[onclick]:not([role])',
  'span[onclick]:not([role])',
].join(', ');

/**
 * A native disclosure's control: HTML-AAM maps only a details element's FIRST summary child,
 * with no ARIA role (computed role `html-summary`), so Playwright's aria snapshot folds its text
 * into the parent group and mints no control. A summary with a valid explicit role is already in
 * the snapshot under that role, so the scan skips it (an empty or unknown role is ignored by the
 * browser, which still exposes the disclosure, so that one is minted).
 */
const SUMMARY_SELECTOR = 'details > summary:first-of-type';
/** Light DOM only: matches CDP DOM.querySelectorAll's document order exactly. */
const SUMMARY_LOCATOR = `css:light=${SUMMARY_SELECTOR}`;
/** Longest an act waits to re-read a disclosure's `open` state before refusing. */
const DISCLOSURE_STATE_READ_MS = 1000;

/** Boundlessness guard: at most this many controls are minted per observation. */
const MAX_FORM_CONTROLS = MAX_FORM_CONTROLS_PER_ROOT;

/**
 * Roles whose elements can carry an observed value. Only these (and any
 * element the ARIA snapshot gave a value) pay the sensitivity probe; other
 * roles can hold nothing to withhold.
 */
/** F2: concurrent per-element binding round trips in one observation. */
const BIND_CONCURRENCY = 8;
/**
 * Longest a single element's aria capture may wait. Captures of a just-resolved node take a few
 * milliseconds; this only bounds the miss where the node changed between resolve and capture.
 */
const ELEMENT_CAPTURE_SLICE_MS = 500;

const VALUE_BEARING_ROLES = new Set([
  'textbox',
  'passwordbox',
  'searchbox',
  'spinbutton',
  'combobox',
  'slider',
  'option',
  'treeitem',
  'control',
]);
// Late async normalization (masking, formatting) can race the post-fill readback;
// a mismatching value is re-read once after this much settle time.
const FILL_VERIFY_SETTLE_MS = 250;
// TD-BROWSER-18 gap 1: bound on every step of custom-combobox driving (control
// click, popup-open wait, option-row click). The point of the combobox path is
// to never wait out the 30s actionability default again.
const COMBOBOX_OPEN_TIMEOUT_MS = 5000;
// Review R3: the not-found listing quotes page data into an error message —
// cap the total, clip each item, and strip quotes/newlines so the list stays
// bounded and unambiguous.
const COMBOBOX_LISTING_ITEM_MAX_CHARS = 120;
const COMBOBOX_LISTING_MAX_BYTES = 1024;

function boundedComboboxListing(options: string[]): { text: string; items: string[] } {
  const clean = (raw: string) => raw.replace(/["\\\n\r\t]/g, ' ').trim();
  const lines: string[] = [];
  const items: string[] = [];
  let bytes = 0;
  let omitted = 0;
  for (const option of options) {
    let cleaned = clean(option);
    if (cleaned.length > COMBOBOX_LISTING_ITEM_MAX_CHARS) {
      cleaned = `${cleaned.slice(0, COMBOBOX_LISTING_ITEM_MAX_CHARS - 1)}…`;
    }
    const entry = `"${cleaned}"`;
    const cost = Buffer.byteLength(entry) + 2;
    if (bytes + cost > COMBOBOX_LISTING_MAX_BYTES) {
      omitted += 1;
      continue;
    }
    lines.push(entry);
    items.push(cleaned);
    bytes += cost;
  }
  if (omitted > 0) lines.push(`(+${omitted} more omitted)`);
  return { text: lines.join(', '), items };
}

/** Strip surrounding quotes and unescape from an aria snapshot value. */
function unquote(value: string): string {
  const trimmed = value.trim();
  const match = /^"((?:[^"\\]|\\.)*)"$/.exec(trimmed);
  return match?.[1] !== undefined ? match[1] : trimmed;
}

/**
 * Structural DOM surface the sensitivity policy reads. Evaluated in the
 * element's own frame context (handle.evaluate), so frame-hosted controls
 * classify against their own document.
 */
interface SensitivityNode {
  tagName: string;
  getAttribute(name: string): string | null;
}

/** In-page sensitivity policy installed per context by addInitScript. */
interface SensitiveInputPolicy {
  classify(node: SensitivityNode): boolean;
  mark(node: SensitivityNode, explicit: boolean): boolean;
  /** True only for nodes carrying an explicit sensitive-fill mark. */
  marked(node: SensitivityNode): boolean;
}

type SensitiveInputPolicyGlobals = { __agentbrowserSensitivePolicy?: SensitiveInputPolicy };

/**
 * The sensitivity policy body, installed once per browser context so every
 * frame document carries it (addInitScript runs in each). Self-contained:
 * Playwright serializes the function source into the page, so it may reference
 * only its own scope and globalThis — never module bindings.
 *
 * Policy: a native password or hidden input is always sensitive; credential
 * autocomplete tokens (password, one-time-code, payment card) are
 * policy-sensitive (labels alone can never establish safety, but those tokens
 * are explicit credential semantics); a node marked by an explicit sensitive
 * fill stays sensitive for the node lifetime — show-password toggles change
 * the input type, never the classification, and the WeakSet identity dies
 * with the node, which is exactly the element lifetime the guarantee covers.
 */
function sensitivityPolicyInit(): void {
  const globals = globalThis as SensitiveInputPolicyGlobals & {
    __agentbrowserSensitiveInputs?: WeakSet<object>;
  };
  const marks = (): WeakSet<object> => {
    const existing = globals.__agentbrowserSensitiveInputs;
    if (existing !== undefined) return existing;
    const created = new WeakSet<object>();
    globals.__agentbrowserSensitiveInputs = created;
    return created;
  };
  const policySensitive = (node: SensitivityNode): boolean => {
    if (node.tagName === 'INPUT') {
      const type = (node.getAttribute('type') ?? 'text').trim().toLowerCase();
      if (type === 'password' || type === 'hidden') return true;
    }
    const autocomplete = (node.getAttribute('autocomplete') ?? '').toLowerCase();
    return /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)(\s|$)/.test(
      autocomplete
    );
  };
  globals.__agentbrowserSensitivePolicy = {
    classify: (node) => marks().has(node) || policySensitive(node),
    marked: (node) => marks().has(node),
    mark: (node, explicit) => {
      const sensitive = explicit || marks().has(node) || policySensitive(node);
      if (sensitive) marks().add(node);
      return sensitive;
    },
  };
}

/**
 * Self-contained observe probe. A missing policy (a document that predates the
 * install, e.g. a CDP-adopted operator context) is an unknowable input type:
 * fail closed — withhold the value rather than expose it unvalidated.
 */
const classifySensitiveInput = (node: SensitivityNode): boolean => {
  const policy = (globalThis as SensitiveInputPolicyGlobals).__agentbrowserSensitivePolicy;
  return policy !== undefined ? policy.classify(node) : true;
};

/**
 * Self-contained fill probe: fillability for verification plus the effective
 * sensitivity (marking the node when explicit or policy-sensitive). A missing
 * policy fails closed.
 */
const sensitiveFillProbe = (
  element: SensitivityNode,
  explicit: boolean
): { fillable: boolean; sensitive: boolean } => {
  const policy = (globalThis as SensitiveInputPolicyGlobals).__agentbrowserSensitivePolicy;
  return {
    fillable: ['INPUT', 'TEXTAREA'].includes(element.tagName),
    sensitive: policy === undefined ? true : policy.mark(element, explicit),
  };
};

/** Bound a diagnostic promise; Playwright evaluate has no timeout of its own. */
async function withDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('deadline exceeded')), deadlineMs);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Canonical semantic fingerprint required by the engine contract:
 * `role_name_visible_X_enabled_Y[_value_Z]`.
 */
function canonicalFingerprint(element: StoredElement): string {
  return [
    element.role,
    element.name ?? '',
    `visible_${element.visible}`,
    `enabled_${element.enabled}`,
    element.value !== undefined && element.value !== '' ? `value_${element.value}` : '',
    // A disclosure's state is part of what was observed (only html-summary carries it).
    element.expanded !== undefined ? `expanded_${element.expanded}` : '',
  ]
    .filter(Boolean)
    .join('_');
}

/**
 * The ref of an action's target. Near-text targets (TD-BROWSER-18 gap 6)
 * are rewritten to minted refs before dispatch, so by the time a handler
 * reads the target there is always a ref; anything else is an internal
 * ordering bug, not a caller error.
 */
function targetRef(action: EngineAction): string {
  const target = action.target;
  if (target === undefined || !isRefTarget(target)) {
    throw new EngineError('INTERNAL', 'Action dispatched without a resolved ref target', false);
  }
  return target.ref;
}

// ============================================================================
// Near-text targeting (TD-BROWSER-18 gap 6): the geometric escape hatch for
// controls with no accessible name (settings rows with a bare "+ Add").
// ============================================================================

/** Longest accepted needle, mirroring the protocol bound. */
const NEAR_TEXT_MAX_LENGTH = 200;
/** Bounded refusal detail: candidates listed on TARGET_AMBIGUOUS. */
const NEAR_TEXT_MAX_CANDIDATES = 10;
/** Minted-ref ordinal space, disjoint from observation ordinals. */
const NEAR_TEXT_REF_BASE = 1_000_000;
/** A candidate is "in the text's row" when its band overlap is within this slack. */
const NEAR_TEXT_ROW_SLACK_PX = 2;

interface NearTextRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

interface NearTextControl {
  role: string;
  text: string;
  /** Absolute main-frame XPath; the locator that re-identifies the node. */
  xpath: string;
  rect: NearTextRect;
}

interface NearTextProbe {
  texts: NearTextRect[];
  controls: NearTextControl[];
  /** A probe bound was hit before the whole document was examined. */
  truncatedText: boolean;
  truncatedControls: boolean;
}

/**
 * Evaluated in the page: bounded visible-text and interactive-control probe.
 * Self-contained (page functions serialize without their module scope); the
 * fixed interactive-element selector — never a caller-supplied selector —
 * and the probe bounds live inside the function body.
 */
interface NearTextNode {
  textContent: string | null;
  parentElement: NearTextElement | null;
}
interface NearTextElement {
  tagName: string;
  textContent: string | null;
  disabled?: boolean;
  type?: string;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): {
    top: number;
    left: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  checkVisibility?(options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }): boolean;
  previousElementSibling: NearTextElement | null;
  parentElement: NearTextElement | null;
}
interface NearTextRange {
  setStart(node: NearTextNode, offset: number): void;
  setEnd(node: NearTextNode, offset: number): void;
  getBoundingClientRect(): {
    top: number;
    left: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}
interface NearTextDocument {
  body: NearTextElement | null;
  documentElement: NearTextElement;
  createTreeWalker(root: NearTextElement, whatToShow: number): { nextNode(): NearTextNode | null };
  createRange(): NearTextRange;
  querySelectorAll(selector: string): ArrayLike<NearTextElement>;
}
/**
 * Evaluated in the page: bounded visible-text and interactive-control probe.
 * Self-contained (page functions serialize without their module scope) and
 * structurally typed (this package compiles without the DOM lib).
 */
function probeNearText(needle: string): NearTextProbe {
  const SELECTOR = [
    'button',
    'a',
    'summary',
    'input',
    'select',
    'textarea',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="menuitem"]',
    '[role="tab"]',
    '[role="option"]',
    '[role="clickable"]',
  ].join(',');
  const MAX_TEXTS = 200;
  const MAX_CONTROLS = 500;
  const MAX_SCANNED_NODES = 4000;
  let truncatedText = false;
  let truncatedControls = false;
  // Same visibility gate for text containers as for controls: an invisible
  // (opacity 0, transparent, clipped) label must not steer targeting.
  const visiblyRendered = (el: NearTextElement): boolean => {
    if (
      typeof el.checkVisibility === 'function' &&
      !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  // Self-contained page function: no module closures survive serialization.
  const doc = (globalThis as unknown as { document: NearTextDocument }).document;
  const texts: NearTextRect[] = [];
  const root = doc.body ?? doc.documentElement;
  if (root !== null) {
    // 4 = NodeFilter.SHOW_TEXT (the global is not typed without the DOM lib).
    const walker = doc.createTreeWalker(root, 4);
    const lower = needle.toLowerCase();
    let scanned = 0;
    while (texts.length < MAX_TEXTS && scanned < MAX_SCANNED_NODES) {
      const node = walker.nextNode();
      if (node === null) break;
      scanned += 1;
      const content = node.textContent ?? '';
      if (!content.toLowerCase().includes(lower)) continue;
      // Visibility is judged on the element RENDERING the text, not the raw
      // rect: opacity/color/clip hiding otherwise passes a bounds check.
      const parent = node.parentElement;
      if (parent === null || !visiblyRendered(parent)) continue;
      // One rect PER MATCH, not per node: a wrapped label's node rect is the
      // union of its line boxes, which would smear the row band across the
      // whole paragraph. The sub-range rect is the line box the match sits in.
      let offset = content.toLowerCase().indexOf(lower);
      while (offset !== -1) {
        const range = doc.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + needle.length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          texts.push({ top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom });
          if (texts.length >= MAX_TEXTS) {
            truncatedText = true;
            break;
          }
        }
        offset = content.toLowerCase().indexOf(lower, offset + needle.length);
      }
    }
    if (scanned >= MAX_SCANNED_NODES && walker.nextNode() !== null) truncatedText = true;
  }

  const implicitRole = (el: NearTextElement): string => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'a') return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = el.type;
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      return 'textbox';
    }
    return 'generic';
  };
  const xpathOf = (el: NearTextElement): string | null => {
    const parts: string[] = [];
    let node: NearTextElement | null = el;
    while (node !== null && node !== doc.body) {
      if (node.parentElement === null) return null;
      let index = 1;
      let sibling = node.previousElementSibling;
      while (sibling !== null) {
        if (sibling.tagName === node.tagName) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
      node = node.parentElement;
    }
    if (node !== doc.body) return null;
    return `/html/body/${parts.join('/')}`;
  };

  const controls: NearTextControl[] = [];
  const elements = doc.querySelectorAll(SELECTOR);
  const limit = Math.min(elements.length, MAX_CONTROLS);
  if (elements.length > MAX_CONTROLS) truncatedControls = true;
  for (let index = 0; index < limit; index += 1) {
    const el = elements[index];
    if (el === undefined) break;
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (
      typeof el.checkVisibility === 'function' &&
      !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      continue;
    if (el.disabled === true) continue;
    if (el.getAttribute('aria-disabled') === 'true') continue;
    // Shadow-DOM hosts cannot be re-identified by a main-frame XPath; skip
    // rather than mint a binding that refuses on first use.
    const xpath = xpathOf(el);
    if (xpath === null) continue;
    controls.push({
      role: el.getAttribute('role') ?? implicitRole(el),
      text: (el.textContent ?? '').trim().slice(0, 120),
      xpath: xpath,
      rect: { top: box.top, left: box.left, right: box.right, bottom: box.bottom },
    });
  }
  return { texts, controls, truncatedText, truncatedControls };
}

/** Gap between rects on one axis: 0 when they overlap, else the separation. */
function axisGap(a: number, b: number, aEnd: number, bEnd: number): number {
  return Math.max(0, a - bEnd, b - aEnd);
}

function rectDistance(a: NearTextRect, b: NearTextRect): number {
  return Math.hypot(
    axisGap(a.left, b.left, a.right, b.right),
    axisGap(a.top, b.top, a.bottom, b.bottom)
  );
}

/** Horizontal gap between the text and the control (0 when overlapping). */
function horizontalGap(text: NearTextRect, control: NearTextRect): number {
  return axisGap(text.left, control.left, text.right, control.right);
}

/** True when the control sits at or right of the text's trailing edge (row actions trail labels). */
function trailsText(text: NearTextRect, control: NearTextRect): boolean {
  return control.left >= text.right - NEAR_TEXT_ROW_SLACK_PX;
}

interface NearTextChoice {
  outcome: 'ok' | 'no-text' | 'no-control' | 'no-row' | 'ambiguous';
  control?: NearTextControl;
  /** Listed (bounded) candidates when the outcome is ambiguous. */
  candidates?: NearTextControl[];
}

/**
 * Geometric selection over the bounded probe. Nearest mode: the unique
 * control with the smallest rect-to-rect distance to any needle match.
 * Row mode: controls vertically overlapping the needle's band, preferring
 * those trailing the label, then the horizontally nearest.
 */
function chooseNearControl(probe: NearTextProbe, row: boolean): NearTextChoice {
  if (probe.texts.length === 0) return { outcome: 'no-text' };
  if (probe.controls.length === 0) return { outcome: 'no-control' };

  if (!row) {
    let best = Number.POSITIVE_INFINITY;
    let chosen: NearTextControl | undefined;
    let ties: NearTextControl[] = [];
    for (const control of probe.controls) {
      let distance = Number.POSITIVE_INFINITY;
      for (const text of probe.texts)
        distance = Math.min(distance, rectDistance(text, control.rect));
      if (distance < best) {
        best = distance;
        chosen = control;
        ties = [control];
      } else if (distance === best) {
        ties.push(control);
      }
    }
    if (ties.length !== 1 || chosen === undefined) {
      return { outcome: 'ambiguous', candidates: ties.slice(0, NEAR_TEXT_MAX_CANDIDATES) };
    }
    return { outcome: 'ok', control: chosen };
  }

  // Row mode: band overlap, trailing preference, horizontal proximity.
  let bestKey: [number, number] | null = null;
  let chosen: NearTextControl | undefined;
  let ties: NearTextControl[] = [];
  for (const control of probe.controls) {
    let key: [number, number] | null = null;
    for (const text of probe.texts) {
      const vertical = axisGap(text.top, control.rect.top, text.bottom, control.rect.bottom);
      if (vertical > NEAR_TEXT_ROW_SLACK_PX) continue;
      const candidateKey: [number, number] = [
        trailsText(text, control.rect) ? 0 : 1,
        horizontalGap(text, control.rect),
      ];
      if (
        key === null ||
        candidateKey[0] < key[0] ||
        (candidateKey[0] === key[0] && candidateKey[1] < key[1])
      ) {
        key = candidateKey;
      }
    }
    if (key === null) continue;
    if (bestKey === null || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
      bestKey = key;
      chosen = control;
      ties = [control];
    } else if (key[0] === bestKey[0] && key[1] === bestKey[1]) {
      ties.push(control);
    }
  }
  if (chosen === undefined) return { outcome: 'no-row' };
  if (ties.length !== 1) {
    return {
      outcome: 'ambiguous',
      control: chosen,
      candidates: ties.slice(0, NEAR_TEXT_MAX_CANDIDATES),
    };
  }
  return { outcome: 'ok', control: chosen };
}

function describeNearCandidates(candidates: NearTextControl[]): string {
  return candidates
    .slice(0, 10)
    .map((c) => `${c.role} "${c.text === '' ? '(no text)' : c.text}"`)
    .join(', ');
}

/**
 * Post-upload read of an input's file names (both upload paths): a structural cast,
 * because this package compiles without the DOM lib. Returns null when the element is
 * not a file input; shared so the targeted and un-targeted paths cannot diverge.
 */
function readFileInputNames(el: unknown): string[] | null {
  const input = el as unknown as {
    type?: unknown;
    files?: ArrayLike<{ name: unknown }> | null;
  };
  return String(input.type) === 'file' && input.files
    ? Array.from(input.files, (f) => String(f.name))
    : null;
}

/**
 * P1-6a (ADR-033): stable per-page keys for same-page request correlation
 * (rotation detection). Opaque small integers assigned on first sight; keyed
 * by the Playwright Page object so a page keeps its key for life. Never part
 * of the ledger allowlist — the value carries no page identity.
 */
const pageKeys = new WeakMap<object, number>();
let nextPageKey = 0;

function isMainNavigation(
  request: import('playwright').Request,
  page: import('playwright').Page
): boolean {
  try {
    return request.isNavigationRequest() && request.frame() === page.mainFrame();
  } catch {
    return false;
  }
}

/** Mutable holder for routing request events out of the egress handler. */
export interface RequestEventSink {
  /** T10 M2: every request outcome, before page attribution (the engagement ledger). */
  record?: (record: import('@agentbrowser/engine').EngineRequestRecord) => void;
  readonly navigationFailures: WeakMap<
    import('playwright').Request,
    {
      kind: 'blocked' | 'failed';
      reason: NavigationFailureReason;
      scope?: ScopeDenialCode;
      rule?: string;
    }
  >;
  emit:
    | ((event: {
        type: 'request.started' | 'request.finished' | 'request.failed';
        timestamp: string;
        data: Record<string, unknown>;
        playwrightPage: unknown;
      }) => void)
    | undefined;
}

/**
 * PlaywrightChromiumEngine implements BrowserEngine using Playwright
 */
/** Synthetic denial served to the page for policy-blocked requests. */
const BLOCKED_RESPONSE = {
  status: 403,
  headers: { 'x-agentbrowser-blocked': '1' },
  contentType: 'text/plain',
  body: 'blocked by egress policy',
} as const;

export interface PlaywrightEngineOptions {
  /** Trusted adapters may disable coordinate input when their CDP subset is unqualified. */
  coordinateInput?: false;
  /** Held-dialog auto-settle grace in ms (default 5000). */
  dialogGraceMs?: number;
  /**
   * TD-BROWSER-16 phase 6 (ADR-025 §3): launch the SHARED (headless-pool)
   * Chromium with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`
   * — set while the login browser is enabled, so WebRTC cannot leak the
   * local network from a session carrying operator cookies. The flag is
   * fixed at the shared browser's first launch (the pool is memoized).
   */
  forceWebrtcIpHandlingPolicy?: boolean;
  /**
   * ADR-035: launch Chromium so that sessions can have an `egressProxy` with nothing around it.
   * Fixed for each browser at its launch, so it cannot be asked for later.
   */
  egressProxy?: boolean;
  /** Browser family: chromium (default), firefox, or webkit. */
  browser?: 'chromium' | 'firefox' | 'webkit';
  /**
   * Remote Chromium over CDP (ws:// or http:// endpoint). When set, the
   * engine connects instead of launching - the spec's RemoteCdpEngine
   * path (browser pools, container isolation). Requires chromium.
   */
  cdpEndpoint?: string;
  /** Explicit local-operator attachment to an already-running Chromium profile. */
  operatorCdp?: { endpoint: string; allowUnenforcedEgress?: boolean };
  /**
   * WebSocket handling. With no egress policy the default is 'off'
   * (upgrades untouched). With egress installed the default becomes
   * 'deny-all': the http choke point's fetch/fulfill proxy breaks page
   * WebSocket connections outright (upstream Playwright limitation,
   * verified empirically), so upgrades are closed cleanly instead of
   * failing opaquely. Selective forwarding (connectToServer) is likewise
   * broken under the proxy. Coverage is limited to Playwright's page
   * WebSocket routing; this is not a transport-wide containment guarantee.
   */
  webSocketPolicy?: 'off' | 'deny-all';
  /**
   * Root policy for routed requests in every session. Initial requests
   * and their first redirect targets are checked; later redirect hops
   * bypass Playwright routing. DNS checks do not pin browser connections.
   * Sessions may override via EngineSessionOptions.requestPolicy.
   */
  egress?: RequestPolicy;
  /**
   * Explicit override for the HEADED-session browser binary (see ADR-013,
   * ADR-016). When set — here or via AGENTBROWSER_CHROME_PATH — detection is
   * skipped entirely: an existing path launches that exact binary, a missing
   * path falls back to bundled (no guessing behind an explicit answer).
   * When unset, headed chromium launches prefer the first existing
   * well-known branded-Chrome path (ADR-016 detection). Headless sessions
   * never consult any of this.
   */
  chromeBinaryPath?: string;
  /**
   * Skip branded-Chrome detection for headed launches and use the bundled
   * Chromium (ADR-016 escape hatch for CI / determinism). Does not defeat an
   * explicit chromeBinaryPath. Environment fallback:
   * AGENTBROWSER_PREFER_BUNDLED=1|true.
   */
  preferBundled?: boolean;
  /**
   * Candidate paths probed in order for branded-Chrome detection when no
   * explicit chromeBinaryPath is set and preferBundled is false (ADR-016).
   * Injectable so tests can point the probe at files they control.
   */
  brandedChromeCandidates?: string[];
  /**
   * Shared snapshot-wait budget per observation and timeout per action-time
   * semantic check (1..30000 ms, default 1000; environment fallback via
   * AGENTBROWSER_SNAPSHOT_TIMEOUT_MS). Timed-out element captures use successful
   * whole-document evidence, never DOM identity alone. Other observation work
   * is not covered by this budget.
   */
  snapshotTimeoutMs?: number;
}

/** Validate and normalize the only endpoint class accepted by operator attachment. */
export function parseOperatorCdpEndpoint(value: string): string {
  if (value.length === 0 || value.length > 2048) throw new Error('Invalid operator CDP endpoint');
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/?$/.exec(value);
  if (match === null) {
    throw new Error('Invalid operator CDP endpoint');
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Invalid operator CDP endpoint');
  }
  return `http://${match[1]}:${port}`;
}

/**
 * ADR-016 context viewport policy: an explicit viewport always pins;
 * otherwise headless keeps the historical 1280x720 while headed renders
 * window-true (viewport null + --start-maximized) so the browser looks and
 * lays out like a real user's window — fingerprints care about both.
 */
export function resolveContextViewport(
  explicit: { width: number; height: number } | undefined,
  headless: boolean
): { width: number; height: number } | null {
  return explicit ?? (headless ? { width: 1280, height: 720 } : null);
}

// ADR-016 binary resolution now lives in ./chrome-binary.js so the operator
// login browser shares it (ADR-025 §1 requires that; it previously could not,
// because index.ts re-exports LoginBrowser and the import would cycle).
// extraChromiumArgs is re-exported to keep its existing public import path.
export { extraChromiumArgs } from './chrome-binary.js';
export { chromiumSandboxWarning } from './chromium-sandbox.js';

/** A session owns its context and, only for a local headed launch, its browser. */
async function closeSessionResources(
  context?: BrowserContext,
  ownedBrowser?: Browser
): Promise<void> {
  // T10 M2: chains whose end was never observed are recorded before the context goes.
  if (context !== undefined) redirectGuards.get(context)?.recordUnfinished();
  try {
    await context?.close();
  } finally {
    // Still attempt browser cleanup when context close fails. Preserve the
    // existing session-close contract for an already disconnected browser.
    await ownedBrowser?.close().catch(() => {});
  }
}

/** One bounded owner for browser/context loss and its exact listener cleanup. */
class SessionDisconnectObserver {
  private readonly controller = new AbortController();
  private armed = true;
  readonly signal = this.controller.signal;
  private readonly onUnexpectedLoss = () => {
    if (this.armed) this.controller.abort();
  };

  constructor(
    private readonly browser: Browser,
    private readonly context: BrowserContext
  ) {
    this.browser.on('disconnected', this.onUnexpectedLoss);
    this.context.on('close', this.onUnexpectedLoss);
    if (!this.browser.isConnected()) this.onUnexpectedLoss();
  }

  disarm(): void {
    if (!this.armed) return;
    this.armed = false;
    this.browser.off('disconnected', this.onUnexpectedLoss);
    this.context.off('close', this.onUnexpectedLoss);
  }
}

function assertSessionConnected(observer: SessionDisconnectObserver): void {
  if (observer.signal.aborted) {
    throw new EngineError('ENGINE_CRASHED', 'Browser session disconnected during creation.', false);
  }
}

type BrowserFacts = Omit<SessionDiagnostics, 'context'>;

interface BrowserAllocation {
  browser: Browser;
  facts: BrowserFacts;
}

function browserVersion(browser: Browser): string | undefined {
  try {
    const read = (browser as Browser & { version?: unknown }).version;
    if (typeof read !== 'function') return undefined;
    return captureBrowserVersion(read.call(browser));
  } catch {
    return undefined;
  }
}

export type { LoginBrowserOptions, LoginCookie, ReadLoginCookiesResult } from './login-browser.js';
export { LoginBrowser, LoginBrowserError } from './login-browser.js';

/** 'null' for pages and files that belong to no site. */
const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : 'null');
const PAGE_CLOSE_TIMEOUT_MS = 5_000;

export class PlaywrightChromiumEngine implements BrowserEngine {
  private _name = 'playwright-chromium';
  private _version = '1.0.0';
  private sharedBrowser: Promise<BrowserAllocation> | undefined;
  /** The resolved allocation of `sharedBrowser`, for liveness checks at acquire time. */
  private sharedAllocation: BrowserAllocation | undefined;
  private readonly pendingSessions = new Set<Promise<EngineSession>>();
  private closed = false;
  private closeTask: Promise<void> | undefined;
  readonly dialogGraceMs: number;
  private readonly rootEgress: RequestPolicy | undefined;
  private readonly webSocketPolicy: 'off' | 'deny-all' | undefined;
  private readonly browserFamily: 'chromium' | 'firefox' | 'webkit';
  readonly supportsCoordinateInput: boolean;
  /** ADR-030: isolated-world probes need CDP worlds + Fetch interception. */
  readonly supportsPageFetch: boolean;
  private readonly cdpEndpoint: string | undefined;
  private readonly operatorCdp: { endpoint: string; allowUnenforcedEgress: boolean } | undefined;
  private operatorAttachReserved = false;
  private readonly chromiumSandbox: boolean | undefined;
  private activeAttachedSession: PlaywrightSession | undefined;
  private readonly chromeBinaryPath: string | undefined;
  private readonly preferBundled: boolean;
  private readonly brandedChromeCandidates: string[];
  readonly snapshotTimeoutMs: number;
  private readonly forceWebrtcIpHandlingPolicy: boolean;
  private readonly proxyOnly: boolean;

  constructor(options: PlaywrightEngineOptions = {}) {
    this.dialogGraceMs = options.dialogGraceMs ?? 5000;
    this.rootEgress = options.egress;
    this.webSocketPolicy = options.webSocketPolicy;
    this.forceWebrtcIpHandlingPolicy = options.forceWebrtcIpHandlingPolicy === true;
    this.browserFamily = options.browser ?? 'chromium';
    this.proxyOnly =
      options.egressProxy === true &&
      this.browserFamily === 'chromium' &&
      options.cdpEndpoint === undefined;
    // Read once, here: a bad value fails at construction, not per session.
    this.chromiumSandbox = this.browserFamily === 'chromium' ? chromiumSandboxEnabled() : undefined;
    this.supportsCoordinateInput =
      this.browserFamily === 'chromium' && options.coordinateInput !== false;
    // CDP-compatible adapters (a foreign Chrome we do not launch) are not
    // qualified for probes: their interception state is not ours to guarantee.
    // An operator-attached session is refused on its own: it has no probe lane.
    this.supportsPageFetch = this.browserFamily === 'chromium' && options.cdpEndpoint === undefined;
    this.cdpEndpoint = options.cdpEndpoint;
    this.operatorCdp =
      options.operatorCdp === undefined
        ? undefined
        : {
            endpoint: parseOperatorCdpEndpoint(options.operatorCdp.endpoint),
            allowUnenforcedEgress: options.operatorCdp.allowUnenforcedEgress === true,
          };
    // A CDP-connected engine ATTACHES to a browser someone else started,
    // so no launch argument can apply — launch args are fixed at browser
    // start. AGENTBROWSER_CHROMIUM_ARGS is therefore silently inert here,
    // and the silence is the defect: an operator who sets the variable to
    // work around an engine-level Chromium policy has no way to learn it
    // did nothing. Say so once, at construction. Both attach paths
    // (cdpEndpoint and operatorCdp) have this property.
    const attachedEndpoint = this.cdpEndpoint ?? this.operatorCdp?.endpoint;
    if (attachedEndpoint !== undefined && process.env.AGENTBROWSER_CHROMIUM_ARGS?.trim()) {
      console.warn(
        '[agentbrowser] AGENTBROWSER_CHROMIUM_ARGS is set but this engine attaches over ' +
          'CDP to an already-running browser; launch flags cannot apply. Pass the flags to ' +
          'that browser when it starts, or drop the CDP endpoint to let agentbrowser launch it.'
      );
    }
    this.chromeBinaryPath = options.chromeBinaryPath ?? process.env.AGENTBROWSER_CHROME_PATH;
    this.preferBundled = options.preferBundled ?? preferBundledEnv();
    this.brandedChromeCandidates =
      options.brandedChromeCandidates ?? defaultBrandedChromeCandidates();
    this.snapshotTimeoutMs = snapshotTimeout(options.snapshotTimeoutMs);
  }

  get name(): string {
    if (this.cdpEndpoint !== undefined) {
      return 'playwright-chromium-remote';
    }
    return this._name === 'playwright-chromium' && this.browserFamily !== 'chromium'
      ? `playwright-${this.browserFamily}`
      : this._name;
  }

  get version(): string {
    return this._version;
  }

  async capabilities(): Promise<EngineCapabilities> {
    return {
      supportsScreenshots: true,
      supportsPdf: this.browserFamily === 'chromium',
      supportsDownloads: true,
      supportsUploads: true,
      supportsJavascript: true,
      supportsWebgl: true,
      supportsVideo: false,
      supportsPersistentStorage: true,
      supportsAccessibilityTree: true,
      supportsCdp: this.browserFamily === 'chromium',
      requestRecording: true,
      assetRequestClassification: true,
      requestHeaderInjection: true,
      userAgentOverride: true,
      ...(this.supportsCoordinateInput ? { coordinateInput: true } : {}),
      // Engine-family qualification (isolated worlds + dual interception);
      // per-session availability is decided at prepareFetch — a session with
      // no engagement scope refuses the probe before input.
      ...(this.supportsPageFetch ? { pageFetch: true } : {}),
      exactTarget: true,
      ...(this.proxyOnly ? { egressProxy: true } : {}),
      ...(this.operatorCdp?.allowUnenforcedEgress &&
      this.browserFamily === 'chromium' &&
      this.cdpEndpoint === undefined
        ? { supportsCdpAttach: true }
        : {}),
      supportedObservationModes: [...DELIVERED_OBSERVATION_MODES],
      // Derived from the protocol single source of truth: drift is
      // impossible by construction.
      supportedActionTypes: DELIVERED_ACTION_TYPES.filter(
        (type) => this.supportsCoordinateInput || (type !== 'clickAt' && type !== 'uploadAt')
      ).filter((type) => this.supportsPageFetch || type !== 'fetch'),
    };
  }

  createSession(options: EngineSessionOptions = {}): Promise<EngineSession> {
    if (this.closed)
      return Promise.reject(new EngineError('INTERNAL', 'Browser engine is closed', false));
    const pending = this.initializeSession(options);
    this.pendingSessions.add(pending);
    void pending.then(
      () => this.pendingSessions.delete(pending),
      () => this.pendingSessions.delete(pending)
    );
    return pending;
  }

  private requireOpen(): void {
    if (this.closed) throw new EngineError('INTERNAL', 'Browser engine is closed', false);
  }

  /** One engine-owned launch/connection, including while initialization is pending.
   * A crash of the shared browser must fail only in-flight sessions: the liveness
   * check below makes the NEXT acquire relaunch instead of handing out the dead
   * Browser forever (launch failures already clear the slot via the catch). */
  private acquireSharedBrowser(): Promise<BrowserAllocation> {
    if (this.sharedBrowser) {
      // In-flight (no allocation yet) or resolved-and-alive: one launch, shared.
      // A resolved allocation whose browser has died falls through to a relaunch.
      if (this.sharedAllocation === undefined || this.sharedAllocation.browser.isConnected())
        return this.sharedBrowser;
      this.sharedAllocation = undefined;
      this.sharedBrowser = undefined;
    }
    const pending =
      this.cdpEndpoint !== undefined
        ? chromium.connectOverCDP(this.cdpEndpoint).then((browser) => {
            const version = browserVersion(browser);
            return {
              browser,
              facts: {
                attachment: 'remote_cdp' as const,
                browserFamily: 'chromium' as const,
                ...(version !== undefined ? { browserVersion: version } : {}),
                executableSelection: 'not_applicable' as const,
                launchMode: 'unknown' as const,
                resourceModel: 'shared_remote_connection' as const,
              },
            };
          })
        : this.launchBrowser(true, false);
    this.sharedBrowser = pending;
    void pending.catch(() => {
      if (this.sharedBrowser === pending) {
        this.sharedBrowser = undefined;
        this.sharedAllocation = undefined;
      }
    });
    void pending.then(
      (allocation) => {
        // Only while current: a relaunch after a crash supersedes the dead allocation.
        if (this.sharedBrowser === pending) this.sharedAllocation = allocation;
      },
      // Rejection is handled by the catch above; this two-arg form leaves no
      // unhandled derived promise.
      () => {}
    );
    return pending;
  }

  private async initializeSession(options: EngineSessionOptions): Promise<EngineSession> {
    // Reject bad input before allocating a browser or context.
    const sessionSnapshotTimeout =
      options.snapshotTimeoutMs !== undefined
        ? snapshotTimeout(options.snapshotTimeoutMs)
        : undefined;
    if (options.cdpAttach === true) {
      return this.initializeOperatorCdpSession(options, sessionSnapshotTimeout);
    }
    // Launch (or connect) the browser family if not already active.
    // TD-BROWSER-6: an explicitly headed session gets a DEDICATED browser.
    // The shared browser is the throughput story for the (default) headless
    // pool; a headed session is an interactive, user-visible artifact whose
    // mode must never be silently overridden by — or override — the shared
    // instance (the old singleton silently launched every later session
    // headless). The dedicated browser is owned by the session and closed
    // with it, so an interactive crash cannot take the pool down.
    const headless = options.headless !== false;
    // Remote CDP browsers have their own host; local environment says nothing about them.
    const warnings = !headless && this.cdpEndpoint === undefined ? headedDisplayWarnings() : [];
    for (const warning of warnings) console.warn(`[agentbrowser] ${warning}`);
    const ownsBrowser = !headless && this.cdpEndpoint === undefined;
    let allocation: BrowserAllocation | undefined;
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    let disconnectObserver: SessionDisconnectObserver | undefined;
    let session: PlaywrightSession | undefined;
    try {
      if (this.cdpEndpoint !== undefined) {
        if (this.browserFamily !== 'chromium') {
          throw new Error('cdpEndpoint requires the chromium family');
        }
        allocation = await this.acquireSharedBrowser();
      } else if (!headless) {
        allocation = await this.launchBrowser(false, options.viewport === undefined);
      } else {
        allocation = await this.acquireSharedBrowser();
      }
      browser = allocation.browser;
      this.requireOpen();

      const proxy = options.egressProxy;
      // Names resolve only at the proxy in such a browser, so without one nothing would load.
      if ((proxy !== undefined) !== this.proxyOnly)
        throw new EngineError(
          'ENGINE_UNSUPPORTED',
          proxy
            ? 'This browser cannot be limited to a proxy.'
            : 'This browser was started for sessions with a proxy.',
          false,
          { reason: 'EGRESS_PROXY_UNSUPPORTED' }
        );
      const egress = options.requestPolicy ?? (proxy ? undefined : this.rootEgress);

      // Create browser context (incognito isolation)
      const locale = options.locale || 'en-US';
      const contextViewport = resolveContextViewport(options.viewport, headless);
      context = await browser.newContext({
        viewport: contextViewport,
        ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
        locale,
        timezoneId: options.timezoneId || 'America/New_York',
        // Service-worker fetches bypass context.route; a choke point with a
        // bypass hole is not a choke point. ADR-019: a caller may explicitly
        // accept that hole for one session via allowServiceWorkers - e.g. a
        // destination whose anti-fraud tooling keys off service-worker
        // presence and rejects sessions that block it. Off by default.
        ...(proxy ? { proxy: proxyOptions(proxy) } : {}),
        ...((proxy ?? egress) !== undefined && options.allowServiceWorkers !== true
          ? { serviceWorkers: 'block' as const }
          : {}),
      });
      if (options.allowServiceWorkers === true && browser.browserType().name() !== 'chromium')
        hiddenWorkerRequests.add(context);
      disconnectObserver = new SessionDisconnectObserver(browser, context);
      assertSessionConnected(disconnectObserver);
      this.requireOpen();
      if (proxy) await logIn(context, proxy);
      // Sensitivity classification policy for every document in this context
      // (all frames, all navigations). Installed unconditionally, headed or
      // headless: observed-value redaction must not depend on session flavor.
      await context.addInitScript(sensitivityPolicyInit);
      let initScript: SessionDiagnostics['context']['initScript'] = 'not_registered';
      if (options.headless === false) {
        // Keep the headed overrides aligned with the context locale. Playwright
        // exposes only that locale in navigator.languages; include its base
        // language as a fallback, without duplicating a language-only locale.
        await context.addInitScript((locale: string) => {
          Object.defineProperty(navigator, 'webdriver', { get: () => false });
          const languages = Object.freeze([...new Set([locale, locale.split('-')[0]])]);
          Object.defineProperty(navigator, 'languages', { get: () => languages });
        }, locale);
        initScript = 'registered';
      }

      // Request-event sink (spec 5.1 network summary, Phase 3): the route
      // handler below emits request.started/finished/failed through this
      // holder; the session routes each event to its originating page so the
      // existing event pipeline (page queue -> service pump -> replay/WS)
      // carries it with no new transport. installEgress runs before any page
      // exists, hence the mutable holder.
      const requestSink: RequestEventSink = {
        emit: undefined,
        navigationFailures: new WeakMap(),
        ...(options.requestRecorder !== undefined ? { record: options.requestRecorder } : {}),
      };
      if (egress !== undefined) {
        await this.installEgress(context, egress, requestSink, proxy);
      } else if (proxy) watchRequests(context, proxy, requestSink);

      // Seed cookies so a caller can reuse an already-authenticated session
      // (e.g. to skip an SSO / device-trust login the headless browser cannot
      // satisfy). `__Host-`/`__Secure-`-prefixed cookies MUST be host-only and
      // Secure or Chromium silently rejects them; Playwright expresses host-only
      // cookies via `url` (not `domain`/`path`), so convert those here.
      if (options.cookies !== undefined && options.cookies.length > 0) {
        await context.addCookies(playwrightCookieWrite(options.cookies));
      }

      this.requireOpen();
      const diagnostics = captureSessionDiagnostics({
        ...allocation.facts,
        context: {
          isolation: 'new_context',
          viewport:
            contextViewport === null
              ? { mode: 'no_viewport' }
              : {
                  mode: 'fixed',
                  width: contextViewport.width,
                  height: contextViewport.height,
                },
          initScript,
        },
      });
      assertSessionConnected(disconnectObserver);
      session = new PlaywrightSession(
        context,
        this,
        disconnectObserver,
        ownsBrowser ? browser : undefined,
        requestSink,
        options.downloadPolicy,
        sessionSnapshotTimeout,
        warnings,
        diagnostics,
        undefined
      );
      if (proxy) session.egressProxied = true;
      assertSessionConnected(disconnectObserver);
      return session;
    } catch (error) {
      // Preserve the setup failure, even if cleanup itself fails. Shared browser
      // ownership remains with the engine; never disconnect sibling sessions.
      if (session !== undefined) await session.close().catch(() => {});
      else {
        disconnectObserver?.disarm();
        await closeSessionResources(context, ownsBrowser ? browser : undefined).catch(() => {});
      }
      throw error;
    }
  }

  private async initializeOperatorCdpSession(
    options: EngineSessionOptions,
    sessionSnapshotTimeout: number | undefined
  ): Promise<EngineSession> {
    const configured = this.operatorCdp;
    if (configured === undefined || this.browserFamily !== 'chromium' || this.cdpEndpoint) {
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'Operator CDP attachment is disabled; configure AGENTBROWSER_CDP_ENDPOINT and AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS=true.',
        false,
        { reason: 'CDP_ATTACH_DISABLED', rule: 'floor.cdp.disabled' }
      );
    }
    if (
      options.headless !== undefined ||
      options.userAgent !== undefined ||
      options.viewport !== undefined ||
      options.locale !== undefined ||
      options.timezoneId !== undefined ||
      options.cookies !== undefined ||
      options.allowServiceWorkers !== undefined ||
      options.downloadPolicy?.allow === true
    ) {
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'Operator CDP attachment cannot apply isolated-context options.',
        false,
        { reason: 'PROFILE_OPTIONS_UNSUPPORTED', rule: 'floor.cdp.profile_options' }
      );
    }
    const navigationPreflight = options.requestPolicy ?? this.rootEgress;
    if (navigationPreflight === undefined || !configured.allowUnenforcedEgress) {
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'Operator CDP attachment requires explicit acceptance of navigation-only egress checks.',
        false,
        { reason: 'EGRESS_UNSUPPORTED', rule: 'floor.cdp.egress' }
      );
    }
    if (this.operatorAttachReserved) {
      throw new EngineError('SESSION_BUSY', 'An operator CDP attachment is already active.', true, {
        reason: 'CDP_ATTACH_BUSY',
      });
    }
    this.operatorAttachReserved = true;
    let browser: Browser | undefined;
    let session: PlaywrightSession | undefined;
    let disconnectObserver: SessionDisconnectObserver | undefined;
    try {
      // Preserve the operator context's download, focus and media settings.
      browser = await chromium.connectOverCDP(configured.endpoint, { noDefaults: true });
      this.requireOpen();
      const contexts = browser.contexts();
      const context = contexts[0];
      if (contexts.length !== 1 || context === undefined) {
        throw new EngineError(
          'ENGINE_UNSUPPORTED',
          'Operator browser must expose exactly one existing context.',
          false,
          {
            reason:
              contexts.length === 0 ? 'PROFILE_CONTEXT_UNAVAILABLE' : 'PROFILE_CONTEXT_AMBIGUOUS',
          }
        );
      }
      disconnectObserver = new SessionDisconnectObserver(browser, context);
      assertSessionConnected(disconnectObserver);
      // Sensitivity policy on the adopted operator context: best-effort for
      // future navigations. Documents that predate the attach carry no policy,
      // so classification there fails closed (values withheld, not exposed).
      // An install failure is never silent: the session carries a warning so
      // an operator sees why observations degrade to withheld values.
      const policyInstalled = await context
        .addInitScript(sensitivityPolicyInit)
        .then(() => true)
        .catch(() => false);
      const version = browserVersion(browser);
      const diagnostics = captureSessionDiagnostics({
        attachment: 'cdp_attach',
        browserFamily: 'chromium',
        ...(version !== undefined ? { browserVersion: version } : {}),
        executableSelection: 'not_applicable',
        launchMode: 'unknown',
        resourceModel: 'operator_owned_browser',
        endpointClass: 'loopback_http',
        egress: 'navigation_preflight_only',
        context: {
          isolation: 'existing_default_context',
          viewport: { mode: 'unknown' },
          initScript: 'not_registered',
        },
      });
      const warnings = Object.freeze([
        'Operator CDP attachment shares the existing browser profile and storage; only fresh pages opened by this session and their popups are owned.',
        'Use a dedicated profile. Egress preflight covers only explicit HTTP(S) navigation targets and the addresses they resolve to, not redirects, DNS pinning, subresources, clicks, forms, popups, workers, or downloads.',
        ...(policyInstalled
          ? []
          : [
              'The observation sensitivity policy could not be installed on the adopted context: value redaction fails closed (observed values withheld) on documents without the policy.',
            ]),
      ]);
      const release = () => {
        if (this.activeAttachedSession === session) this.activeAttachedSession = undefined;
        this.operatorAttachReserved = false;
      };
      session = new PlaywrightSession(
        context,
        this,
        disconnectObserver,
        undefined,
        undefined,
        options.downloadPolicy ?? { allow: false, maxBytes: 10 * 1024 * 1024 },
        sessionSnapshotTimeout,
        warnings,
        diagnostics,
        {
          browser,
          release,
          ...(navigationPreflight !== undefined ? { navigationPreflight } : {}),
        }
      );
      assertSessionConnected(disconnectObserver);
      this.requireOpen();
      this.activeAttachedSession = session;
      return session;
    } catch (error) {
      if (session !== undefined) await session.close().catch(() => {});
      else {
        disconnectObserver?.disarm();
        await browser?.close().catch(() => {});
      }
      this.operatorAttachReserved = false;
      if (error instanceof EngineError) throw error;
      throw new EngineError('ENGINE_UNSUPPORTED', 'Operator CDP attachment failed.', false, {
        reason: 'CDP_ATTACH_FAILED',
      });
    }
  }

  /**
   * Launch a browser of the configured family. TD-BROWSER-6: factored out of
   * createSession so headed (dedicated) and headless (shared) launches share
   * one code path.
   */
  private async launchBrowser(
    headless: boolean,
    startMaximized: boolean
  ): Promise<BrowserAllocation> {
    const launcher =
      this.browserFamily === 'firefox'
        ? (await import('playwright')).firefox
        : this.browserFamily === 'webkit'
          ? (await import('playwright')).webkit
          : chromium;
    let options: { args?: string[]; executablePath?: string } = {};
    let executableSelection: SessionDiagnostics['executableSelection'] = 'playwright_default';
    if (!headless) {
      const headed = await this.headedChromiumOptions(startMaximized);
      options = {
        args: headed.args,
        ...(headed.executablePath !== undefined ? { executablePath: headed.executablePath } : {}),
      };
      executableSelection = headed.executableSelection;
    } else if (this.forceWebrtcIpHandlingPolicy && this.browserFamily === 'chromium') {
      // The headless pool passes no args by default (detection there is
      // honest); the login-browser flag is the one exception (ADR-025 §3).
      options = { args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] };
    }
    if (this.proxyOnly) options.args = [...(options.args ?? []), ...PROXY_ONLY_ARGS];
    const sandbox = this.chromiumSandbox;
    const launching = launcher.launch({
      headless,
      env: childEnvironment(),
      ...(sandbox !== undefined ? { chromiumSandbox: sandbox } : {}),
      // Headed sessions exist for human-in-the-loop flows (logins, SSO, Cloudflare
      // turnstiles). Playwright's bundled build + navigator.webdriver=true make
      // those challenges loop even with a real display and real clicks — observed
      // live against npmjs.com's turnstile. De-fingerprint headed only (ADR-013):
      // the headless pool keeps its defaults (detection there is honest).
      ...options,
    });
    const browser = await launching.catch((error) => {
      throw explainSandboxFailure(error, sandbox === true);
    });
    const version = browserVersion(browser);
    return {
      browser,
      facts: {
        attachment: 'local_launch',
        browserFamily: this.browserFamily,
        ...(version !== undefined ? { browserVersion: version } : {}),
        executableSelection,
        ...(sandbox !== undefined ? { chromiumSandbox: sandbox ? 'on' : 'off' } : {}),
        launchMode: headless ? 'headless' : 'headed',
        resourceModel: headless ? 'shared_local_browser' : 'dedicated_local_browser',
      },
    };
  }

  /**
   * Headed-chromium launch options (ADR-016). Binary precedence: explicit
   * chromeBinaryPath / AGENTBROWSER_CHROME_PATH (probed; missing → bundled,
   * no detection behind an explicit answer) > first existing well-known
   * branded-Chrome path > bundled Chromium, with preferBundled skipping
   * detection. The winner is logged so a mis-detected install is debuggable
   * from the service log alone. An existing explicit path launches THAT
   * exact binary via `executablePath` (the API for "use this file" —
   * `channel` resolves through Playwright's own registry and would ignore
   * the path, adversarial-review finding). Anti-bot walls flag Playwright's
   * bundled build even headful with real clicks — the branded binary plus
   * the AutomationControlled-disabled flag below is the strongest pass we
   * field. NOT a guarantee: walls that fingerprint the CDP connection
   * itself (Cloudflare turnstile, observed live 2026-09-03: even real
   * Chrome failed) are handled by cookie-seeding instead — see ADR-013.
   */
  private async headedChromiumOptions(startMaximized = false): Promise<{
    args: string[];
    executablePath?: string;
    executableSelection: SessionDiagnostics['executableSelection'];
  }> {
    // Playwright 1.62 does NOT pass --enable-automation (verified against
    // its default switch list), so there is nothing to ignoreDefaultArgs —
    // the live detectable signal was navigator.webdriver, which the init
    // script rewrites to a real browser's `false`.
    const args = ['--disable-blink-features=AutomationControlled'];
    if (this.browserFamily !== 'chromium') {
      return { args, executableSelection: 'playwright_default' };
    }
    // Operator escape hatch for engine-level Chromium policies the page
    // stack cannot override. Live case (2026-09-25): Chrome's Local
    // Network Access enforcement kills same-origin XHR from pages ON a
    // private IP (a LAN-hosted console's fetch to its own origin throws
    // without reaching the server), defeating the CIDR allowlist for
    // exactly the flows the operator opted into. Space-separated; unset
    // or blank means no extra flags. Chromium-family launches only: the
    // variable names Chromium, so firefox/webkit headed launches never
    // receive these flags.
    args.push(...extraChromiumArgs(process.env.AGENTBROWSER_CHROMIUM_ARGS));
    const resolved = await this.resolveHeadedExecutable();
    console.info(`[agentbrowser] headed chromium binary: ${resolved.path ?? 'bundled Chromium'}`);
    return {
      args: startMaximized ? [...args, '--start-maximized'] : args,
      ...(resolved.path !== undefined ? { executablePath: resolved.path } : {}),
      executableSelection: resolved.selection,
    };
  }

  /**
   * ADR-016 headed-binary precedence. Detection (branded candidates) runs
   * only when no explicit path is set and preferBundled is false.
   *
   * The precedence itself lives in ./chrome-binary.js, shared with the
   * operator login browser (ADR-025 §1). This stays a method with the same
   * name and signature so the suites that cast to reach it keep working, and
   * so `executableSelection` in SessionDiagnostics keeps its exact meaning.
   */
  private async resolveHeadedExecutable(): Promise<{
    path?: string;
    selection: 'explicit' | 'detected' | 'playwright_default';
  }> {
    return resolveBrandedChrome({
      ...(this.chromeBinaryPath !== undefined ? { chromeBinaryPath: this.chromeBinaryPath } : {}),
      preferBundled: this.preferBundled,
      brandedChromeCandidates: this.brandedChromeCandidates,
    });
  }

  /**
   * Browser egress gate. For each routed request, fetch without following
   * redirects, then walk any redirect chain Node-side: every hop gets a
   * fresh policy verdict, a hop cap, and loop detection, and only the
   * terminal response is fulfilled — the browser never follows an
   * unchecked hop. Denied routed requests receive a synthetic 403 marked
   * with x-agentbrowser-blocked, which navigate() maps to `blocked`.
   *
   * Verdicts and addresses are rechecked per hop, but the browser
   * connection is not DNS-pinned, body-bearing requests (POST/PUT/PATCH)
   * bypass response inspection natively (a scope checks their redirect
   * hops through BodyRedirectGuard), and body checks occur after buffering. Routing disables Chromium's HTTP cache and adds an
   * in-process hop.
   */
  private async installEgress(
    context: BrowserContext,
    egress: RequestPolicy,
    sink: RequestEventSink,
    proxy?: EgressProxy
  ): Promise<void> {
    const headersFor = (
      hostname: string,
      headers: Record<string, string>
    ): Record<string, string> | undefined => egress.headersForRequest?.(hostname, headers);
    const recordInjection = (url: string) => {
      const at = new URL(url);
      const headers = egress.injectedHeaderNames?.(at.hostname) ?? [];
      if (headers.length)
        sink.record?.({
          type: 'request.headersInjected',
          timestamp: new Date().toISOString(),
          data: {
            url: at.origin + at.pathname,
            hostname: at.hostname,
            headers,
          },
        });
    };

    const verdictOf = async (
      hostname: string,
      url: string,
      context?: {
        method?: string;
        headers?: Record<string, string>;
        resourceType?: string;
        initiatorHost?: string;
      }
    ): Promise<{
      verdict: 'allow' | 'deny';
      reason?: NavigationFailureReason;
      scope?: ScopeDenialCode;
      rule?: string;
    }> => {
      let verdict: 'allow' | 'deny';
      let reason: NavigationFailureReason | undefined;
      // T10 M2: an engagement-scope denial says which rule fired.
      let scope: ScopeDenialCode | undefined;
      let refusal: { rule?: string } = {};
      try {
        await checkDestination(egress, {
          hostname,
          url,
          ...(context?.method !== undefined ? { method: context.method } : {}),
          ...(context?.headers !== undefined ? { headers: context.headers } : {}),
          ...(context?.resourceType !== undefined ? { resourceType: context.resourceType } : {}),
          ...(context?.initiatorHost !== undefined ? { initiatorHost: context.initiatorHost } : {}),
        });
        verdict = 'allow';
      } catch (error) {
        verdict = 'deny';
        const err = error as { code?: string; details?: { reason?: unknown; scope?: unknown } };
        const code = err.details?.scope;
        if (isScopeDenialCode(code)) scope = code;
        refusal = refusalRule(err.details);
        reason = isNavigationFailureReason(err.details?.reason)
          ? err.details.reason
          : ['POLICY_DENIED', 'RESPONSE_TOO_LARGE', 'MAX_REDIRECTS', 'REDIRECT_LOOP'].includes(
                err.code ?? ''
              )
            ? 'egress_policy'
            : 'engine_error';
      }
      return {
        verdict,
        ...(reason !== undefined ? { reason } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...refusal,
      };
    };

    /** Emit a request lifecycle event through the sink (spec 5.1 evidence). */
    const emitRequest = (
      type: 'request.started' | 'request.finished' | 'request.failed',
      request: import('playwright').Request,
      extra: Record<string, unknown>,
      // False where another source records the real outcome (the redirect guard).
      record = true
    ): void => {
      if (
        sink.emit === undefined &&
        (sink.record === undefined || !record || type === 'request.started')
      )
        return;
      // URLs carry query-string tokens (spec 14.2): record origin + path,
      // never the query. Deterministic engine-side, no secret registry needed.
      const parsed = new URL(request.url());
      // Same-page attribution for rotation detection (P1-6a); omitted when the
      // frame is gone mid-flight (worker, detached) — those records stay
      // unattributed and detection ignores them.
      let pageKey: number | undefined;
      try {
        const page = request.frame().page();
        pageKey = pageKeys.get(page);
        if (pageKey === undefined) {
          pageKey = nextPageKey += 1;
          pageKeys.set(page, pageKey);
        }
      } catch {
        pageKey = undefined;
      }
      const data = {
        url: `${parsed.origin}${parsed.pathname}`,
        hostname: parsed.hostname,
        method: request.method(),
        resourceType: request.resourceType(),
        ...(pageKey !== undefined ? { pageKey } : {}),
        ...extra,
      };
      const timestamp = new Date().toISOString();
      // The ledger hook sees every outcome, attributed to a page or not
      // (a popup not yet adopted, a worker, a detached frame).
      if (record && type !== 'request.started') sink.record?.({ type, timestamp, data });
      const emit = sink.emit;
      if (emit === undefined) {
        return;
      }
      let playwrightPage: unknown;
      try {
        playwrightPage = request.frame().page();
      } catch {
        return; // frame detached mid-flight; nothing to attribute to
      }
      emit({ type, timestamp, playwrightPage, data });
    };

    // WebSocket upgrades bypass context.route entirely. Selective
    // routeWebSocket forwarding (connectToServer) is broken when the http
    // choke point uses route.fetch - verified empirically: ANY fetch/fulfill
    // in context.route makes allowed-WS forwarding fail (upstream Playwright
    // coexistence bug, 1.62.1). Close upgrades intercepted by Playwright's
    // page routing. Do not infer worker coverage or network containment
    // from a page-level deny fixture; those need independent verification.
    if (this.webSocketPolicy !== 'off') {
      const routeWebSocket = (
        context as unknown as {
          routeWebSocket?: (
            pattern: string,
            handler: (ws: {
              close(options?: { code?: number; reason?: string }): Promise<void>;
            }) => void
          ) => Promise<void>;
        }
      ).routeWebSocket;
      if (routeWebSocket !== undefined) {
        await routeWebSocket.call(context, '**', (ws) => {
          void ws.close({ code: 1014, reason: 'blocked by egress policy' });
        });
      }
    }

    // Redirect chains are walked Node-side (all-hop enforcement); Chromium's
    // own limit is ~20. Ten keeps hostile chains bounded without breaking
    // ordinary login/logo chains.
    const MAX_REDIRECT_HOPS = 10;

    // ADR-030 P0-2: the probe claim registry for this context, and the guard
    // seam that admits native-lane (body-bearing) probe responses. Attribution
    // is the secret nonce header; the nonce never reaches the wire.
    // Scoped sessions only: the lane is registered when the egress installs
    // the redirect guard (an engagement scope). Any other egress shape leaves
    // no lane, so `assertPageFetch` refuses and an unscoped session can never
    // prepare a probe — a PUT there would execute at the receiver with no
    // scope verdict and no settlement path (review finding).
    const fetchLane = new PageFetchLane();
    if (egress.requireRedirectGuard === true) pageFetchLanes.set(context, fetchLane);
    const stripNonce = (headers: Record<string, string>): Record<string, string> => {
      const stripped = { ...headers };
      delete stripped[PROBE_NONCE_HEADER];
      return stripped;
    };
    const probeOutcome = (
      type: 'request.finished' | 'request.failed',
      data: Record<string, unknown>
    ) =>
      sink.record?.({ type, timestamp: new Date().toISOString(), data: { ...data, probe: true } });
    const probeLane: GuardProbeLane = {
      claimRequest: (networkId, _url, _method, headers) => {
        const claim = fetchLane.claimForHeaders(headers) ?? fetchLane.claimForNetworkId(networkId);
        if (claim === undefined) return undefined;
        fetchLane.bindNetworkId(claim, networkId);
        return stripNonce(headers);
      },
      requestEnded: (networkId, failure) => {
        const claim = fetchLane.claimForNetworkId(networkId);
        if (claim === undefined || claim.settled) return;
        fetchLane.settle(claim, {
          kind: 'failed',
          detail: failure?.errorText ?? 'ended without an admitted response',
        });
      },
      handleResponse: async (cdp, event) => {
        const networkId = event.networkId;
        if (networkId === undefined) return false;
        const claim = fetchLane.claimForNetworkId(networkId);
        if (claim === undefined) return false;
        const method = event.request.method;
        const at = new URL(event.request.url);
        const base = { url: at.origin + at.pathname, hostname: at.hostname, method, probe: true };
        const failClaim = async (detail: string, scope?: string) => {
          probeOutcome('request.failed', {
            ...base,
            blocked: true,
            reason: 'egress_policy',
            detail,
            ...(scope !== undefined ? { scope } : {}),
          });
          fetchLane.settle(
            claim,
            scope !== undefined
              ? { kind: 'denied', reason: detail, scope }
              : { kind: 'failed', detail }
          );
          await cdp
            .send('Fetch.failRequest', {
              requestId: event.requestId,
              errorReason: 'BlockedByClient',
            })
            .catch(() => {});
        };
        if (event.responseErrorReason !== undefined) {
          probeOutcome('request.failed', {
            ...base,
            reason: 'engine_error',
            detail: event.responseErrorReason,
          });
          fetchLane.settle(claim, { kind: 'failed', detail: event.responseErrorReason });
          await cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
          return true;
        }
        // The choke point's own synthetic denial is recognizable by its
        // marker header: nothing from it is admitted, and the claim settles
        // denied with the denial note the route handler recorded. (A server
        // mimicking the marker can only turn its own response into a
        // disclosed denial — fail-closed.)
        if (
          (event.responseHeaders ?? []).some(
            (header) => header.name.toLowerCase() === 'x-agentbrowser-blocked'
          )
        ) {
          const note = fetchLane.takeDenial(method, event.request.url) ?? {
            reason: 'egress_policy',
          };
          // The route handler already recorded the denial itself; this row is
          // the probe-attributed copy (the flag is what makes a denied probe
          // greppable in the engagement ledger).
          probeOutcome('request.failed', {
            ...base,
            blocked: true,
            reason: 'egress_policy',
            detail: note.reason,
            ...(note.scope !== undefined ? { scope: note.scope } : {}),
          });
          fetchLane.settle(claim, {
            kind: 'denied',
            reason: note.reason,
            ...(note.scope !== undefined ? { scope: note.scope } : {}),
          });
          await cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
          return true;
        }
        const status = event.responseStatusCode ?? 0;
        const location = event.responseHeaders?.find(
          (header) => header.name.toLowerCase() === 'location'
        )?.value;
        if ([301, 302, 303, 307, 308].includes(status) && location !== undefined) {
          // Redirect hop: full scope verdict on the destination plus the
          // probe's own same-origin rule (a CSRF header never leaks to a
          // second origin through a 307/308). The claim rides the network id.
          claim.hops += 1;
          let next: URL;
          try {
            next = new URL(location, event.request.url);
          } catch {
            await failClaim('PROBE_REDIRECT_LOCATION_INVALID');
            return true;
          }
          const hopKey = next.origin + next.pathname + next.search;
          if (claim.hops > MAX_REDIRECT_HOPS) {
            await failClaim(`MAX_REDIRECTS (${claim.hops - 1} hops)`);
            return true;
          }
          if (claim.seen.has(hopKey)) {
            await failClaim('REDIRECT_LOOP');
            return true;
          }
          claim.seen.add(hopKey);
          if (!fetchLane.allowsRedirect(claim, next.href)) {
            await failClaim('PROBE_CROSS_ORIGIN_REDIRECT', 'SCOPE_HOST_DENIED');
            return true;
          }
          const verdict = await verdictOf(next.hostname, next.href, {
            method: followMethod(status, method),
            headers: stripNonce(event.request.headers ?? {}),
          });
          if (verdict.verdict === 'deny') {
            await failClaim(verdict.reason ?? 'egress_policy', verdict.scope);
            return true;
          }
          try {
            await cdp.send('Fetch.continueResponse', { requestId: event.requestId });
          } catch {
            try {
              await cdp.send('Fetch.continueRequest', { requestId: event.requestId });
            } catch {
              await failClaim('REDIRECT_UNCHECKABLE');
              return true;
            }
          }
          probeOutcome('request.finished', {
            ...base,
            status,
            redirect: next.origin + next.pathname,
          });
          return true;
        }
        // Terminal or bodyless: authoritative admission (response policy,
        // decoded bytes), then the exact admitted bytes fulfill the request —
        // taking the stream irrevocably selects fulfillment over continuation.
        try {
          const admitted = await admitPageFetchResponse(
            cdp,
            {
              requestId: event.requestId,
              method,
              status,
              headers: event.responseHeaders ?? [],
            },
            egress,
            { signal: new AbortController().signal, assertCurrent: () => {} }
          );
          await cdp.send('Fetch.fulfillRequest', {
            requestId: event.requestId,
            responseCode: status,
            ...(event.responseStatusText !== undefined
              ? { responsePhrase: event.responseStatusText }
              : {}),
            responseHeaders: admitted.headers,
            ...(admitted.body !== undefined ? { body: admitted.body.toString('base64') } : {}),
          });
          probeOutcome('request.finished', { ...base, status, bytes: admitted.body?.length ?? 0 });
          fetchLane.settle(claim, {
            kind: 'admitted',
            status,
            headers: admitted.headers,
            body: admitted.body,
            outcome: admitted.kind === 'terminal' ? 'terminal' : 'bodyless',
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          probeOutcome('request.failed', {
            ...base,
            blocked: true,
            reason: 'egress_policy',
            detail: `PROBE_RESPONSE_UNADMITTABLE (${message})`,
          });
          fetchLane.settle(claim, {
            kind: 'failed',
            detail: `response could not be admitted: ${message}`,
          });
          await cdp
            .send('Fetch.failRequest', {
              requestId: event.requestId,
              errorReason: 'BlockedByClient',
            })
            .catch(() => {});
        }
        return true;
      },
    };
    // Redirects after body-bearing requests (T10 M1): see body-redirect-guard.ts.
    // Only a policy that requires every hop checked (an engagement scope) gets
    // the guard, and it refuses a body-bearing request the guard did not see;
    // other sessions keep the native passthrough (ADR-006 residual).
    const redirectGuard =
      egress.requireRedirectGuard === true
        ? new BodyRedirectGuard(context, {
            probes: probeLane,
            verdictOf: (hostname, url, hop) =>
              verdictOf(hostname, url, {
                ...hop,
                headers: headersFor(hostname, hop.headers) ?? hop.headers,
              }),
            ...(egress.headersForRequest
              ? {
                  headersForRequest: (url: string, headers: Record<string, string>) =>
                    headersFor(new URL(url).hostname, headers),
                  onInjection: recordInjection,
                }
              : {}),
            blockDocumentWorkers: true,
            maxHops: MAX_REDIRECT_HOPS,
            // The guard sees every response of a body-bearing chain: its outcomes
            // are the ledger's record (the passthrough emit is intent only).
            onOutcome: (outcome) =>
              sink.record?.({ ...outcome, timestamp: new Date().toISOString() }),
            onBlocked: (root, detail) => {
              // The hop is failed either way; an unclaimed chain has no routed
              // request to attribute the event to.
              if (root === undefined) return;
              const reason = isNavigationFailureReason(detail.reason)
                ? detail.reason
                : 'egress_policy';
              const scope = isScopeDenialCode(detail.scope) ? detail.scope : undefined;
              sink.navigationFailures.set(root, {
                kind: 'blocked',
                reason,
                ...(scope !== undefined ? { scope } : {}),
              });
              emitRequest(
                'request.failed',
                root,
                {
                  blocked: true,
                  reason,
                  ...(scope !== undefined ? { scope } : {}),
                  ...(detail.redirect !== undefined ? { redirect: detail.redirect } : {}),
                  ...(detail.detail !== undefined ? { detail: detail.detail } : {}),
                },
                false
              );
            },
          })
        : undefined;
    if (redirectGuard !== undefined) redirectGuards.set(context, redirectGuard);
    const inFlight = new InFlightRequests(context);
    inFlightByContext.set(context, inFlight);
    // ADR-033 review F1: the admission gate. While a cookie replacement
    // holds the freeze, NEW requests park before any dispatch — they can
    // neither carry old credentials nor deliver a Set-Cookie onto the jar
    // being written. Parked requests are excluded from the drain criterion:
    // undispatched means unable to race the write.
    const admission = {
      frozen: null as Promise<void> | null,
      release: null as (() => void) | null,
      parked: new Set<import('playwright').Request>(),
    };
    admissionByContext.set(context, admission);
    const handle = async (route: import('playwright').Route): Promise<void> => {
      const request = route.request();
      const url = request.url();
      const hostname = new URL(url).hostname;
      const method = request.method();

      // Already counted (see the route registration below), so whichever way the
      // interleaving goes, it is visible to the drain or parked behind the gate.
      const wasParked = admission.frozen !== null;
      if (wasParked) {
        admission.parked.add(request);
        try {
          // A loop: another replacement may have frozen again meanwhile.
          while (admission.frozen !== null) await admission.frozen;
        } finally {
          admission.parked.delete(request);
        }
      }

      emitRequest('request.started', request, {});

      // Playwright marks a terminal route operation handled before awaiting
      // transport completion. A failed fulfill/dispose must not abort it again.
      let terminalStarted = false;
      const fulfill = (options: NonNullable<Parameters<typeof route.fulfill>[0]>) => {
        // A scoped context blocks Worker/SharedWorker creation before any asset append.
        // Playwright attributes worker scripts to owner frames, so frame() alone
        // cannot establish asset provenance. Browser CSP prevents their creation.
        const headers =
          egress.requireRedirectGuard === true
            ? denyWorkersInDocument(options.headers ?? options.response?.headers() ?? {})
            : options.headers;
        terminalStarted = true;
        return route.fulfill({ ...options, ...(headers ? { headers } : {}) });
      };
      const continueRequest = (headers: Record<string, string> | undefined) => {
        terminalStarted = true;
        inFlight.markNative(request);
        // Native scoped bodies were transformed by their target's CDP guard.
        // route.continue({headers}) would persist that override across redirects
        // and overwrite the guard's destination-specific headers on a later hop.
        // (This call site is only reached for POST/PUT/PATCH — bodyless requests
        // go through route.fetch with a Node-side redirect walk instead.)
        return route.continue(headers !== undefined && !redirectGuard ? { headers } : undefined);
      };

      const deny = async (
        reason: NavigationFailureReason,
        scope?: ScopeDenialCode,
        rule?: string
      ) => {
        sink.navigationFailures.set(request, {
          kind: 'blocked',
          reason,
          ...(scope !== undefined ? { scope } : {}),
          ...(rule !== undefined ? { rule } : {}),
        });
        await fulfill(BLOCKED_RESPONSE);
      };

      // ADR-030: the probe claim this request may carry, assigned once the
      // nonce is visible below (and settled on every terminal path, including
      // the catch). Declared here so failure paths outside the try can see it.
      let probeClaim: ProbeClaim | undefined;

      try {
        // Method and headers ride along so engagement-scope rules can
        // enforce methods and identity bindings; redirect hops reuse the
        // original request's headers (a redirect re-issues them).
        const capturedHeaders =
          egress.headersForRequest || wasParked ? await request.allHeaders() : request.headers();
        // The browser attached its cookies before the request was parked. Drop
        // them: a fetch without a cookie header reads the current jar.
        const originalHeaders = wasParked ? withoutCookies(capturedHeaders) : capturedHeaders;
        const override = headersFor(hostname, originalHeaders);
        const requestHeaders = override ?? originalHeaders;
        let initiatorHost: string | undefined;
        let crossOriginBody = false;
        try {
          const frameUrl = new URL(request.frame().url());
          initiatorHost = frameUrl.hostname;
          crossOriginBody = new URL(url).origin !== frameUrl.origin;
        } catch {
          /* Unknown frames never authorize assets; scoped document CSP blocks workers. */
        }
        const classification = {
          resourceType: request.resourceType(),
          ...(initiatorHost ? { initiatorHost } : {}),
        };
        const initial = await verdictOf(hostname, url, {
          method,
          headers: requestHeaders,
          ...classification,
        });
        // ADR-030: attribute a probe by its secret nonce header (exact — a
        // page timer's identical-URL request carries no nonce). Only fetch/XHR
        // traffic is inspected, and only while a claim is live.
        probeClaim =
          fetchLane.hasLiveClaims() && ['fetch', 'xhr'].includes(request.resourceType())
            ? fetchLane.claimForHeaders(requestHeaders)
            : undefined;
        // Native-lane (POST/PUT/PATCH) probes are invisible here — the guard
        // claimed and stripped their nonce before this handler ran — so their
        // denials are noted by request shape for the guard's synthetic-denial
        // detection to pick up. Inspected-lane probes carry their nonce here
        // and settle directly through probeClaim.
        const probeTraffic =
          probeClaim !== undefined ||
          (fetchLane.hasLiveClaims() && ['fetch', 'xhr'].includes(request.resourceType()));
        if (initial.verdict === 'deny') {
          emitRequest('request.failed', request, {
            blocked: true,
            reason: initial.reason,
            ...(initial.scope !== undefined ? { scope: initial.scope } : {}),
            ...(probeClaim !== undefined ? { probe: true } : {}),
          });
          if (probeClaim !== undefined) {
            fetchLane.settle(probeClaim, {
              kind: 'denied',
              reason: initial.reason ?? 'egress_policy',
              ...(initial.scope !== undefined ? { scope: initial.scope } : {}),
            });
          } else if (probeTraffic) {
            fetchLane.noteDenied(method, url, initial.reason ?? 'egress_policy', initial.scope);
          }
          await deny(initial.reason ?? 'engine_error', initial.scope, initial.rule);
          return;
        }

        // Body-bearing requests bypass response inspection (residual, ADR-006):
        // route.fetch()'s Node-side re-issue does not preserve request bodies
        // with the byte-for-byte fidelity some upload flows require - observed
        // empirically, an S3 presigned-POST multipart upload that succeeds
        // natively comes back 400 (signature mismatch) when replayed through
        // route.fetch(). The hostname/IP-range verdict above still gates SSRF
        // exposure for these requests; response-size capping is given up.
        // Redirect hops are checked by the guard (T10 M1) where it can watch
        // the request's target; a scope refuses the request where it cannot.
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
          if (redirectGuard !== undefined && !redirectGuard.track(request)) {
            emitRequest('request.failed', request, {
              blocked: true,
              reason: 'egress_policy',
              detail: 'REDIRECT_UNCHECKABLE',
              ...(probeClaim !== undefined ? { probe: true } : {}),
            });
            if (probeClaim !== undefined)
              fetchLane.settle(probeClaim, { kind: 'failed', detail: 'REDIRECT_UNCHECKABLE' });
            else if (probeTraffic)
              fetchLane.noteDenied(method, url, 'REDIRECT_UNCHECKABLE', undefined);
            await deny('egress_policy');
            return;
          }
          // Playwright's route.continue() cannot release a CROSS-ORIGIN
          // body-bearing request: Chromium answers it with net::ERR_FAILED —
          // reproduced with plain program hosts, no transforms and a bare
          // immediate continue (same-origin bodies and cross-origin GETs are
          // unaffected; raw Playwright without the engine passes, so the
          // trigger is the engine's interception composition). These requests
          // fall through to the inspected lane below: a Node-side re-issue
          // (byte fidelity caveat as documented) that WORKS, where the native
          // path is a guaranteed failure today.
          if (!crossOriginBody) {
            emitRequest(
              'request.finished',
              request,
              { passthrough: true, ...(probeClaim !== undefined ? { probe: true } : {}) },
              redirectGuard === undefined
            );
            recordInjection(url);
            await continueRequest(override);
            return;
          }
        }

        recordInjection(url);
        // A claimed probe's Node-side re-issue always carries explicit headers
        // so the nonce cannot reach the wire (an undefined override would let
        // route.fetch re-issue the browser's original header set verbatim).
        // Cross-origin bodies additionally carry their postData explicitly:
        // route.fetch does not inherit it from the intercepted request in
        // that composition (the inspected-lane workaround above).
        const crossOriginPostData = crossOriginBody ? request.postDataBuffer() : undefined;
        // Review F6c (round 2): an UNRECOVERABLE body must fail loudly, never
        // re-issue as a silent bodiless POST. postDataBuffer() is null both
        // for a lost body AND for a request that never had one — the request's
        // own headers say which — and bodiless methods (DELETE, OPTIONS,
        // beacons) are legitimate cross-origin traffic this lane must carry.
        const declaredLength = request.headers()['content-length'];
        const expectsBody =
          ['POST', 'PUT', 'PATCH'].includes(request.method()) &&
          ((declaredLength !== undefined && declaredLength !== '' && declaredLength !== '0') ||
            request.headers()['transfer-encoding'] !== undefined);
        if (crossOriginBody && expectsBody && crossOriginPostData === null) {
          emitRequest('request.failed', request, {
            blocked: false,
            reason: 'engine_error',
            detail: 'request body unavailable for the cross-origin re-issue',
          });
          await route.abort('failed');
          return;
        }
        const response = await assertConnected(
          await route.fetch({
            maxRedirects: 0,
            ...(probeClaim !== undefined
              ? { headers: stripNonce(requestHeaders) }
              : override !== undefined || wasParked
                ? { headers: requestHeaders }
                : {}),
            ...(crossOriginPostData != null && crossOriginPostData.length > 0
              ? { postData: crossOriginPostData }
              : {}),
          }),
          proxy
        );
        // All-hop enforcement: the browser never sees an UNCHECKED hop.
        // The chain is walked Node-side — fresh verdict, hop cap, and loop
        // detection per hop. Allowed chains terminate in deliverTerminal
        // below (see its comment for why the delivery is NOT a synthetic
        // 302). This retires the R4 redirect gap: fulfilling the first 302
        // let the browser follow every later hop unchecked.
        const seen = new Set([url]);
        // Explicit marker overrides must not pin the source host's cookies or
        // restore credentials after an origin-changing redirect. The context's
        // request transport selects fresh destination cookies when omitted.
        // A probe's nonce rides the original header set; the walk re-issues
        // these headers on every hop, so it starts from the stripped set.
        let redirectHeaders =
          probeClaim !== undefined ? stripNonce(originalHeaders) : originalHeaders;
        let current = response;
        let currentUrl = url;
        let currentMethod = method;
        let bodyDropped = false;
        let hops = 0;
        try {
          while (true) {
            const hopHeaders = await current.headers();
            const location = hopHeaders.location;
            if (!([301, 302, 303, 307, 308].includes(current.status()) && location !== undefined)) {
              break;
            }
            hops += 1;
            if (hops > MAX_REDIRECT_HOPS) {
              emitRequest('request.failed', request, {
                blocked: true,
                reason: 'egress_policy',
                detail: `MAX_REDIRECTS (${hops - 1} hops)`,
              });
              await deny('egress_policy');
              return;
            }
            const absolute = new URL(location, currentUrl);
            const hopKey = absolute.origin + absolute.pathname + absolute.search;
            if (seen.has(hopKey)) {
              emitRequest('request.failed', request, {
                blocked: true,
                reason: 'egress_policy',
                detail: 'REDIRECT_LOOP',
                redirect: absolute.origin + absolute.pathname,
              });
              await deny('egress_policy');
              return;
            }
            seen.add(hopKey);
            // ADR-030: a probe refuses cross-origin redirect destinations even
            // when the scope allows them — a supplied CSRF/custom header must
            // not leak to a second origin through a redirect.
            if (
              probeClaim !== undefined &&
              !fetchLane.allowsRedirect(probeClaim, absolute.toString())
            ) {
              emitRequest('request.failed', request, {
                blocked: true,
                reason: 'egress_policy',
                detail: 'PROBE_CROSS_ORIGIN_REDIRECT',
                redirect: absolute.origin + absolute.pathname,
                probe: true,
              });
              fetchLane.settle(probeClaim, {
                kind: 'denied',
                reason: 'PROBE_CROSS_ORIGIN_REDIRECT',
                scope: 'SCOPE_HOST_DENIED',
              });
              await deny('egress_policy');
              return;
            }
            const nextMethod = followMethod(current.status(), currentMethod);
            if (nextMethod !== currentMethod && (nextMethod === 'GET' || nextMethod === 'HEAD')) {
              bodyDropped = true;
              redirectHeaders = Object.fromEntries(
                Object.entries(redirectHeaders).filter(
                  ([name]) =>
                    ![
                      'content-encoding',
                      'content-language',
                      'content-location',
                      'content-type',
                      'content-length',
                    ].includes(name.toLowerCase())
                )
              );
            }
            const crossOrigin = new URL(currentUrl).origin !== absolute.origin;
            redirectHeaders = Object.fromEntries(
              Object.entries(redirectHeaders).filter(([name]) => {
                const lower = name.toLowerCase();
                return (
                  lower !== 'cookie' &&
                  lower !== 'host' &&
                  !(crossOrigin && (lower === 'authorization' || lower === 'proxy-authorization'))
                );
              })
            );
            // Independent redirect credential/body hygiene remains mandatory
            // even when this destination needs no marker-policy override.
            const hopOverride = headersFor(absolute.hostname, redirectHeaders);
            const hopRequestHeaders = hopOverride ?? redirectHeaders;
            const hop = await verdictOf(absolute.hostname, absolute.toString(), {
              method: nextMethod,
              headers: hopRequestHeaders,
              ...classification,
            });
            if (hop.verdict === 'deny') {
              emitRequest('request.failed', request, {
                blocked: true,
                reason: hop.reason,
                ...(hop.scope !== undefined ? { scope: hop.scope } : {}),
                redirect: absolute.origin + absolute.pathname,
                ...(probeClaim !== undefined ? { probe: true } : {}),
              });
              if (probeClaim !== undefined) {
                fetchLane.settle(probeClaim, {
                  kind: 'denied',
                  reason: hop.reason ?? 'egress_policy',
                  ...(hop.scope !== undefined ? { scope: hop.scope } : {}),
                });
              }
              await deny(hop.reason ?? 'engine_error', hop.scope, hop.rule);
              return;
            }
            // Route.fetch inherits the ORIGINAL request body when postData is
            // omitted. Once Fetch rules drop it, use the same context's request
            // jar without that fallback. A later 307 must never restore it.
            recordInjection(absolute.toString());
            const next = await assertConnected(
              bodyDropped
                ? await context.request.fetch(absolute.toString(), {
                    headers: hopRequestHeaders,
                    method: nextMethod,
                    maxRedirects: 0,
                    maxRetries: 0,
                  })
                : await route.fetch({
                    // Always explicit: an omitted set would replay the browser's
                    // original headers on the hop, another host's cookies included.
                    headers: hopRequestHeaders,
                    url: absolute.toString(),
                    method: nextMethod,
                    maxRedirects: 0,
                  }),
              proxy
            );
            currentUrl = absolute.toString();
            currentMethod = nextMethod;
            const previous = current;
            current = next;
            await previous.dispose().catch(() => {});
          }
          const headers = await current.headers();

          // Response-cap enforcement (spec 17): oversized responses are
          // blocked at the choke point, not merely observed.
          if (egress.checkResponse !== undefined) {
            try {
              await egress.checkResponse({ headers });
            } catch {
              emitRequest('request.failed', request, {
                blocked: true,
                reason: 'egress_policy',
                detail: 'RESPONSE_TOO_LARGE (response-size cap)',
              });
              await deny('egress_policy');
              return;
            }
          }

          /** Deliver the verified terminal without a synthetic 302: on this
           * Playwright, redirect-followers of fulfilled responses stall inside
           * request interception (they reach neither the network nor any route
           * handler — observed against Google SSO chains, where the follower
           * request hung until the goto budget expired). A navigation gets a
           * minimal stub whose inline script replaces the document with the
           * terminal URL — a fresh renderer-initiated request that is
           * choke-intercepted again (verdict + cap on the terminal) and lands
           * the document at the right address. Everything else is served the
           * verified terminal bytes directly: no synthetic redirect, no second
           * fetch, no terminal TOCTOU. */
          /** Settle a claimed probe with the inspected lane's terminal witness. */
          const settleProbe = async (
            terminalMethod: string,
            status: number,
            terminalHeaders: Record<string, string>,
            body: Buffer | undefined
          ): Promise<void> => {
            if (probeClaim === undefined) return;
            const bodyless = terminalMethod === 'HEAD' || [204, 205, 304].includes(status);
            fetchLane.settle(probeClaim, {
              kind: 'admitted',
              status,
              headers: Object.entries(terminalHeaders).map(([name, value]) => ({ name, value })),
              body: bodyless ? undefined : body,
              outcome: bodyless ? 'bodyless' : 'terminal',
            });
          };
          const deliverTerminal = async (body?: Buffer): Promise<void> => {
            emitRequest('request.finished', request, {
              status: 302,
              redirect: new URL(currentUrl).origin + new URL(currentUrl).pathname,
              ...(probeClaim !== undefined ? { probe: true } : {}),
            });
            if (probeClaim !== undefined) {
              await settleProbe(
                currentMethod,
                current.status(),
                await current.headers(),
                body ?? (await current.body().catch(() => Buffer.alloc(0)))
              );
            }
            if (request.isNavigationRequest()) {
              const attributeSafe = currentUrl
                .replace(/&/g, '&amp;')
                .replace(/"/g, '&quot;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
              const scriptSafe = JSON.stringify(currentUrl).replace(/</g, '\\u003c');
              await fulfill({
                status: 200,
                contentType: 'text/html',
                body: `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=${attributeSafe}"><script>location.replace(${scriptSafe})</script></head><body></body></html>`,
              });
              return;
            }
            await fulfill(body === undefined ? { response: current } : { response: current, body });
          };

          // Playwright buffers route.fetch before this gate; this limits what
          // reaches the page, NOT peak transport memory (ADR-008 residual).
          if (egress.checkBodySize !== undefined || probeClaim !== undefined) {
            const body = await current.body();
            try {
              await egress.checkBodySize?.(body.byteLength);
            } catch {
              emitRequest('request.failed', request, {
                blocked: true,
                reason: 'egress_policy',
                detail: 'RESPONSE_TOO_LARGE (actual-byte cap)',
                ...(probeClaim !== undefined ? { probe: true } : {}),
              });
              if (probeClaim !== undefined)
                fetchLane.settle(probeClaim, { kind: 'failed', detail: 'RESPONSE_TOO_LARGE' });
              await deny('egress_policy');
              return;
            }
            if (hops > 0) {
              await deliverTerminal(body);
              return;
            }
            emitRequest('request.finished', request, {
              status: current.status(),
              bytes: body.byteLength,
              ...(probeClaim !== undefined ? { probe: true } : {}),
            });
            await settleProbe(method, current.status(), headers, body);
            await fulfill({ response: current, body });
            return;
          }

          const declaredLength = headers['content-length'];
          if (hops > 0) {
            await deliverTerminal();
            return;
          }
          emitRequest('request.finished', request, {
            status: current.status(),
            ...(declaredLength !== undefined ? { bytes: Number.parseInt(declaredLength, 10) } : {}),
          });
          await fulfill({ response: current });
        } finally {
          await current.dispose();
        }
      } catch (error) {
        const failure = failureBehind(error, url, proxy);
        const reason = failure?.blocked
          ? 'egress_policy'
          : (failure?.reason ?? classifyNavigationFailure(error, 'transport'));
        const { blocked, ...why } = { blocked: false, ...failure, reason };
        emitRequest('request.failed', request, {
          blocked,
          ...why,
          ...(probeClaim !== undefined ? { probe: true } : {}),
        });
        if (probeClaim !== undefined && !probeClaim.settled) {
          fetchLane.settle(probeClaim, {
            kind: 'failed',
            detail: reason,
          });
        }
        if (!terminalStarted && request.isNavigationRequest()) {
          let mainNavigation = false;
          try {
            mainNavigation = request.frame() === request.frame().page().mainFrame();
          } catch {}
          if (mainNavigation) {
            sink.navigationFailures.set(request, {
              kind: blocked ? 'blocked' : 'failed',
              ...why,
            });
            await fulfill({
              status: 502,
              contentType: 'text/plain',
              body: 'Navigation failed',
            }).catch(() => {});
            return;
          }
        }
        if (!terminalStarted) {
          // Best effort after recording the failure: the context may already
          // be closed, in which case abort itself rejects too.
          await route.abort('failed').catch(() => {});
        }
      }
    };
    await context.route('**', (route) => inFlight.during(route.request(), () => handle(route)));
  }

  close(): Promise<void> {
    if (!this.closeTask) {
      this.closed = true;
      this.closeTask = this.dispose();
    }
    return this.closeTask;
  }

  private async dispose(): Promise<void> {
    // A late launch/context cannot escape shutdown. Existing dedicated sessions
    // remain session-owned; the coordinator closes live sessions before engines.
    await Promise.allSettled(this.pendingSessions);
    await this.activeAttachedSession?.close().catch(() => {});
    const pending = this.sharedBrowser;
    this.sharedBrowser = undefined;
    this.sharedAllocation = undefined;
    const allocation = await pending?.catch(() => undefined);
    await allocation?.browser.close();
  }
}

/**
 * PlaywrightSession implements EngineSession
 */
/**
 * TD-BROWSER-16 phase 6: the one cookie conversion for writes into a live
 * Playwright context (create-time seeding and the operator handoff share it).
 * `__Host-`/`__Secure-`-prefixed cookies MUST be host-only and Secure or
 * Chromium silently rejects them; Playwright expresses host-only cookies via
 * `url` (not `domain`/`path`), so convert those here.
 */
function playwrightCookieWrite(
  cookies: NormalizedCookie[]
): Parameters<BrowserContext['addCookies']>[0] {
  return cookies.map((c) => {
    if (c.name.startsWith('__Host-')) {
      return {
        name: c.name,
        value: c.value,
        url: `https://${c.domain}/`,
        secure: true,
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
      };
    }
    return c;
  });
}

class PlaywrightSession implements EngineSession {
  egressProxied?: true;
  readonly id: string;
  readonly diagnostics?: SessionDiagnostics;
  readonly disconnected: AbortSignal;
  private context: BrowserContext;
  private engine: PlaywrightChromiumEngine;
  private pageMap: Map<string, PlaywrightPage> = new Map();
  private readonly ownedPlaywrightPages = new WeakSet<Page>();
  private readonly downloads = new Map<
    string,
    {
      entries: Map<
        string,
        { downloadId: string; filename: string; bytes: Uint8Array; source: string }
      >;
      bytes: number;
    }
  >();
  private pageCounter = 0;
  private closed = false;
  private closeTask: Promise<void> | undefined;

  private ownedBrowser: Browser | undefined;
  private readonly attached:
    | { browser: Browser; release: () => void; navigationPreflight?: RequestPolicy }
    | undefined;
  private readonly onContextPage = (page: Page) => {
    void this.adoptPopupPage(page);
  };
  private readonly onDisconnected = () => {
    void this.close().catch(() => {});
  };

  /** The page-routing request-event sink installed by createSession. */
  private readonly requestSink: RequestEventSink | undefined;

  constructor(
    context: BrowserContext,
    engine: PlaywrightChromiumEngine,
    private readonly disconnectObserver: SessionDisconnectObserver,
    ownedBrowser?: Browser,
    requestSink?: RequestEventSink,
    private readonly downloadPolicy: EngineSessionOptions['downloadPolicy'] = {
      allow: true,
      maxBytes: 10 * 1024 * 1024,
    },
    /** Already validated/normalized by createSession(); undefined = engine default. */
    private readonly snapshotTimeoutMs?: number,
    readonly warnings: readonly string[] = [],
    diagnostics?: SessionDiagnostics,
    attached?: { browser: Browser; release: () => void; navigationPreflight?: RequestPolicy }
  ) {
    this.id = `session-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    this.context = context;
    this.engine = engine;
    this.ownedBrowser = ownedBrowser;
    this.requestSink = requestSink;
    this.attached = attached;
    this.disconnected = disconnectObserver.signal;
    if (diagnostics !== undefined) this.diagnostics = diagnostics;
    // F10: pages the browser opens on its own (window.open) still belong to
    // this session; pages opened via newPage() have no opener and are
    // skipped inside the handler.
    this.context.on('page', this.onContextPage);
    this.disconnected.addEventListener('abort', this.onDisconnected, { once: true });
    // AbortSignal does not notify listeners registered after it was aborted.
    // Close synchronously enough to publish the single cleanup owner before
    // createSession performs its final connected assertion.
    if (this.disconnected.aborted) this.onDisconnected();
    if (requestSink !== undefined) {
      requestSink.emit = (event) => {
        const page = this.pageForPlaywrightPage(event.playwrightPage);
        if (page === undefined) {
          return; // no owning page in this session (or already closed)
        }
        const { playwrightPage: _dropped, ...rest } = event;
        page.emitExternalEvent({
          ...rest,
          sessionId: this.id,
          pageId: page.id,
        });
      };
    }
  }

  /** Find this session's page object backing a raw Playwright page. */
  private pageForPlaywrightPage(candidate: unknown): PlaywrightPage | undefined {
    for (const page of this.pageMap.values()) {
      if (page.backingPage() === candidate) {
        return page;
      }
    }
    return undefined;
  }

  /**
   * F10: adopt a page the browser created on its own (window.open). Pages
   * opened via newPage() have no opener and are skipped, so this listener
   * can sit on the context for the session's lifetime. The opener's event
   * stream announces page.created with engine page ids; the service adopts
   * from there.
   */
  private async adoptPopupPage(playwrightPage: Page): Promise<void> {
    let owned = false;
    try {
      const opener = await playwrightPage.opener();
      if (opener === null) {
        return;
      }
      if (!this.ownedPlaywrightPages.has(opener)) return;
      owned = true;
      const openerPage = this.pageForPlaywrightPage(opener);
      if (this.closed || openerPage === undefined) {
        await playwrightPage.close().catch(() => {});
        return;
      }
      const popup = await this.registerPlaywrightPage(playwrightPage);
      // Registration yields to its caller. A popup or its opener may already
      // have closed; do not announce a page the operator cannot subsequently use.
      if (
        this.closed ||
        playwrightPage.isClosed() ||
        opener.isClosed() ||
        this.pageMap.get(popup.id) !== popup ||
        this.pageMap.get(openerPage.id) !== openerPage
      ) {
        await popup.close().catch(() => {});
        return;
      }
      openerPage.emitExternalEvent({
        type: 'page.created',
        timestamp: new Date().toISOString(),
        sessionId: this.id,
        pageId: popup.id,
        data: {
          openerPageId: openerPage.id,
          pageId: popup.id,
          url: navigationEvidenceUrl(playwrightPage.url()),
        },
      });
    } catch {
      // Once its opener proves ownership, do not leak a late popup past close.
      if (owned) await playwrightPage.close().catch(() => {});
    }
  }

  async newPage(options?: NewPageOptions): Promise<EnginePage> {
    if (this.closed) {
      throw new Error('Session is closed');
    }
    const playwrightPage = await this.context.newPage().catch((error) => {
      throw explainSandboxFailure(error, this.diagnostics?.chromiumSandbox === 'on');
    });
    try {
      await redirectGuards.get(this.context)?.ready(playwrightPage);
      return await this.registerPlaywrightPage(playwrightPage, options?.viewport);
    } catch (error) {
      await playwrightPage.close().catch(() => {});
      throw error;
    }
  }

  private async registerPlaywrightPage(
    playwrightPage: Page,
    viewport?: NewPageOptions['viewport']
  ): Promise<PlaywrightPage> {
    if (this.closed) throw new Error('Session is closed');
    if (viewport) {
      await playwrightPage.setViewportSize(viewport);
    }
    if (this.closed) throw new Error('Session is closed');
    if (playwrightPage.isClosed())
      throw new EngineError('PAGE_NOT_FOUND', 'Page closed during registration');

    const pageId = `page-${this.pageCounter++}`;
    this.ownedPlaywrightPages.add(playwrightPage);
    const page = new PlaywrightPage(
      pageId,
      playwrightPage,
      this.engine,
      this.snapshotTimeoutMs,
      this.requestSink?.navigationFailures,
      this.attached?.navigationPreflight
    );
    // In-page download interception (spec 10): accept the download, hold
    // its bytes, and surface created/finished events on the page stream.
    const onDownload = (download: import('playwright').Download) => {
      const held = this.downloads.get(pageId);
      if (held === undefined) {
        return;
      }
      const downloadId = `dl_${randomUUID()}`;
      // Named by the website: bounded, or the event about it would be too large to record.
      const filename = Array.from(download.suggestedFilename())
        .slice(0, MAX_FILENAME_LENGTH)
        .join('');
      page.notifyDownloadCreated(filename, downloadId);
      // Now, because the page can be somewhere else when the file is ready.
      const madeBy = originOf(playwrightPage.url());
      const source =
        originOf(download.url()) === 'null' && madeBy !== 'null' ? madeBy : download.url();
      const saver = async () => {
        if (!this.downloadPolicy?.allow) {
          await download.cancel();
          throw new EngineError('DOWNLOAD_BLOCKED', 'Downloads are disabled');
        }
        const path = await download.path();
        if (path === null || (await download.failure()))
          throw new EngineError('DOWNLOAD_BLOCKED', 'Browser download failed');
        if (this.downloads.get(pageId) !== held) return;
        const { readFile, stat } = await import('node:fs/promises');
        const size = (await stat(path)).size;
        if (size > this.downloadPolicy.maxBytes || size > 20 * 1024 * 1024)
          throw new EngineError('DOWNLOAD_BLOCKED', 'Captured download exceeds the byte limit');
        const bytes = await readFile(path);
        if (this.downloads.get(pageId) !== held) return;
        while (held.entries.size >= 100 || held.bytes + bytes.byteLength > 20 * 1024 * 1024) {
          const oldest = held.entries.values().next().value;
          if (!oldest) break;
          held.bytes -= oldest.bytes.byteLength;
          held.entries.delete(oldest.downloadId);
        }
        held.entries.set(downloadId, { downloadId, filename, bytes, source });
        held.bytes += bytes.byteLength;
        page.notifyDownloadFinished(filename, downloadId);
      };
      void saver()
        .catch((error) =>
          page.emitExternalEvent({
            type: 'download.failed',
            timestamp: new Date().toISOString(),
            sessionId: this.id,
            pageId,
            data: { downloadId, filename, code: normalizeEngineError(error).code },
          })
        )
        .finally(() => download.delete().catch(() => {}));
    };
    this.pageMap.set(pageId, page);
    // Existing-profile download behavior belongs to the operator browser.
    // Do not intercept, cancel, retain, or claim attached-profile downloads.
    if (this.attached === undefined) {
      this.downloads.set(pageId, { entries: new Map(), bytes: 0 });
      playwrightPage.on('download', onDownload);
    }
    // registerRemoval may run synchronously for a page that has already closed.
    // Initialize and attach every owned resource before exposing its cleanup.
    page.registerRemoval(() => {
      this.pageMap.delete(pageId);
      this.downloads.delete(pageId);
      if (this.attached === undefined) playwrightPage.off('download', onDownload);
    });
    if (playwrightPage.isClosed()) {
      await page.close().catch(() => {});
      throw new EngineError('PAGE_NOT_FOUND', 'Page closed during registration');
    }

    return page;
  }

  async pages(): Promise<EnginePage[]> {
    return Array.from(this.pageMap.values());
  }

  /** TD-BROWSER-16 phase 6 (ADR-025 §3): the operator cookie handoff write. */
  async captureEvidenceState(
    origins: string[]
  ): Promise<import('@agentbrowser/engine').EvidenceState> {
    if (origins.length < 1 || origins.length > 16)
      throw new EngineError('INVALID_REQUEST', 'Select 1–16 origins');
    const storage = [];
    for (const origin of origins) {
      if (new URL(origin).origin !== origin)
        throw new EngineError('INVALID_REQUEST', 'An exact origin is required');
      const page = this.context.pages().find((candidate) => {
        try {
          return new URL(candidate.url()).origin === origin;
        } catch {
          return false;
        }
      });
      if (!page)
        throw new EngineError(
          'ENGINE_UNSUPPORTED',
          'Selected storage origin must be open in the operator browser'
        );
      const localStorage = await page.evaluate((expected) => {
        const browser = globalThis as unknown as {
          location: { origin: string };
          localStorage: Record<string, string>;
        };
        if (browser.location.origin !== expected) throw new Error('Storage origin changed');
        return Object.entries(browser.localStorage).map(([name, value]) => ({ name, value }));
      }, origin);
      storage.push({ origin, localStorage });
    }
    // URL-based cookies(origins) loses cookies whose Path is not '/'. Read through
    // the private adapter and return only selected destination domains, preserving paths.
    const hosts = origins.map((origin) => new URL(origin).hostname);
    const cookies = (await this.context.cookies()).filter((cookie) => {
      const domain = cookie.domain.replace(/^\./, '').toLowerCase();
      return hosts.some(
        (host) => host === domain || (cookie.domain.startsWith('.') && host.endsWith(`.${domain}`))
      );
    });
    if (cookies.some((cookie) => cookie.partitionKey !== undefined))
      throw new EngineError('ENGINE_UNSUPPORTED', 'Partitioned state transfer is unsupported');
    return { cookies, origins: storage };
  }

  async seedEvidenceState(state: import('@agentbrowser/engine').EvidenceState): Promise<void> {
    if (this.attached || this.context.pages().length)
      throw new EngineError('ENGINE_UNSUPPORTED', 'Evidence state needs a fresh contained context');
    await this.context.setStorageState({ cookies: [], origins: state.origins });
    await this.addCookies(state.cookies);
  }

  async addCookies(cookies: NormalizedCookie[]): Promise<void> {
    if (cookies.length === 0) return;
    await this.context.addCookies(playwrightCookieWrite(cookies));
  }

  /**
   * ADR-033 live reseed (review F1): the qualified replacement — freeze new
   * admissions, DRAIN every dispatched request to a full settle, then clear
   * and install as one engine-owned step, then unfreeze. The freeze closes
   * the admission window between the caller's last quiescence read and this
   * write: a request admitted after that read parks undispatched (unable to
   * carry old credentials or land a Set-Cookie on the new jar) and proceeds
   * under the new jar once unfrozen. The drain is bounded (10 s); a timeout
   * throws with the jar untouched — the caller stops the session's authority
   * rather than replaying. A failure may leave the jar cleared; callers treat
   * that as loss of old authority. Single-caller (the service serializes
   * reseeds on its handoff lock).
   */
  async replaceCookies(cookies: NormalizedCookie[]): Promise<void> {
    this.assertRequestsVisible();
    const admission = admissionByContext.get(this.context);
    const inFlight = inFlightByContext.get(this.context)?.requests;
    if (admission === undefined || inFlight === undefined) {
      // An unrouted context has no admissions to freeze; plain replace.
      await this.context.clearCookies();
      if (cookies.length > 0) await this.context.addCookies(playwrightCookieWrite(cookies));
      return;
    }
    while (admission.frozen !== null) await admission.frozen; // never two writers
    admission.frozen = new Promise((resolve) => {
      admission.release = resolve;
    });
    const release = admission.release;
    try {
      const deadline = Date.now() + 10_000;
      // Drain: every DISPATCHED request must settle. Parked (frozen) ones are
      // excluded — they have not touched the network and cannot race the write.
      while (true) {
        let dispatched = 0;
        for (const request of inFlight) if (!admission.parked.has(request)) dispatched += 1;
        if (dispatched === 0) break;
        if (Date.now() >= deadline)
          throw new EngineError(
            'ACTION_TIMEOUT',
            'In-flight requests did not settle for the cookie replacement',
            true,
            { rule: 'reseed.drain', jarUnchanged: true }
          );
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Review round 2 (F4): the write itself is bounded too — a wedged CDP
      // connection must not park every future admission forever. A timed-out
      // write still releases the freeze; a late-arriving CDP completion then
      // lands new cookies late, a degraded-but-live failure, never a hang.
      let writeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await this.context.clearCookies();
            if (cookies.length > 0) await this.context.addCookies(playwrightCookieWrite(cookies));
          })(),
          new Promise<never>((_, reject) => {
            writeTimer = setTimeout(
              () =>
                reject(
                  new EngineError(
                    'ACTION_TIMEOUT',
                    'The cookie write did not complete in time',
                    false,
                    { rule: 'reseed.write' }
                  )
                ),
              10_000
            );
            writeTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(writeTimer);
      }
    } finally {
      admission.frozen = null;
      admission.release = null;
      release?.();
    }
  }

  private assertRequestsVisible(): void {
    if (hiddenWorkerRequests.has(this.context))
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'This browser hides service-worker requests, so an old login could overwrite the new cookies. Use Chromium, or a session without service workers.',
        false,
        { rule: 'reseed.service-workers', jarUnchanged: true }
      );
  }

  /** ADR-033 live reseed: requests admitted but not yet fully settled. */
  async inFlightRequests(): Promise<number> {
    this.assertRequestsVisible();
    return inFlightByContext.get(this.context)?.requests.size ?? 0;
  }

  /** TD-BROWSER-16 phase 6 (ADR-025 §3): all-frames init script on the live context. */
  async addInitScript(script: string): Promise<void> {
    await this.context.addInitScript(script);
  }

  async cookies(): Promise<NormalizedCookie[]> {
    if (this.attached !== undefined) {
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'Cookie export is unavailable for attached profiles',
        false,
        {
          reason: 'PROFILE_COOKIE_EXPORT_UNSUPPORTED',
          rule: 'floor.cdp.cookie_export',
        }
      );
    }
    return (await this.context.cookies()) as NormalizedCookie[];
  }

  /** Bytes of a completed in-page download (by suggested filename). */
  findDownload(pageId: string, id: string) {
    const entry = this.heldDownload(pageId, id)?.entry;
    return entry && { downloadId: entry.downloadId, source: entry.source };
  }

  async takeDownload(pageId: string, id: string) {
    const found = this.heldDownload(pageId, id);
    if (!found) return undefined;
    const { held, entry } = found;
    held.entries.delete(entry.downloadId);
    held.bytes -= entry.bytes.byteLength;
    const { source: _source, ...download } = entry;
    return download;
  }

  private heldDownload(pageId: string, id: string) {
    const held = this.downloads.get(pageId);
    if (!held) return undefined;
    const direct = held.entries.get(id);
    const matches = direct
      ? [direct]
      : [...held.entries.values()].filter((entry) => entry.filename === id);
    if (matches.length > 1)
      throw new EngineError(
        'INVALID_REQUEST',
        'Ambiguous download filename; collect by downloadId'
      );
    const entry = matches[0];
    return entry && { held, entry };
  }

  /** Legacy adapter helper; the service uses the typed consuming port. */
  async downloadBytes(pageId: string, filename: string): Promise<Uint8Array | undefined> {
    return (await this.takeDownload(pageId, filename))?.bytes;
  }

  async close(reason?: string): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask;
    this.closed = true;
    this.disconnectObserver.disarm();
    this.disconnected.removeEventListener('abort', this.onDisconnected);
    this.context.off('page', this.onContextPage);
    let resolveOwner!: () => void;
    let rejectOwner!: (error: unknown) => void;
    const owner = new Promise<void>((resolve, reject) => {
      resolveOwner = resolve;
      rejectOwner = reject;
    });
    this.closeTask = owner;
    this.disposeSession(reason).then(resolveOwner, (error) => {
      if (this.closeTask === owner) this.closeTask = undefined;
      rejectOwner(error);
    });
    return owner;
  }

  private async disposeSession(_reason?: string): Promise<void> {
    if (this.attached !== undefined) return this.closeAttached();
    // Not one after the other: closing the context also closes a page that does not answer.
    const pages = Promise.all([...this.pageMap.values()].map((page) => page.close()));
    pages.catch(() => {});
    this.pageMap.clear();
    this.downloads.clear();
    const ownedBrowser = this.ownedBrowser;
    this.ownedBrowser = undefined;
    await closeSessionResources(this.context, ownedBrowser);
    await pages;
  }

  private async closeAttached(): Promise<void> {
    if (this.attached === undefined) return;
    let firstFailure: unknown;
    for (const page of [...this.pageMap.values()]) {
      try {
        await page.close();
      } catch (error) {
        firstFailure ??= error;
      }
    }
    this.pageMap.clear();
    this.downloads.clear();
    try {
      await this.attached.browser.close();
    } catch (error) {
      firstFailure ??= error;
    } finally {
      this.attached.release();
    }
    if (firstFailure !== undefined) throw firstFailure;
  }
}

/** Lifecycle evidence excludes auth query/fragment/userinfo and opaque URL payloads. */
function navigationEvidenceUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? `${url.origin}${url.pathname}`.slice(0, 512)
      : url.protocol === 'about:' && url.pathname === 'blank'
        ? 'about:blank'
        : '[opaque-url]';
  } catch {
    return '[unavailable]';
  }
}

/**
 * PlaywrightPage implements EnginePage
 */
class PlaywrightPage implements EnginePage {
  private coordinateController: CoordinateController | undefined;
  private pageFetchController: PageFetchController | undefined;
  private ordinaryInput = 0;
  private assertCoordinateInput(): void {
    if (!this.engine.supportsCoordinateInput)
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'This engine is not qualified for coordinate input',
        false
      );
  }
  private coordinates(): CoordinateController {
    this.assertCoordinateInput();
    if (this.coordinateController === undefined)
      this.coordinateController = new CoordinateController(this.page, () => this.disclosureCdp());
    return this.coordinateController;
  }
  async prepareCoordinate(
    action: EngineAction,
    authority?: import('@agentbrowser/engine').CoordinateAuthority
  ) {
    this.assertCoordinateInput();
    if (this.ordinaryInput)
      return Promise.reject(new EngineError('SESSION_BUSY', 'Another input owns this page', false));
    return this.coordinates().prepare(action, authority);
  }
  private assertPageFetch(): PageFetchLane {
    if (!this.engine.supportsPageFetch)
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'This engine is not qualified for origin-context probes',
        false
      );
    const lane = pageFetchLanes.get(this.page.context());
    if (lane === undefined)
      throw new EngineError(
        'ENGINE_UNSUPPORTED',
        'Origin-context probes require a scoped session (an engagement scope at the egress choke point)',
        false
      );
    return lane;
  }
  private probes(): PageFetchController {
    const lane = this.assertPageFetch();
    if (this.pageFetchController === undefined)
      this.pageFetchController = new PageFetchController(
        this.page,
        () => this.disclosureCdp(),
        lane
      );
    return this.pageFetchController;
  }
  async prepareFetch(
    action: EngineAction,
    authority?: import('@agentbrowser/engine').CoordinateAuthority
  ) {
    this.assertPageFetch();
    if (this.ordinaryInput || this.coordinateController?.busy)
      throw new EngineError('SESSION_BUSY', 'Another input owns this page', false);
    return this.probes().prepare(action, authority);
  }
  private actionDispatches = 0;
  private navigationDispatches = 0;
  private actionNavigationEpoch: object = {};
  private formIdentityState: JSHandle<FormIdentityState> | undefined;
  /** Per-frame form-identity states for frame-owned controls (T6 slice 2). */
  private readonly frameIdentityStates = new Map<
    import('playwright').Frame,
    JSHandle<FormIdentityState>
  >();
  private readonly frameIdentityInitializations = new Map<
    import('playwright').Frame,
    Promise<JSHandle<FormIdentityState>>
  >();
  private formIdentityInitialization: Promise<JSHandle<FormIdentityState>> | undefined;
  private formIdentityGeneration = 0;
  private readonly onFrameNavigated = (frame: import('playwright').Frame) => {
    if (frame === this.page.mainFrame()) {
      this.coordinateController?.invalidate();
      this.pageFetchController?.invalidate();
      this.enqueueEvent({
        type: 'page.navigated',
        timestamp: new Date().toISOString(),
        sessionId: 'unknown',
        pageId: this.id,
        data: { phase: 'committed', url: navigationEvidenceUrl(frame.url()) },
      });
      this.resetFormIdentity();
    }
    // A frame navigation destroys that frame's execution context: its
    // form-identity state (and every descendant's) is dead and must be
    // dropped, or the stale handle would be returned forever and silently
    // strip form evidence from the frame's controls.
    const dropFrameIdentityState = (dropped: import('playwright').Frame): void => {
      const state = this.frameIdentityStates.get(dropped);
      if (state !== undefined) {
        this.frameIdentityStates.delete(dropped);
        void state.dispose().catch(() => {});
      }
      for (const child of dropped.childFrames()) dropFrameIdentityState(child);
    };
    dropFrameIdentityState(frame);
  };
  private resetFormIdentity(): void {
    // The disclosure CDP session attaches to the page target, not the
    // document, so it survives navigation. Detaching it here would kill
    // sibling sessions' domain state (foreign WebAuthn environments) on
    // every navigation; it is closed with the page — or, if it dies before
    // that, dropped and re-minted by disclosureCdp's invalidation.
    this.formIdentityGeneration++;
    void this.formIdentityState?.dispose().catch(() => {});
    this.formIdentityState = undefined;
    this.formIdentityInitialization = undefined;
    for (const frameState of this.frameIdentityStates.values()) {
      void frameState.dispose().catch(() => {});
    }
    this.frameIdentityStates.clear();
    this.frameIdentityInitializations.clear();
  }
  readonly id: string;
  private page: Page;
  private engine: PlaywrightChromiumEngine;
  /**
   * Per-session override of the engine-wide default (EngineSessionOptions
   * .snapshotTimeoutMs), already validated/normalized by snapshotTimeout()
   * at session-creation time in createSession().
   */
  private readonly snapshotTimeoutMs: number;
  private eventQueue: EngineEvent[] = [];
  /**
   * Ref store: the page's revision counter plus the elements captured at the
   * last observation. Refs are `e<revision>_<ordinal>` and are stable within a
   * revision; any mutation bumps the revision and invalidates them.
   */
  private revision = 1;
  /** Include tokens the most recent observe ran with (tryRemap re-observes with them). */
  private lastObservationInclude: ObservationRequest['include'] = undefined;
  private refStore = new Map<string, StoredElement>();
  /** Base (non-enrichment) element count of the last observation — the
   * changed-detection baseline that enrichment toggles cannot perturb. */
  private lastBaseElementCount: number | undefined;
  /** Minted-control count of the last observation (like-for-like compare). */
  private lastFormControlCount: number | undefined;
  /** Minted-fileinput count of the last observation (like-for-like compare). */
  private lastFileInputCount: number | undefined;
  /** Owning page/frame for elements merged from frame traversal (T6). */
  private frameOfElement = new WeakMap<
    StoredElement,
    import('playwright').Page | import('playwright').Frame
  >();
  private readonly fallbackNodes = new WeakMap<
    StoredElement,
    { handle: ElementHandle; locator: Locator }
  >();
  private bindings = new Map<string, NodeBinding>();
  private eventWaiters: Array<() => void> = [];
  private eventsClosed = false;
  private removeSelf: () => void = () => {};
  private pendingDialog: { dialog: import('playwright').Dialog; timer: NodeJS.Timeout } | undefined;
  /**
   * Handler references for the four listeners setupEventListeners() attaches
   * (hygiene D1): removed by name in close(), NOT via page.removeAllListeners()
   * - that strips Playwright's own internally-attached page listeners too,
   * which raced context-level route handlers into an unhandled
   * "route.abort: ...has been closed" rejection during teardown (caught by
   * the Obscura CDP suite, which shares this same PlaywrightPage).
   */
  private onPageClose: () => void = () => {};
  private onPageDialog: (dialog: import('playwright').Dialog) => void = () => {};
  private onPageLoad: () => void = () => {};
  private onPageConsole: (msg: import('playwright').ConsoleMessage) => void = () => {};
  private onPageError: (error: unknown) => void = () => {};
  private onPageCrashed: () => void = () => {};

  /** Registered by the owning session so close() removes it from the map. */
  registerRemoval(remove: () => void): void {
    this.removeSelf = remove;
    if (this.page.isClosed()) this.removeSelf();
  }

  /** The raw Playwright page backing this engine page (request-event routing). */
  backingPage(): Page {
    return this.page;
  }

  /**
   * Enqueue an event originating OUTSIDE this page (the egress handler's
   * request lifecycle events, routed here by the session). Stamps nothing:
   * the caller provides sessionId/pageId.
   */
  emitExternalEvent(event: EngineEvent): void {
    this.enqueueEvent(event);
  }

  constructor(
    id: string,
    page: Page,
    engine: PlaywrightChromiumEngine,
    snapshotTimeoutMs?: number,
    private readonly navigationFailures?: RequestEventSink['navigationFailures'],
    private readonly navigationPreflight?: RequestPolicy
  ) {
    this.id = id;
    this.page = page;
    this.eventsClosed = page.isClosed();
    this.engine = engine;
    this.snapshotTimeoutMs = snapshotTimeoutMs ?? engine.snapshotTimeoutMs;
    this.page.on('framenavigated', this.onFrameNavigated);

    // Setup event listeners
    this.setupEventListeners();
  }

  private setupEventListeners(): void {
    // The browser can close pages without PlaywrightPage.close() running
    // (engine.close()); Playwright's own close event ends the iterator.
    this.onPageClose = () => {
      this.coordinateController?.close();
      // Use the same cleanup as an explicit close: remove only our named
      // handlers, release refs, and end the stream even for self-closing popups.
      void this.close().catch(() => {});
    };
    this.page.on('close', this.onPageClose);

    // F10: a renderer crash reaches subscribers as the declared-but-never-
    // emitted page.crashed event; the service records it in the replay.
    this.onPageCrashed = () => {
      this.enqueueEvent({
        type: 'page.crashed',
        timestamp: new Date().toISOString(),
        sessionId: 'unknown',
        pageId: this.id,
      });
    };
    this.page.on('crash', this.onPageCrashed);

    this.onPageDialog = (dialog) => {
      // Hold the dialog so an agent can accept or dismiss it; settle it
      // automatically after the grace (beforeunload auto-accepts because
      // dismissing cancels the navigation).
      const isBeforeUnload = dialog.type() === 'beforeunload';
      const timer = setTimeout(() => {
        void (isBeforeUnload ? dialog.accept().catch(() => {}) : dialog.dismiss().catch(() => {}));
        this.pendingDialog = undefined;
        this.enqueueEvent({
          type: 'dialog.closed',
          timestamp: new Date().toISOString(),
          sessionId: 'unknown',
          pageId: this.id,
          data: { reason: 'auto', dialogType: dialog.type(), message: dialog.message() },
        });
      }, this.engine.dialogGraceMs);

      this.pendingDialog = { dialog, timer };
      this.enqueueEvent({
        type: 'dialog.opened',
        timestamp: new Date().toISOString(),
        sessionId: 'unknown',
        pageId: this.id,
        data: {
          dialogType: dialog.type(),
          message: dialog.message(),
          defaultPrompt: dialog.defaultValue(),
        },
      });
    };
    this.page.on('dialog', this.onPageDialog);

    this.onPageLoad = () => {
      this.enqueueEvent({
        type: 'page.loaded',
        timestamp: new Date().toISOString(),
        sessionId: 'unknown', // Stamped by the service
        pageId: this.id,
      });
    };
    this.page.on('load', this.onPageLoad);

    this.onPageConsole = (msg) => {
      this.enqueueEvent({
        type: msg.type() as never,
        timestamp: new Date().toISOString(),
        sessionId: 'unknown',
        pageId: this.id,
        data: { text: msg.text() },
      });
    };
    this.page.on('console', this.onPageConsole);
    // Uncaught page exceptions are failure facts agents cannot see any other
    // way. Page-derived text: marked untrusted, redacted at the service
    // boundary before storage (N1 G1/G3).
    this.onPageError = (error) => {
      this.enqueueEvent({
        type: 'page.error',
        timestamp: new Date().toISOString(),
        sessionId: 'unknown',
        pageId: this.id,
        untrustedContent: true,
        data: { text: error instanceof Error ? error.message : String(error) },
      });
    };
    this.page.on('pageerror', this.onPageError);
  }

  /** Enqueue an event and wake any iterator waiting for one. */
  private enqueueEvent(event: EngineEvent): void {
    this.eventQueue.push(event);
    const waiters = this.eventWaiters;
    this.eventWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  /** One browser-owned identity map shared by observation and native capture. */
  /** Lazily mint (or reuse) the form-identity state for a child frame.
   * A dead context (frame navigated/detached) is dropped so the next call
   * re-mints; callers degrade to scan-only attributes on failure.
   */
  /** Root-accepting wrapper: the main page uses the shared main state;
   * child frames get their own lazily minted state.
   */
  private async ensureFormIdentityStateFor(
    root: import('playwright').Page | import('playwright').Frame
  ): Promise<JSHandle<FormIdentityState>> {
    if (root === this.page) return this.ensureFormIdentityState();
    return this.ensureFrameIdentityState(root as import('playwright').Frame);
  }

  private async ensureFrameIdentityState(
    frame: import('playwright').Frame
  ): Promise<JSHandle<FormIdentityState>> {
    const existing = this.frameIdentityStates.get(frame);
    if (existing !== undefined && !frame.isDetached()) return existing;
    // The minting PROMISE is cached (mirroring formIdentityInitialization):
    // a concurrent act/observe pair shares one mint instead of dueling
    // states whose divergent tokens would surface as spurious
    // STALE_TARGET.
    const pending = this.frameIdentityInitializations.get(frame);
    if (pending !== undefined) return pending;
    const stale = this.frameIdentityStates.get(frame);
    if (stale !== undefined) {
      await stale.dispose().catch(() => {});
      this.frameIdentityStates.delete(frame);
    }
    const generation = this.formIdentityGeneration;
    const mint = frame
      .evaluateHandle(formIdentityStateInit, randomUUID())
      .then(async (state) => {
        if (generation !== this.formIdentityGeneration || frame.isDetached()) {
          await state.dispose().catch(() => {});
          throw new Error('Frame context changed');
        }
        this.frameIdentityStates.set(frame, state);
        return state;
      })
      .finally(() => {
        if (this.frameIdentityInitializations.get(frame) === mint)
          this.frameIdentityInitializations.delete(frame);
      });
    this.frameIdentityInitializations.set(frame, mint);
    return mint;
  }

  private async ensureFormIdentityState(): Promise<JSHandle<FormIdentityState>> {
    if (!this.formIdentityState) {
      if (!this.formIdentityInitialization) {
        const generation = this.formIdentityGeneration;
        const pending = this.page
          .evaluateHandle((id): FormIdentityState => {
            const doc = (globalThis as unknown as { document: NativeCaptureDocument }).document;
            return {
              nodes: new WeakMap(),
              next: 0,
              document: id,
              root: doc.documentElement,
              ownerDocument: doc,
              token(node: object) {
                let value = this.nodes.get(node);
                if (!value) {
                  value = `${this.document}:${++this.next}`;
                  this.nodes.set(node, value);
                }
                return value;
              },
            };
          }, randomUUID())
          .then(async (state) => {
            if (generation !== this.formIdentityGeneration) {
              await state.dispose().catch(() => {});
              throw new Error('Document changed');
            }
            this.formIdentityState = state;
            return state;
          });
        this.formIdentityInitialization = pending;
        void pending
          .finally(() => {
            if (this.formIdentityInitialization === pending)
              this.formIdentityInitialization = undefined;
          })
          .catch(() => {});
      }
      await this.formIdentityInitialization;
    }
    const state = this.formIdentityState;
    if (!state) throw new Error('Document changed');
    await state.evaluate((state, id) => {
      const doc = (globalThis as unknown as { document: NativeCaptureDocument }).document;
      if (state.ownerDocument !== doc || state.root !== doc.documentElement) {
        state.nodes = new WeakMap();
        state.next = 0;
        state.document = id;
        state.root = doc.documentElement;
        state.ownerDocument = doc;
        state.popups = new WeakMap();
      }
    }, randomUUID());
    return state;
  }

  async captureNativeForm(options?: { signal?: AbortSignal }): Promise<NativeFormEvidence> {
    try {
      if (options?.signal?.aborted) throw new Error();
      const state = await this.ensureFormIdentityState();
      if (options?.signal?.aborted) throw new Error();
      const evidence = await this.page.evaluate(captureNativeFormEvidence, {
        state,
        limits: NATIVE_FORM_EVIDENCE_LIMITS,
      });
      if (options?.signal?.aborted) throw new Error();
      const snapshot = parseNativeFormEvidence(evidence);
      if (options?.signal?.aborted) throw new Error();
      return snapshot;
    } catch {
      throw new EngineError('ENGINE_UNSUPPORTED', 'Native form evidence unavailable');
    }
  }

  async readDocument(): Promise<Pick<RawPageState, 'url' | 'title' | 'content'>> {
    // These native reads retain HTML serialization and error behavior without
    // rebuilding ref bindings. They do not claim an atomic document snapshot.
    const reads = new ObservationReads(Math.max(15000, this.snapshotTimeoutMs * 2));
    const [content, title] = await Promise.all([
      reads.read('html', () => this.page.content()),
      reads.read('metadata', () => this.page.title()),
    ]);
    return { url: this.page.url(), title, content };
  }

  async getUrl(): Promise<string> {
    if (this.page.isClosed()) throw new EngineError('PAGE_NOT_FOUND', 'Page is closed');
    return this.page.url();
  }

  getCachedUrl(): string | undefined {
    return this.page.isClosed() ? undefined : this.page.url();
  }

  async getTitle(): Promise<string | undefined> {
    if (this.page.isClosed()) return undefined;
    return this.page.title().catch(() => undefined);
  }

  async navigate(request: NavigationRequest): Promise<NavigationResult> {
    if (this.coordinateController?.busy)
      throw new EngineError('SESSION_BUSY', 'Another input owns this page', false);
    this.ordinaryInput++;
    try {
      return await this.navigateInternal(request);
    } finally {
      this.ordinaryInput--;
    }
  }
  private async navigateInternal(request: NavigationRequest): Promise<NavigationResult> {
    // A concurrent direct navigation makes an action's temporal evidence ambiguous.
    this.actionNavigationEpoch = {};
    this.navigationDispatches += 1;
    try {
      return await this.performNavigation(request);
    } catch (error) {
      const failure = normalizeNavigationFailure(error);
      throw new EngineError(failure.code, failure.message, failure.retryable, failure.details);
    } finally {
      this.navigationDispatches -= 1;
    }
  }

  /** An attached session has no routed requests: only what the agent asks to load is checked. */
  private async checkAttachedDestination(url: URL): Promise<void> {
    if (this.navigationPreflight === undefined) return;
    await checkDestination(this.navigationPreflight, {
      hostname: url.hostname,
      url: url.toString(),
    });
  }

  private async performNavigation(request: NavigationRequest): Promise<NavigationResult> {
    // Every dispatched navigation invalidates refs, including a rejected goto.
    this.bumpRevision();
    if (this.navigationPreflight !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(request.url);
      } catch {
        throw new EngineError('POLICY_DENIED', 'Navigation target must be HTTP or HTTPS.', false, {
          reason: 'egress_policy',
        });
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new EngineError('POLICY_DENIED', 'Navigation target must be HTTP or HTTPS.', false, {
          reason: 'egress_policy',
        });
      }
      await this.checkAttachedDestination(parsed);
    }
    const waitUntil = request.waitUntil || 'load';
    // A refused connection rejects `goto` and leaves no response, so the request is noted here.
    let refused: import('playwright').Request | undefined;
    const noteRefusal = (failed: import('playwright').Request) => {
      if (this.navigationFailures?.has(failed) && isMainNavigation(failed, this.page))
        refused = failed;
    };
    this.page.on('requestfailed', noteRefusal);
    const response = await this.page
      .goto(request.url, { waitUntil: waitUntil as 'load' | 'domcontentloaded' | 'networkidle' })
      .catch((error) => {
        if (refused === undefined) throw error;
        return null;
      })
      .finally(() => this.page.off('requestfailed', noteRefusal));
    // A trusted receipt is correlated to this response, never an origin header.
    const routedRequest = response?.request() ?? refused;
    const failure = routedRequest ? this.navigationFailures?.get(routedRequest) : undefined;
    if (routedRequest) this.navigationFailures?.delete(routedRequest);
    if (failure?.kind === 'failed') {
      throw new EngineError('INTERNAL', 'Navigation failed', false, { reason: failure.reason });
    }
    if (failure) {
      return {
        status: 'blocked',
        url: request.url,
        redirectChain: [],
        reason: failure.reason,
        ...(failure.scope !== undefined ? { scope: failure.scope } : {}),
        ...(failure.rule !== undefined ? { rule: failure.rule } : {}),
      };
    }

    // A resolved goto is not proof that target content loaded. Chromium can
    // commit its internal error document without rejecting the navigation.
    // Do not label this as a policy wall or expose its potentially private URL.
    const url = this.page.url();
    if (/^(?:chrome-error:|edge-error:|about:(?:neterror|certerror)(?:[?#]|$))/i.test(url)) {
      throw new EngineError('INTERNAL', 'Browser navigation produced an error document', false, {
        reason: 'browser_error_document',
      });
    }

    return {
      status: 'success',
      url,
      redirectChain: [],
    };
  }

  private bumpRevision(): void {
    this.revision += 1;
    this.releaseRefs();
  }

  private releaseRefs(): void {
    for (const { handle } of this.bindings.values()) {
      // Disposal is best effort after document/context teardown.
      void handle.dispose().catch(() => {});
    }
    this.bindings.clear();
    this.refStore.clear();
  }

  async observe(request: ObservationRequest): Promise<RawPageState> {
    const reads = new ObservationReads(Math.max(15000, this.snapshotTimeoutMs * 2));
    try {
      return await this.observeOnce(request, reads);
    } catch (error) {
      this.bumpRevision();
      if (error instanceof EngineError && error.details?.reason === 'read_timeout')
        this.resetFormIdentity();
      if (error instanceof EngineError) throw error;
      // A context replaced by navigation/human verification is a read failure,
      // not evidence of total engine death. Never reload or close sibling tabs.
      if (error instanceof Error && /execution context|frame.*detached/i.test(error.message)) {
        throw new EngineError(
          'STALE_TARGET',
          'Observation context changed; observe again before acting.',
          true,
          {
            operation: 'observe',
            stage: 'capture',
            reason: 'context_changed',
            correlationId: reads.correlationId,
          }
        );
      }
      throw error;
    }
  }

  private async observeOnce(
    request: ObservationRequest,
    reads: ObservationReads
  ): Promise<RawPageState> {
    const initialUrl = this.page.url();
    const initialTitle = await reads.read('metadata', () => this.page.title());
    const mode = request.mode || 'interactive';
    const snapshotBudget = new SnapshotBudget(this.snapshotTimeoutMs);
    let documentSnapshot: string | undefined;

    // Get accessibility tree if requested
    let elements: StoredElement[] = [];
    // Snapshot block numbering for scope projection: 0 = main frame; each
    // merged child-frame block increments. Shared by the frame-merge loop
    // and the include scans so both stamp from one numbering.
    let blockCounter = 0;
    const blockOfFrame = new Map<import('playwright').Page | import('playwright').Frame, number>();
    // Set only when the whole-body ariaSnapshot budget was actually spent
    // and exceeded (never merely because mode skipped this branch) - a
    // caller-visible signal that `elements` came from getContentElements()'s
    // DOM fallback (best-effort names and roles, reduced semantic coverage)
    // rather than the real accessibility tree.
    let ariaSnapshotDegraded = false;

    // True when the ariaSnapshot itself succeeded (no timeout). Distinguishes an
    // empty-but-successful snapshot (JS SPA not mounted -> empty-snapshot-nonempty-dom)
    // from a timed-out one (aria-snapshot-timeout, handled via getContentElements).
    let ariaSnapshotSucceeded = false;

    const mainFrame = this.page.mainFrame();
    const frameCoverage: RawFrameCoverage[] = [];
    const uncommittedFrames = new Set<import('playwright').Frame>();
    // TD-BROWSER-17 ask 2 (review F4): frames traversal skipped for budget,
    // depth or timeout reasons were NOT "tried and empty" — probing their
    // DOM below would conflate envelope starvation with unobservability.
    // They read as unknown, never as content-bearing or placeholder.
    const unprobeableFrames = new Set<import('playwright').Frame>();
    // TD-BROWSER-17 ask 2: per-frame element contributions, so the nested-
    // content marker can tell "frame folded its content" from "frame holds
    // content observation never surfaced".
    const frameContributions = new Map<import('playwright').Frame, number>();
    // TD-BROWSER-17 frame-qualified refs: elements observed in a child frame
    // mint `f<index>_e<revision>_<ordinal>`, where <index> is the frame's
    // position in the engine's frame list (main frame = 0, never prefixed —
    // top-document refs stay unprefixed `e<revision>_<ordinal>` so
    // single-frame snapshots stay byte-identical to the pre-frame grammar).
    // The per-element map lets the post-binding renumbering re-stamp the
    // same qualifier on the next revision; the per-frame cache keeps the
    // index computation to one lookup per frame per observation.
    const frameRefPrefix = new Map<import('playwright').Frame, string>();
    const refPrefixOf = new WeakMap<StoredElement, string>();
    const prefixFor = (frame: import('playwright').Frame): string => {
      const cached = frameRefPrefix.get(frame);
      if (cached !== undefined) return cached;
      const index = this.page.frames().indexOf(frame);
      // A frame detached mid-observation has no index; it degrades to the
      // shared (unprefixed) namespace rather than mint an unparseable
      // qualifier — its reads already fail closed into the coverage block.
      const prefix = index >= 0 ? `f${index}_` : '';
      frameRefPrefix.set(frame, prefix);
      return prefix;
    };
    // Bounded frame identity: URL origin+path when meaningful, else the
    // frame's name, else its traversal ordinal.
    const frameIdentity = (frame: import('playwright').Frame, ordinal: number): string => {
      // Bounded to the published schema's 512-char cap; hostile URLs are legal.
      const bound = (value: string): string => value.slice(0, 512);
      const url = frame.url();
      if (url && url !== 'about:blank') {
        try {
          const parsed = new URL(url);
          return bound(parsed.origin + parsed.pathname);
        } catch {
          // Malformed URL — fall through to the name/ordinal identity.
        }
      }
      return bound(frame.name() || `frame-${ordinal}`);
    };

    if (mode === 'interactive' || mode === 'accessibility' || mode === 'content') {
      // Only timeouts can recover. Transport/context errors are not evidence.
      const yaml = await snapshotBudget.capture(this.page.locator('body'));
      documentSnapshot = snapshotDigest(yaml);
      if (yaml !== undefined) {
        ariaSnapshotSucceeded = true;
        elements = this.parseAriaSnapshot(yaml, this.revision);
        // Bounded child-frame traversal (T6): the main-frame snapshot renders
        // child frames as bare [iframe] nodes without descending. Each child
        // frame's own snapshot is merged so embedded-application content is
        // observed and bindable; depth is capped and capture shares the
        // snapshot time envelope (main frame first).
        const depthOf = (frame: import('playwright').Frame): number => {
          let depth = 0;
          let cursor = frame.parentFrame();
          while (cursor !== null && depth <= MAX_FRAME_DEPTH) {
            depth += 1;
            cursor = cursor.parentFrame();
          }
          return depth;
        };
        let refOffset = elements.length;
        let frameOrdinal = 0;
        const childFrames = this.page.frames().filter((frame) => frame !== mainFrame);
        const framesLeft = childFrames.length;
        for (const [frameIndex, frame] of childFrames.entries()) {
          frameOrdinal += 1;
          const identity = frameIdentity(frame, frameOrdinal);
          // An uncommitted verification/ad frame has no document to enrich.
          // Do not spend the whole snapshot budget waiting for its body, then
          // repeat the same wait in each enrichment pass. Coverage remains explicit.
          if (frame.url() === '' || frame.url() === 'about:blank') {
            const bodyCount = await reads
              .read('frame_readiness', () => frame.locator('body').count(), 100)
              .catch(() => 0);
            if (bodyCount === 0) {
              uncommittedFrames.add(frame);
              frameCoverage.push({
                frame: identity,
                status: 'loading',
                reason: 'no readable committed document',
              });
              continue;
            }
          }
          const depth = depthOf(frame);
          if (depth > MAX_FRAME_DEPTH) {
            frameCoverage.push({ frame: identity, status: 'depth_exceeded' });
            unprobeableFrames.add(frame);
            continue;
          }
          // Per-frame slice: the remaining envelope re-split evenly across
          // the frames still to capture — an even split recomputed per turn,
          // which back-loads later document-order frames (they receive
          // whatever the earlier ones left). Total time stays bounded by
          // the envelope; a slice too small to produce a snapshot reads as
          // budget_exceeded — the coverage block names the frame either way.
          const slice = frameSliceMs(snapshotBudget.remaining(), framesLeft - frameIndex);
          if (snapshotBudget.exhausted || slice <= 0) {
            frameCoverage.push({ frame: identity, status: 'budget_exceeded' });
            unprobeableFrames.add(frame);
            continue;
          }
          let frameYaml: string | undefined;
          try {
            frameYaml = await snapshotBudget.capture(frame.locator('body'), slice);
          } catch {
            // A frame detaching mid-traversal must not reject the whole
            // observation; it reads as an uninspectable frame.
            frameCoverage.push({ frame: identity, status: 'unavailable', reason: 'detached' });
            unprobeableFrames.add(frame);
            continue;
          }
          if (frameYaml === undefined) {
            // An empty frame URL means the navigation never committed: the
            // frame is still LOADING, not timed out — an agent should retry
            // rather than read the shell as complete coverage.
            const status = frame.url() === '' ? 'loading' : 'timeout';
            frameCoverage.push({ frame: identity, status });
            // Review F3: a still-loading or timed-out frame is not a
            // provably empty placeholder — it must read as unknown to the
            // nested-content classifier, never satisfy branch 2.
            (status === 'loading' ? uncommittedFrames : unprobeableFrames).add(frame);
            continue;
          }
          const parsed = this.parseAriaSnapshot(
            frameYaml,
            this.revision,
            refOffset,
            // Frame content is a separate snapshot block: depth restarts and
            // the merged list position does not imply main-tree nesting.
            blockCounter + 1,
            prefixFor(frame)
          );
          if (parsed.length > 0) {
            blockCounter += 1;
            blockOfFrame.set(frame, blockCounter);
          }
          const framePrefix = frameRefPrefix.get(frame) ?? '';
          for (const element of parsed) {
            this.frameOfElement.set(element, frame);
            refPrefixOf.set(element, framePrefix);
          }
          frameContributions.set(frame, parsed.length);
          refOffset += parsed.length;
          elements.push(...parsed);
          // A frame with no committed document (empty/about:blank URL) and
          // no merged content is mid-navigation — name it so an agent
          // retries rather than reading the shell as complete coverage of
          // a mounting application. URL alone cannot distinguish a held
          // navigation from a src-less/srcdoc frame (both report
          // about:blank forever): the reason says so instead of overclaiming.
          if (parsed.length === 0 && (frame.url() === '' || frame.url() === 'about:blank')) {
            frameCoverage.push({
              frame: identity,
              status: 'loading' as const,
              reason:
                'no committed document — navigation in flight, or a static src-less/srcdoc frame',
            });
          }
        }
      } else {
        ariaSnapshotDegraded = true;
        elements = await this.getContentElements(reads);
        // The main frame consumed the envelope: every child frame is de
        // facto uninspectable — list them rather than omitting them.
        let degradedOrdinal = 0;
        for (const frame of this.page.frames()) {
          if (frame === mainFrame) continue;
          degradedOrdinal += 1;
          frameCoverage.push({
            frame: frameIdentity(frame, degradedOrdinal),
            status: 'budget_exceeded',
          });
        }
      }
    }

    // The ARIA snapshot never sees hidden <input type=file> elements, yet
    // upload can attach to them through a bound ref - so include:["fileInputs"]
    // scans the DOM for every file input, hidden ones included, and appends
    // bindable elements after the accessibility-derived set.
    try {
      // Round-13/F2: include bookkeeping is committed WITH the counts at
      // the end of a successful observe (atomic pair) — a throw mid-scan
      // must not advance one half and corrupt the next comparison.
      const scanRoots: Array<import('playwright').Page | import('playwright').Frame> = [
        this.page,
        ...this.page
          .frames()
          .filter((frame) => frame !== mainFrame && !uncommittedFrames.has(frame)),
      ];
      // Native disclosures (always on, like the snapshot itself): each rendered first summary
      // becomes role "html-summary" with its accessible name and expanded state. A closed
      // details does not render its content, so a nested summary appears once its parent opens.
      // Only roots the snapshot actually captured are scanned: a frame still loading (or never
      // snapshotted) has no document to read, and evaluating in it would wait on its context.
      const summaryRoots = scanRoots.filter(
        (root) => root === this.page || blockOfFrame.has(root as import('playwright').Frame)
      );
      const formControlsRequested = request.include?.includes('formControls') === true;
      for (const root of summaryRoots) {
        const block = root === this.page ? undefined : blockOfFrame.get(root);
        const refPrefix = root === this.page ? '' : prefixFor(root as import('playwright').Frame);
        // The main frame is labelled 'main' (as the formControls scan does), never by URL, so a
        // coverage entry about it cannot be mistaken for a child frame at the same address.
        const identity =
          root === this.page
            ? 'main'
            : frameIdentity(root as import('playwright').Frame, scanRoots.indexOf(root));
        let found: SummaryInfo[];
        try {
          // Chromium main frame: the browser's own accessibility tree (exact names, roles and
          // state; unaffected by page scripts). Elsewhere: the page function, whose output is
          // untrusted page data and is validated in Node. A failure never fails the observation:
          // it degrades to a disclosed coverage entry.
          const viaBrowser =
            root === this.page
              ? await reads.read('disclosures', () => this.disclosuresFromBrowser(), 500)
              : undefined;
          if (viaBrowser !== undefined) found = viaBrowser;
          else {
            const raw: unknown = await reads.read(
              'disclosures',
              () => root.locator(SUMMARY_LOCATOR).evaluateAll(summaryInfoPageFunction),
              500
            );
            const count = await reads.read(
              'disclosures',
              () => root.locator(SUMMARY_LOCATOR).count(),
              500
            );
            const checked = validateSummaryInfos(raw, count);
            found = checked.valid;
            if (checked.dropped > 0)
              frameCoverage.push({
                frame: identity,
                status: 'unavailable',
                reason: `disclosure scan returned ${checked.dropped} invalid rows`,
              });
          }
        } catch {
          frameCoverage.push({
            frame: identity,
            status: 'unavailable',
            reason: 'disclosure scan failed',
          });
          continue;
        }
        const selected = selectDisclosureRows(found, formControlsRequested);
        if (selected.capReason) {
          frameCoverage.push({
            frame: identity,
            status: 'budget_exceeded',
            reason: selected.capReason,
          });
        }
        for (const info of selected.rows) {
          elements.push({
            ref: `${refPrefix}e${this.revision}_${elements.length}`,
            role: 'html-summary',
            name: info.name,
            visible: true,
            enabled: true,
            expanded: info.expanded,
            summaryIndex: info.index,
            ...(info.hasPopup ? { menuSummary: true } : {}),
            ...(block !== undefined ? { block } : {}),
            attributes: { tag: 'summary' },
          });
          const merged = elements.at(-1);
          if (merged !== undefined) {
            if (root !== this.page) this.frameOfElement.set(merged, root);
            refPrefixOf.set(merged, refPrefix);
          }
        }
      }
      if (request.include?.includes('fileInputs') === true) {
        for (const root of scanRoots) {
          const block = root === this.page ? undefined : blockOfFrame.get(root);
          const refPrefix = root === this.page ? '' : prefixFor(root as import('playwright').Frame);
          for (const info of await reads.read(
            'file_inputs',
            () => this.describeFileInputs(root),
            root === this.page ? 15000 : 500
          )) {
            elements.push({
              ref: `${refPrefix}e${this.revision}_${elements.length}`,
              role: 'fileinput',
              ...(info.name !== undefined ? { name: info.name } : {}),
              visible: info.visible,
              enabled: true,
              minted: true,
              fileInputIndex: info.index,
              ...(block !== undefined ? { block } : {}),
              attributes: {
                ...(info.id !== undefined ? { id: info.id } : {}),
                ...(info.accept !== undefined ? { accept: info.accept } : {}),
                ...(info.multiple ? { multiple: 'true' } : {}),
              },
            });
            const merged = elements.at(-1);
            if (merged !== undefined) {
              if (root !== this.page) this.frameOfElement.set(merged, root);
              refPrefixOf.set(merged, refPrefix);
            }
          }
        }
      }

      // The ARIA snapshot only emits role-carrying elements, so interactive
      // controls built as role-less div/span widgets (automation-attributed
      // dropdown triggers, click-handler tiles) are invisible to observations.
      // include:["formControls"] scans the DOM for those and mints bindable
      // refs; the :not([role]) candidate filter keeps elements the snapshot
      // covered from being minted twice.
      if (request.include?.includes('formControls') === true) {
        // Two-pass, cross-root G1 design (round-3/F6): duplication counts
        // are page-wide, so names are collected from EVERY root before any
        // context is derived.
        // Round-5/F5: a frame detaching between the two passes must degrade
        // that root to "unavailable" (like the frame-snapshot loop), not
        // reject the whole observation after main-frame work succeeded.
        // Round-6/F1 + round-7/F4 + round-9/F5: no silent fallback, ONE
        // parameterized wrapper for both passes (no copy-paste drift),
        // main-frame errors propagate, failed frame roots disclose their
        // identity exactly once via frameCoverage.
        // Round-8/F4: one frame failure produces ONE coverage entry.
        // Round-9/F6: identities are precomputed ONCE into a map — no
        // mutable ordinal shared between the two loops to drift.
        const failedScanIdentities = new Set<string>();
        const pageWideNameCounts: Record<string, number> = {};
        const perRootCounts = new Map<
          import('playwright').Page | import('playwright').Frame,
          Record<string, number>
        >();
        const scanIdentities = new Map<
          import('playwright').Page | import('playwright').Frame,
          string
        >();
        // Round-10/F2: scanRoots[0] is the page, so entries index i (>=1)
        // is already the 1-based frame ordinal — matching frameOrdinal
        // everywhere else. i+1 double-numbered anonymous frames.
        for (const [i, root] of scanRoots.entries()) {
          scanIdentities.set(
            root,
            root === this.page ? 'main' : frameIdentity(root as import('playwright').Frame, i)
          );
        }
        const scanIdentity = (root: import('playwright').Page | import('playwright').Frame) =>
          scanIdentities.get(root) ?? 'unknown';
        // Round-13/F1: scanSafely records per-identity success so the
        // recovery filter (below) only clears a pass-one failure when
        // pass-two genuinely succeeded — a double-failed frame keeps its
        // disclosure instead of silently contributing nothing.
        // Round-14/F1: success is tracked PER PASS — a frame that
        // succeeded in pass one but detached before pass two keeps its
        // failure disclosure (the shared set silently dropped it).
        const scanSafely = async <T>(
          root: import('playwright').Page | import('playwright').Frame,
          scan: () => Promise<T[]>,
          fallback: T[],
          _pass: 1 | 2
        ): Promise<T[]> => {
          try {
            const result = await reads.read(
              'frame_enrichment',
              scan,
              root === this.page ? 15000 : 500
            );
            return result;
          } catch (error) {
            if (root === this.page) throw error;
            const identity = scanIdentity(root);
            if (!failedScanIdentities.has(identity)) {
              failedScanIdentities.add(identity);
              frameCoverage.push({
                frame: identity,
                status: 'unavailable',
                reason: 'form-controls scan failed',
              });
            }
            return fallback;
          }
        };
        for (const root of scanRoots) {
          const own: Record<string, number> = {};
          for (const name of await scanSafely(
            root,
            () => this.describeFormControlNames(root),
            [],
            1
          )) {
            own[name] = (own[name] ?? 0) + 1;
            pageWideNameCounts[name] = (pageWideNameCounts[name] ?? 0) + 1;
          }
          perRootCounts.set(root, own);
        }
        // Round-12/F4: a frame whose pass-one names scan failed but whose
        // pass-two describe succeeds must not keep a stale 'unavailable'
        // entry — the controls ARE present in this same response.

        for (const root of scanRoots) {
          const block = root === this.page ? undefined : blockOfFrame.get(root);
          const refPrefix = root === this.page ? '' : prefixFor(root as import('playwright').Frame);
          for (const info of await scanSafely(
            root,
            () =>
              this.describeFormControls(root, pageWideNameCounts, perRootCounts.get(root) ?? {}),
            [] as FormControlInfo[],
            2
          )) {
            elements.push({
              ref: `${refPrefix}e${this.revision}_${elements.length}`,
              role: 'control',
              ...(info.name !== undefined ? { name: info.name } : {}),
              ...(info.context !== undefined ? { context: info.context } : {}),
              visible: info.visible,
              enabled: true,
              minted: true,
              formControlIndex: info.index,
              ...(block !== undefined ? { block } : {}),
              attributes: {
                tag: info.tag,
                ...(info.id !== undefined ? { id: info.id } : {}),
                ...(info.automationId !== undefined
                  ? { 'data-automation-id': info.automationId }
                  : {}),
              },
            });
            const merged = elements.at(-1);
            if (merged !== undefined) {
              if (root !== this.page) this.frameOfElement.set(merged, root);
              refPrefixOf.set(merged, refPrefix);
            }
          }
        }
        // Round-16/F4: the identity-string recovery filter is REMOVED —
        // two frames can share an identity (same origin+path), and clearing
        // one frame's genuine failure because the OTHER succeeded is a
        // silent coverage loss. A possibly-stale 'unavailable' entry is the
        // honest residue; the agent re-observes and the entry clears on the
        // next successful pass (scanSafely only pushes once per identity
        // per observe, and frameCoverage is rebuilt per observation).
      }
    } catch (error) {
      // An enrichment failure occurs before the ref-binding transaction adopts
      // fallback handles. Release discovery-owned handles on this path too.
      for (const element of elements) {
        await this.fallbackNodes
          .get(element)
          ?.handle.dispose()
          .catch(() => {});
        this.fallbackNodes.delete(element);
      }
      throw error;
    }

    // Rebuild the ref store from this observation: refs are deterministic
    // within a revision (document order), so the same element maps to the
    // same ref until the page mutates.
    const previous = this.bindings;
    // Changed-detection (rounds 6-12): counts compare LIKE FOR LIKE.
    // - Base (aria-snapshot) counts exclude enrichment rows entirely, so
    //   toggling include:["formControls"] between calls never bumps the
    //   revision via the base comparison.
    // - A kind's minted count is compared ONLY when that include token was
    //   present in BOTH the prior and current observation (priorInclude is
    //   snapshotted before lastObservationInclude is overwritten); when the
    //   same include set observes again, enrichment rows appearing or
    //   disappearing IS a page change (lazy-mounted menus) and must bump.
    // - Enrichment rows are identified by their mint index, never the role
    //   string (a genuine aria role="control" element is base content).
    const isEnrichment = (row: {
      role: string;
      formControlIndex?: number;
      fileInputIndex?: number;
    }): boolean =>
      row.formControlIndex !== undefined ||
      row.fileInputIndex !== undefined ||
      (row as { menuSummary?: boolean }).menuSummary === true;
    const countEnrichment = (
      rows: Array<{ role: string; formControlIndex?: number; fileInputIndex?: number }>,
      kind: 'formControl' | 'fileInput'
    ): number =>
      rows.filter((row) =>
        kind === 'formControl'
          ? row.formControlIndex !== undefined
          : row.fileInputIndex !== undefined
      ).length;
    const baseCount = (
      rows: Array<{ role: string; formControlIndex?: number; fileInputIndex?: number }>
    ): number => rows.filter((row) => !isEnrichment(row)).length;
    const previousCount = this.lastBaseElementCount ?? 0;
    const includeHas = (
      list: ObservationRequest['include'],
      token: 'formControls' | 'fileInputs'
    ): boolean => list?.includes(token) === true;
    // Round-13/F2 correction: include bookkeeping is committed only at the
    // END of a successful observe, so lastObservationInclude at comparison
    // time IS the prior observation's include — a separate prior field
    // double-lagged by one observation (the invariant suite caught this).
    const priorInclude = this.lastObservationInclude;
    const sameFormControls =
      includeHas(priorInclude, 'formControls') === includeHas(request.include, 'formControls');
    const sameFileInputs =
      includeHas(priorInclude, 'fileInputs') === includeHas(request.include, 'fileInputs');
    let enrichmentChanged = false;
    if (sameFormControls && this.lastFormControlCount !== undefined) {
      enrichmentChanged = this.lastFormControlCount !== countEnrichment(elements, 'formControl');
    }
    if (sameFileInputs && this.lastFileInputCount !== undefined) {
      enrichmentChanged =
        enrichmentChanged || this.lastFileInputCount !== countEnrichment(elements, 'fileInput');
    }
    this.lastBaseElementCount = baseCount(elements);
    this.lastFormControlCount = countEnrichment(elements, 'formControl');
    this.lastFileInputCount = countEnrichment(elements, 'fileInput');
    this.lastObservationInclude = request.include;
    this.bindings = new Map();
    this.refStore.clear();
    let changed =
      (previousCount > 0 && previousCount !== this.lastBaseElementCount) || enrichmentChanged;
    // (role, name) ordinals are PER FRAME: the same label in two frames is
    // two distinct bindable elements, each resolving inside its own frame.
    const ordinals = new Map<object, Map<string, number>>();
    const ordinalFor = (frameKey: object, key: string): number => {
      let per = ordinals.get(frameKey);
      if (per === undefined) {
        per = new Map();
        ordinals.set(frameKey, per);
      }
      const ordinal = per.get(key) ?? 0;
      per.set(key, ordinal + 1);
      return ordinal;
    };
    // Elements bound to a real node this pass, deferred here instead of
    // enriched inline: isVisible()/isEnabled() are independent per-element
    // reads (each was previously one sequential await), and on a
    // large/complex page (200+ elements) that serialized cost was the likely
    // cause of outright request timeouts, distinct from the ariaSnapshot
    // budget above. Binding runs with bounded concurrency (F2) and this trailing
    // enrichment fully in parallel; per-element step order is unchanged.
    // Resolve each role/name group once. Hundreds of identical feed links must
    // not each rescan the entire DOM. Ordinals still select the original node;
    // actions retain their bound handle and semantic staleness gate.
    const roleGroups = new Map<object, Map<string, Promise<ElementHandle[]>>>();
    const bindingCandidates = new Set<ElementHandle>();
    const roleHandles = (
      root: import('playwright').Page | import('playwright').Frame,
      key: string,
      role: string,
      name: string
    ): Promise<ElementHandle[]> => {
      let groups = roleGroups.get(root);
      if (!groups) {
        groups = new Map();
        roleGroups.set(root, groups);
      }
      let pending = groups.get(key);
      if (!pending) {
        pending = reads
          .read(
            'binding',
            () => root.getByRole(role as never, { name, exact: true }).elementHandles(),
            15000,
            (handles) => {
              for (const handle of handles) void handle.dispose().catch(() => {});
            }
          )
          .then((handles) => {
            for (const handle of handles) bindingCandidates.add(handle);
            return handles;
          });
        groups.set(key, pending);
      }
      return pending;
    };
    const boundElements: Array<{
      element: StoredElement;
      handle: ElementHandle;
      locator: Locator;
    }> = [];
    try {
      // Locators and ordinals are resolved synchronously in document order (ordinals depend on
      // it); only the per-element I/O below runs with bounded concurrency.
      const plans = elements.map((element, index) => {
        const ref = element.ref ?? `e${this.revision}_${index}`;
        const key = JSON.stringify([element.role, element.name ?? '']);
        const ownerFrame = this.frameOfElement.get(element);
        const frameKey = ownerFrame ?? mainFrame;
        const locatorRoot = ownerFrame ?? this.page;
        const ordinal = ordinalFor(frameKey, key);
        // Role resolution excludes hidden nodes and role-less widgets, so
        // file inputs and form controls bind by ordinal over their candidate
        // selectors instead of via getByRole. Those scans are main-frame;
        // frame-scoped elements bind through their owning frame's locator.
        const fallback = this.fallbackNodes.get(element);
        const scanRoot = ownerFrame ?? this.page;
        const locator =
          fallback?.locator ??
          (element.fileInputIndex !== undefined
            ? scanRoot.locator('input[type=file]').nth(element.fileInputIndex)
            : element.formControlIndex !== undefined
              ? scanRoot.locator(FORM_CONTROL_SELECTOR).nth(element.formControlIndex)
              : element.summaryIndex !== undefined
                ? scanRoot.locator(SUMMARY_LOCATOR).nth(element.summaryIndex)
                : locatorRoot
                    .getByRole(element.role as never, { name: element.name ?? '', exact: true })
                    .nth(ordinal));
        return { element, ref, ownerFrame, fallback, locator, locatorRoot, key, ordinal };
      });
      // F2: binding is one round trip per step per element (resolve, aria snapshot, identity
      // check); run sequentially it dominated observation (~90% on a 120-element page). Each
      // element's steps stay in order and every task settles before this phase ends, so a
      // failure cannot leave a handle registered after the cleanup below has run.
      const bound: Array<
        { element: StoredElement; handle: ElementHandle; locator: Locator } | undefined
      > = new Array(plans.length);
      const bindOne = async (planIndex: number): Promise<void> => {
        const plan = plans[planIndex];
        if (plan === undefined) return;
        const { element, ref, ownerFrame, fallback, locator, locatorRoot, key, ordinal } = plan;
        // Bind once to an actual node. An ordinal is never resolved anew at act time.
        // elementHandles() resolves without waiting (as count() + elementHandle() did) in one
        // round trip; an nth() locator yields at most one node.
        let handle: ElementHandle | undefined;
        if (fallback !== undefined) {
          // A discovery fallback still requires its locator to match, as before.
          if (!(await reads.read('binding', () => locator.count()))) return;
          handle = fallback.handle;
        } else if (
          element.fileInputIndex === undefined &&
          element.formControlIndex === undefined &&
          element.summaryIndex === undefined
        ) {
          handle = (await roleHandles(locatorRoot, key, element.role, element.name ?? ''))[ordinal];
        } else {
          const [first, ...extra] = await reads.read(
            'binding',
            () => locator.elementHandles(),
            15000,
            (handles) => {
              for (const handle of handles) void handle.dispose().catch(() => {});
            }
          );
          for (const unused of extra) void unused.dispose().catch(() => {});
          handle = first;
        }
        if (!handle) return;
        // Register the handle before more I/O so a capture failure releases it.
        const binding: NodeBinding = {
          handle,
          locator,
          ...(element.expanded !== undefined ? { expectedOpen: element.expanded } : {}),
          snapshot: undefined,
          documentSnapshot,
          // frameOfElement tags only non-page scan roots, so the cast is
          // sound; exactOptionalPropertyTypes demands the conditional.
          ...(ownerFrame !== undefined ? { frame: ownerFrame as import('playwright').Frame } : {}),
        };
        this.bindings.set(ref, binding);
        // A display:none input has no stable aria snapshot and may make
        // the capture throw outright; hidden targets never consult the
        // snapshot gate in resolve(), so degrade to document evidence.
        // Form-control bindings degrade the same way: their div widgets
        // re-render too often for per-element snapshots to be stable.
        // The node was just resolved, so a healthy capture is fast; one that cannot find its
        // node (the page renamed or replaced it since) must not wait out the whole envelope.
        // Bounded to a short slice, it degrades to document evidence like any capture miss,
        // and the evidence comparison below then reports the page change.
        // Large pages share document evidence; every action still checks it before dispatch.
        const captured =
          elements.length > 300 && documentSnapshot !== undefined
            ? undefined
            : element.fileInputIndex !== undefined ||
                element.formControlIndex !== undefined ||
                element.summaryIndex !== undefined
              ? await snapshotBudget
                  .capture(locator, ELEMENT_CAPTURE_SLICE_MS)
                  .catch(() => undefined)
              : await snapshotBudget.capture(locator, ELEMENT_CAPTURE_SLICE_MS);
        binding.snapshot = snapshotDigest(captured);
        const prior = previous.get(ref);
        if (
          (previous.size > 0 &&
            // Rounds 7+10: enrichment-minted refs (identified by mint
            // index, not role string) are an opt-in overlay — a ref
            // absent from the prior store only because the prior pass
            // omitted the include must NOT count as a page change.
            !isEnrichment(element) &&
            !prior) ||
          (prior &&
            (!(await reads
              .read('identity', () =>
                handle.evaluate((node, old) => node.isSameNode(old), prior.handle)
              )
              .catch(() => false)) ||
              !sameSnapshotEvidence(prior, binding)))
        )
          changed = true;
        bound[planIndex] = { element, handle, locator };
      };
      let nextPlan = 0;
      const outcomes = await Promise.allSettled(
        Array.from({ length: Math.min(BIND_CONCURRENCY, plans.length) }, async () => {
          while (nextPlan < plans.length) await bindOne(nextPlan++);
        })
      );
      const failed = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
      for (const entry of bound) if (entry !== undefined) boundElements.push(entry);

      // Parallel pass: independent per-element reads only. href capture
      // stays its own sequential sub-pass below (unchanged semantics: first
      // 50 links in document order that actually carry a non-empty href,
      // not the first 50 link-role elements - a fetch can come back empty).
      const formState = request.include?.includes('formControls')
        ? await reads.read('form_identity', () => this.ensureFormIdentityState())
        : this.formIdentityState;
      if (request.include?.includes('formControls') && formState)
        await reads.read('form_identity', () =>
          this.page.evaluate(refreshFormPopupEvidence, formState)
        );
      const enrichments = await Promise.allSettled(
        boundElements.map(async ({ element, handle }) => {
          element.visible = await reads.read('visibility', () => handle.isVisible());
          element.enabled = await reads.read('enabled', () => handle.isEnabled());
          // Trusted sensitivity boundary. ARIA-snapshot values ride as
          // untrusted until here, where the bound DOM node's own type and
          // autocomplete semantics (plus any explicit sensitive-fill mark)
          // decide disclosure. The probe runs in the element's frame context;
          // a dead context is an unknowable type, so it fails CLOSED — the
          // value is withheld and flagged rather than exposed unvalidated.
          // Only value-bearing roles pay the probe: links and buttons never
          // carry values, and skipping them keeps ordinary pages fast.
          let sensitive: boolean | undefined;
          if (element.untrustedValue !== undefined || VALUE_BEARING_ROLES.has(element.role)) {
            sensitive = await reads
              .read('sensitivity', () => handle.evaluate(classifySensitiveInput))
              .catch(() => true as const);
            if (sensitive) {
              element.valueRedacted = true;
            } else if (element.untrustedValue !== undefined) {
              element.value = element.untrustedValue;
            }
          }
          Reflect.deleteProperty(element, 'untrustedValue');
          // Form-identity evidence is frame-scoped (slice 2): each context
          // evaluates against its own identity-map handle — the main state
          // for main-frame controls, a lazily minted per-frame state for
          // frame-owned controls. A dead frame context degrades to
          // scan-only attributes.
          const ownerRoot = this.frameOfElement.get(element);
          const ownerFrame =
            ownerRoot === undefined || ownerRoot === this.page ? undefined : ownerRoot;
          let stateHandle: JSHandle<FormIdentityState> | undefined =
            ownerFrame === undefined ? formState : undefined;
          if (ownerFrame !== undefined && request.include?.includes('formControls')) {
            try {
              stateHandle = await reads.read(
                'frame_identity',
                () => this.ensureFormIdentityStateFor(ownerFrame),
                500
              );
            } catch {
              stateHandle = undefined;
            }
          }
          if (request.include?.includes('formControls') && stateHandle !== undefined) {
            try {
              const evidenceState = stateHandle;
              const evidence = await reads.read('form_evidence', () =>
                handle.evaluate(captureFormEvidence, evidenceState)
              );
              // captureFormEvidence excludes native password/hidden inputs,
              // but an autocomplete-classified or explicitly-marked field can
              // still surface a value — or its committed-selection text in
              // the autofill-committed attributes. Classify before publishing
              // either channel.
              const valueBearingEvidence =
                evidence.value !== undefined ||
                evidence.attributes['autofill-committed'] !== undefined ||
                evidence.attributes['autofill-committed-members'] !== undefined;
              if (valueBearingEvidence && sensitive === undefined) {
                sensitive = await reads
                  .read('sensitivity', () => handle.evaluate(classifySensitiveInput))
                  .catch(() => true as const);
              }
              let evidenceAttributes = evidence.attributes;
              if (sensitive === true) {
                const withheld = { ...evidenceAttributes };
                Reflect.deleteProperty(withheld, 'autofill-committed');
                Reflect.deleteProperty(withheld, 'autofill-committed-members');
                evidenceAttributes = withheld;
                element.valueRedacted = true;
              }
              element.attributes = { ...element.attributes, ...evidenceAttributes };
              if (sensitive !== true && evidence.value !== undefined) {
                element.value = evidence.value;
              }
              const binding = this.bindings.get(element.ref ?? '');
              if (binding) binding.formEvidence = evidenceAttributes;
            } catch {
              // The frame context died mid-capture: degrade gracefully.
            }
          }
          // Checked roles: the snapshot marker settles true and records mixed
          // as present-but-undefined; elements the marker left unset get one
          // authoritative read here (isChecked reads aria-checked for these
          // roles and returns false when absent, so a non-input ARIA widget
          // degrades to false rather than an error). The key stays absent on
          // read failure - unknowable, not false.
          if (
            (element.role === 'checkbox' ||
              element.role === 'radio' ||
              element.role === 'switch' ||
              element.role === 'menuitemcheckbox' ||
              element.role === 'menuitemradio' ||
              element.role === 'option' ||
              element.role === 'treeitem') &&
            !('checked' in element)
          ) {
            const checked = await reads
              .read('checked', () => handle.isChecked())
              .catch(() => undefined);
            if (typeof checked === 'boolean') {
              element.checked = checked;
            }
          }
          // TD-BROWSER-18 gap 3: the `state` include widens population, not
          // schema. Elements the gated reads above miss (e.g. a toggle whose
          // snapshot role is `button` carrying aria-checked) get their ARIA
          // state here. Fill-down only: an authoritative read above wins,
          // `mixed` stays unset (present-but-undefined reads as unknown, not
          // false), and read failure leaves the keys absent - unknowable,
          // not false. Mints no rows, so base/change-detection counts are
          // untouched and default observations stay byte-identical.
          // aria-hidden is deliberately NOT mapped: `visible` means rendered
          // and interactable (it gates action dispatch), and overwriting it
          // with a11y-tree membership would hide rendered-but-aria-hidden
          // controls from agents filtering visible:true (review F3).
          if (request.include?.includes('state')) {
            const aria = await reads
              .read('aria_state', () =>
                handle.evaluate((node) => ({
                  checked: node.getAttribute('aria-checked'),
                  expanded: node.getAttribute('aria-expanded'),
                  disabled: node.getAttribute('aria-disabled'),
                }))
              )
              .catch(() => undefined);
            if (aria !== undefined) {
              if (!('checked' in element) && (aria.checked === 'true' || aria.checked === 'false'))
                element.checked = aria.checked === 'true';
              if (
                element.expanded === undefined &&
                (aria.expanded === 'true' || aria.expanded === 'false')
              )
                element.expanded = aria.expanded === 'true';
              if (aria.disabled === 'true' && element.enabled !== false) element.enabled = false;
            }
          }
        })
      );
      const failedEnrichment = enrichments.find((result) => result.status === 'rejected');
      if (failedEnrichment?.status === 'rejected') throw failedEnrichment.reason;
      // href capture is one round-trip per link; bound it so link-heavy
      // pages cannot stretch an observation unboundedly. Kept sequential:
      // the cap is on successful captures (empty hrefs don't count against
      // it), which a concurrent pass cannot honor in document order.
      let hrefCaptures = 0;
      for (const [index, element] of elements.entries()) {
        if (element.role !== 'link' || hrefCaptures >= 50) continue;
        const ref = element.ref ?? `e${this.revision}_${index}`;
        const binding = this.bindings.get(ref);
        if (!binding) continue;
        const href = await reads
          .read('href', () => binding.handle.getAttribute('href'))
          .catch(() => undefined);
        if (typeof href === 'string' && href !== '') {
          hrefCaptures += 1;
          element.href = href.slice(0, 2048);
          if (href.length > 2048) {
            element.hrefTruncated = true;
          }
        }
      }

      for (const [index, element] of elements.entries()) {
        const ref = element.ref ?? `e${this.revision}_${index}`;
        // Unbound elements never had their type established: an unvalidated
        // ARIA value is dropped, not carried as fallback evidence. The
        // redaction flag marks the gap so callers read "withheld", not
        // "empty".
        if (element.untrustedValue !== undefined) {
          Reflect.deleteProperty(element, 'untrustedValue');
          element.valueRedacted = true;
        }
        this.refStore.set(ref, {
          role: element.role,
          ...(element.name !== undefined ? { name: element.name } : {}),
          ...(element.value !== undefined ? { value: element.value } : {}),
          visible: element.visible,
          enabled: element.enabled,
        });
      }
    } finally {
      // The outer observation guard invalidates adopted refs after this cleanup.
      // Discovery owns fallback handles until a ref binding adopts them.
      const retained = new Set([...this.bindings.values()].map((binding) => binding.handle));
      for (const handle of bindingCandidates) {
        if (!retained.has(handle)) void handle.dispose().catch(() => {});
      }
      for (const element of elements) {
        const fallback = this.fallbackNodes.get(element);
        if (fallback && !retained.has(fallback.handle))
          void fallback.handle.dispose().catch(() => {});
        this.fallbackNodes.delete(element);
      }
      for (const { handle } of previous.values()) void handle.dispose().catch(() => {});
    }
    if (changed) {
      this.revision += 1;
      const bindings = new Map<string, NodeBinding>();
      const states = new Map<string, StoredElement>();
      for (const [index, element] of elements.entries()) {
        const oldRef = element.ref ?? '';
        // Re-stamp the frame qualifier (TD-BROWSER-17) so a re-minted frame
        // ref keeps its owning-frame namespace across revisions.
        const newRef = `${refPrefixOf.get(element) ?? ''}e${this.revision}_${index}`;
        const binding = this.bindings.get(oldRef);
        const state = this.refStore.get(oldRef);
        if (binding) bindings.set(newRef, binding);
        if (state) states.set(newRef, state);
        element.ref = newRef;
      }
      this.bindings = bindings;
      this.refStore = states;
    }

    const overlays =
      request.include?.includes('overlays') === true
        ? await reads.read('overlays', () => this.collectOverlays(elements))
        : undefined;

    // An empty-but-successful ariaSnapshot over a content-rich DOM is the common
    // JS-SPA-not-mounted-yet case; it never trips SnapshotBudget, so without this
    // check it would look identical to a genuinely empty page. Surface it as its
    // own degraded reason so callers can wait/retry or read via HTML. Only probe
    // the DOM when there is nothing to lose (no elements) to avoid per-observe cost.
    let emptyOverNonEmptyDom = false;
    // Round-16/F5: the probe counts BASE elements — enrichment rows are
    // appended into the same array, and any include token made the
    // unhydrated-SPA signal unreachable (the PR's own G3 case).
    const baseElements = elements.filter((el) => el.minted !== true);
    if (!ariaSnapshotDegraded && ariaSnapshotSucceeded && baseElements.length === 0) {
      const { bodyTextLength, domNodeCount } = await reads.read('dom_content', () =>
        this.measureDomContent()
      );
      emptyOverNonEmptyDom = classifyEmptyObservation({
        elementCount: 0,
        bodyTextLength,
        domNodeCount,
      });
    }

    // TD-BROWSER-17 ask 2: an honest marker when nested content is present
    // but unobservable. Today such a page reads as "nothing here" (or shell
    // only) and the agent drives the wrong surface. The marker is strictly
    // additive: it names a degradedReason, never mints refs or changes the
    // element list. Only probed when the successful snapshot left child
    // frames that contributed nothing — never on single-frame pages, and
    // never instead of the more specific aria-snapshot-timeout signal.
    let nestedUnobservable = false;
    const childFrames = this.page.frames().filter((frame) => frame !== mainFrame);
    if (!ariaSnapshotDegraded && ariaSnapshotSucceeded && childFrames.length > 0) {
      // Review F3: uncommitted (still-loading) frames are unknown — neither
      // content-rich nor provably empty placeholders; "wait and re-observe"
      // is the honest state, so they satisfy neither classifier branch.
      // Unprobeable frames (budget/depth/timeout skips, review F4) likewise.
      const probes: FrameContentProbe[] = [];
      let probesLeft = 8;
      for (const frame of childFrames) {
        const contributedElements = frameContributions.get(frame) ?? 0;
        if (
          contributedElements > 0 ||
          uncommittedFrames.has(frame) ||
          unprobeableFrames.has(frame)
        ) {
          probes.push({ contributedElements, bodyTextLength: undefined, domNodeCount: undefined });
          continue;
        }
        let probe: { bodyTextLength: number; domNodeCount: number } | undefined;
        let visible: boolean | undefined;
        if (probesLeft > 0) {
          probesLeft -= 1;
          // Frame-element facts from the parent document (review F1 + F3):
          // visibility gates branch 1; a declared src while the frame still
          // sits at about:blank means a navigation is in flight — the
          // provisional blank document probes identical to the repro's
          // placeholder, so it reads as unknown instead.
          const elementProbe = await reads
            .read('nested_content', () =>
              frame.frameElement().then((el) => el.evaluate(frameElementProbePageFunction))
            )
            .catch(() => undefined);
          const pendingNavigation =
            elementProbe !== undefined &&
            typeof elementProbe.src === 'string' &&
            elementProbe.src.length > 0 &&
            (frame.url() === '' || frame.url() === 'about:blank');
          if (pendingNavigation) {
            probes.push({
              contributedElements: 0,
              bodyTextLength: undefined,
              domNodeCount: undefined,
            });
            continue;
          }
          // Review F3 (committed case): a document that committed but has
          // not finished loading measures as a tiny partial body — which is
          // NOT a placeholder. Unknown until readyState completes.
          const readyState = await reads
            .read('nested_content', () =>
              frame.evaluate(
                () => (globalThis as { document?: { readyState?: string } }).document?.readyState
              )
            )
            .catch(() => undefined);
          if (readyState !== 'complete') {
            probes.push({
              contributedElements: 0,
              bodyTextLength: undefined,
              domNodeCount: undefined,
            });
            continue;
          }
          probe = await reads
            .read('nested_content', () => this.measureRootDomContent(frame), 500)
            .catch(() => undefined);
          // Review F1: branch 1 requires the frame element to render
          // visibly — a display:none mount's body text is the benign
          // analytics shape. Unknown visibility never fires branch 1.
          visible = elementProbe?.visible;
        }
        probes.push({
          contributedElements: 0,
          bodyTextLength: probe?.bodyTextLength,
          domNodeCount: probe?.domNodeCount,
          ...(visible !== undefined ? { visible } : {}),
        });
      }
      nestedUnobservable = classifyNestedContentUnobservable({
        childFrameCount: childFrames.length,
        frames: probes,
        hasLargeVisibleIframeSlot: false,
        topElementCount: baseElements.length,
      });
      if (!nestedUnobservable) {
        // Branch 2 needs the top document's rendered iframe slots (a large
        // VISIBLE empty slot is the displaced-pane signature; hidden
        // analytics frames never count). Untrusted page data: validated in
        // Node by hasLargeVisibleIframeSlot before it decides anything.
        const slots = await reads
          .read(
            'nested_content',
            () => this.page.locator('iframe').evaluateAll(iframeSlotPageFunction),
            500
          )
          .catch(() => undefined);
        nestedUnobservable = classifyNestedContentUnobservable({
          childFrameCount: childFrames.length,
          frames: probes,
          hasLargeVisibleIframeSlot: slots !== undefined && hasLargeVisibleIframeSlot(slots),
          topElementCount: baseElements.length,
        });
      }
    }

    let interactionHint: string | undefined;
    if (this.engine.supportsCoordinateInput && baseElements.length <= 5) {
      const closed = await withDeadline(this.coordinates().hasClosedShadowRoot(), 1000).catch(
        () => false
      );
      if (closed)
        interactionHint =
          'Closed shadow roots detected; semantic coverage may omit visible controls. Capture a viewport screenshot and switch to coordinate mode.';
      else if (emptyOverNonEmptyDom)
        interactionHint =
          'Semantic coverage is limited. Visible controls may be in shadow roots, canvas or frames; capture a viewport screenshot before choosing coordinate input.';
    }
    const title = await reads.read('metadata', () => this.page.title());
    const content = await reads.read('html', () => this.page.content());
    if (this.page.url() !== initialUrl || title !== initialTitle) {
      throw new EngineError(
        'STALE_TARGET',
        'Page identity changed during observation; observe again before acting.',
        true,
        {
          operation: 'observe',
          stage: 'identity',
          reason: 'page_changed',
          correlationId: reads.correlationId,
        }
      );
    }
    return {
      revision: this.revision,
      url: initialUrl,
      title,
      ...(interactionHint ? { interactionHint } : {}),
      status: 'interactive',
      content,
      elements: elements,
      ...(overlays !== undefined ? { overlays } : {}),
      ...(frameCoverage.length > 0 ? { frameCoverage } : {}),
      ...(ariaSnapshotDegraded
        ? { degraded: true, degradedReason: 'aria-snapshot-timeout' as const }
        : nestedUnobservable
          ? { degraded: true, degradedReason: 'nested_content_unobservable' as const }
          : emptyOverNonEmptyDom
            ? { degraded: true, degradedReason: 'empty-snapshot-nonempty-dom' as const }
            : {}),
    };
  }

  /**
   * Cheap DOM-content measurement for the empty-snapshot-nonempty-dom signal.
   * Best-effort: a detached/navigating page yields zeros rather than throwing.
   */
  private async measureDomContent(): Promise<{ bodyTextLength: number; domNodeCount: number }> {
    const probe = await this.measureRootDomContent(this.page);
    return probe ?? { bodyTextLength: 0, domNodeCount: 0 };
  }

  /**
   * Cheap DOM-content measurement of any observation root (top document or
   * child frame), for the empty-snapshot-nonempty-dom and
   * nested_content_unobservable signals. Undefined means the document could
   * not be read (detached/uncommitted) — unknown, not empty. Each read is
   * tightly bounded: this runs only for frames whose content never surfaced.
   */
  private async measureRootDomContent(
    root: import('playwright').Page | import('playwright').Frame
  ): Promise<{ bodyTextLength: number; domNodeCount: number } | undefined> {
    try {
      const body = root.locator('body');
      const [text, domNodeCount] = await Promise.all([
        // textContent over innerText (biome useDomNodeTextContent): no layout
        // dependency, so the measurement survives detached/navigating pages;
        // null (no text node) coalesces into the same best-effort zero.
        body
          .textContent({ timeout: 1000 })
          .then((bodyText) => bodyText ?? '')
          .catch(() => null),
        root
          .locator('body *')
          .count()
          .catch(() => -1),
      ]);
      if (text === null || domNodeCount < 0) return undefined;
      return { bodyTextLength: text.length, domNodeCount };
    } catch {
      return undefined;
    }
  }

  /**
   * Parse a Playwright aria snapshot (YAML subset) into raw elements in
   * document order. Lines look like:
   *   - button "Submit"
   *   - textbox "Email":
   *     - /value: "typed text"
   * Attribute lines (`/attr: value`) annotate the preceding element.
   */
  private parseAriaSnapshot(
    yaml: string,
    revision: number,
    refOffset = 0,
    block = 0,
    // TD-BROWSER-17: '' for the main frame (refs stay unprefixed), `f<index>_`
    // for a child frame — see prefixFor in observeOnce.
    refPrefix = ''
  ): StoredElement[] {
    const elements: StoredElement[] = [];
    const lines = yaml.split('\n');
    // Indent stack for block-local depth: kept-element nesting level is the
    // stack position, so any consistent indent width works. Attribute and
    // skipped-role lines never touch it.
    const indents: number[] = [];

    for (const line of lines) {
      if (line.trim() === '' || line.trim() === '-') {
        continue;
      }

      const indent = line.length - line.trimStart().length;
      // Playwright single-quotes the entire YAML key when a name contains
      // e.g. colon-space. Decode that outer layer before reading role/name;
      // doubled apostrophes belong to YAML, inner escapes belong to the name.
      const text = line
        .trim()
        .replace(/^-\s*/, '')
        .replace(/^'((?:[^']|'')*)'(?=:|$)/, (_match, key: string) => key.replace(/''/g, "'"));

      // Attribute line: attach to the last element deeper than this indent.
      const attrMatch = /^\/(\w+):\s*(.*)$/.exec(text);
      if (attrMatch?.[1] && attrMatch[2] !== undefined) {
        const last = elements[elements.length - 1];
        if (last && attrMatch[1] === 'value') {
          // ARIA snapshot values ride as untrusted until the DOM-binding
          // boundary classifies the node: the snapshot cannot know an input's
          // type, and password inputs snapshot as plaintext `textbox` values.
          last.untrustedValue = unquote(attrMatch[2]);
        }
        continue;
      }

      // Element line: `role`, `role "name"`, `role "name": inline-value`,
      // possibly with trailing bracketed state markers (`[checked]`), or
      // with a trailing bare colon when the node has children.
      const elementMatch =
        /^([a-zA-Z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s+\[[^\]]*\])*)(?::\s*(.*))?$/.exec(text);
      if (!elementMatch?.[1]) {
        continue;
      }

      const role = elementMatch[1];
      if (role === 'text' || role === 'StaticText') {
        continue; // static text is not an interactive element
      }
      if (role === 'iframe' || role === 'frame') {
        // Frame nodes are never bindable refs (T6): their content is merged
        // by the frame traversal, and uninspectable frames are reported in
        // the observation's frameCoverage block — never as a ref that would
        // fail binding with the ambiguous no-binding STALE_TARGET.
        continue;
      }

      const element: StoredElement = {
        ref: `${refPrefix}e${revision}_${refOffset + elements.length}`,
        role,
        visible: true,
        enabled: true,
      };
      while (indents.length > 0 && (indents.at(-1) ?? 0) > indent) indents.pop();
      if (indents.length === 0 || (indents.at(-1) ?? 0) < indent) indents.push(indent);
      const depth = indents.length - 1;
      // Stamp only when non-zero: full-mode payloads stay byte-identical for
      // flat top-level elements (increment-2 invisibility contract).
      if (depth > 0) element.depth = depth;
      if (block > 0) element.block = block;
      if (elementMatch[2] !== undefined) {
        try {
          element.name = JSON.parse(`"${elementMatch[2]}"`) as string;
        } catch {
          element.name = elementMatch[2];
        }
      }
      const inlineValue = elementMatch[4]?.trim();
      if (inlineValue) {
        // Same trust rule as the /value: annotation above: promotion to the
        // published `value` happens only after sensitivity classification.
        element.untrustedValue = unquote(inlineValue);
      }
      if (
        role === 'checkbox' ||
        role === 'radio' ||
        role === 'switch' ||
        role === 'menuitemcheckbox' ||
        role === 'menuitemradio' ||
        role === 'option' ||
        role === 'treeitem'
      ) {
        // Playwright's snapshot marks true as `[checked]` and tri-state mixed
        // as `[checked=mixed]`. Only a definite true settles here; mixed is
        // recorded as present-but-undefined (unknowable, not false) and the
        // plain absence of the key defers to the authoritative isChecked pass.
        const markers = elementMatch[3] ?? '';
        if (/\[checked\]/.test(markers)) {
          element.checked = true;
        } else if (/\[checked=/.test(markers)) {
          element.checked = undefined;
        }
      }
      elements.push(element);
    }

    return elements;
  }

  private async getContentElements(reads = new ObservationReads()): Promise<StoredElement[]> {
    // One selector preserves document order and avoids duplicate refs for native
    // controls that also declare an ARIA role. Bind the discovered node itself;
    // best-effort names are display metadata, never identity evidence.
    const selectors = [
      'button',
      'a[href]',
      'input',
      'textarea',
      'select',
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="combobox"]',
      '[role="menuitem"]',
      '[role="tab"]',
      '[role="checkbox"]',
      '[role="option"]',
      '[contenteditable]:not([contenteditable="false"])',
    ];
    const elements: StoredElement[] = [];
    try {
      for (const locator of await reads.read('fallback', () =>
        this.page.locator(selectors.join(',')).all()
      )) {
        const handle = (
          await reads.read(
            'fallback_binding',
            () => locator.elementHandles(),
            15000,
            (handles) => {
              for (const handle of handles) void handle.dispose().catch(() => {});
            }
          )
        )[0];
        if (!handle) continue;
        let retained = false;
        try {
          if (!(await reads.read('fallback_visibility', () => handle.isVisible()))) continue;
          const info = await reads.read('fallback_evidence', () =>
            handle.evaluate((node) => {
              const tag = node.tagName.toLowerCase();
              const inputType = node.getAttribute('type')?.toLowerCase();
              const role =
                node.getAttribute('role') ||
                (tag === 'a'
                  ? 'link'
                  : tag === 'select'
                    ? 'combobox'
                    : tag === 'input'
                      ? inputType === 'checkbox' || inputType === 'radio'
                        ? inputType
                        : ['button', 'submit', 'reset'].includes(inputType ?? '')
                          ? 'button'
                          : 'textbox'
                      : tag === 'textarea' || node.hasAttribute('contenteditable')
                        ? 'textbox'
                        : tag);
              const labelledBy = (node.getAttribute('aria-labelledby') ?? '')
                .split(/\s+/)
                .map((id: string) => node.ownerDocument.getElementById(id)?.textContent ?? '')
                .join(' ')
                .trim();
              const name =
                labelledBy ||
                node.getAttribute('aria-label') ||
                ('labels' in node
                  ? Array.from(node.labels ?? [])
                      .map(
                        (label: unknown) => (label as { textContent: string | null }).textContent
                      )
                      .join(' ')
                  : '') ||
                (tag === 'input' && ['button', 'submit', 'reset'].includes(inputType ?? '')
                  ? node.value
                  : node.textContent) ||
                '';
              return { role, name: name.replace(/\s+/g, ' ').trim().slice(0, 200) };
            })
          );
          const element: StoredElement = {
            ref: `e${this.revision}_${elements.length}`,
            role: info.role,
            ...(info.name ? { name: info.name } : {}),
            visible: true,
            enabled: await reads.read('fallback_enabled', () => handle.isEnabled()),
          };
          this.fallbackNodes.set(element, { handle, locator });
          elements.push(element);
          retained = true;
        } finally {
          if (!retained) void handle.dispose().catch(() => {});
        }
      }
      return elements;
    } catch (error) {
      for (const element of elements) {
        void this.fallbackNodes
          .get(element)
          ?.handle.dispose()
          .catch(() => {});
        this.fallbackNodes.delete(element);
      }
      throw error;
    }
  }

  /**
   * One batched round-trip describing every <input type=file> in document
   * order. Shared by the include:["fileInputs"] observe scan and the
   * TARGET_AMBIGUOUS details so both surfaces report the same shapes.
   * `visible` here is a layout-box heuristic; observe overwrites it with the
   * authoritative Playwright isVisible for bound elements.
   */
  private async describeFileInputs(
    root: import('playwright').Page | import('playwright').Frame = this.page
  ): Promise<FileInputInfo[]> {
    return root.locator('input[type=file]').evaluateAll((nodes) =>
      nodes.map((node, index) => {
        const input = node as {
          id: string;
          accept: string;
          multiple: boolean;
          labels: ArrayLike<{ textContent: string | null }> | null;
          getAttribute(name: string): string | null;
          offsetWidth: number;
          offsetHeight: number;
        };
        const firstLabel = input.labels === null ? undefined : input.labels[0];
        const labelText = firstLabel?.textContent?.trim() || undefined;
        const name =
          input.getAttribute('aria-label')?.trim() ||
          labelText ||
          input.getAttribute('name')?.trim() ||
          input.id.trim() ||
          undefined;
        return {
          index,
          ...(name !== undefined ? { name } : {}),
          ...(input.id !== '' ? { id: input.id } : {}),
          ...(input.accept !== '' ? { accept: input.accept } : {}),
          multiple: input.multiple,
          visible: input.offsetWidth > 0 || input.offsetHeight > 0,
        };
      })
    );
  }

  /**
   * A details' first summaries as Chromium's accessibility tree sees them, in light-DOM document
   * order (the order of SUMMARY_LOCATOR). Undefined when the engine has no CDP (Firefox, WebKit)
   * or when a CDP call failed — an engine lacking these domains (Obscura), a DOM that changed
   * mid-scan, a dead session — so the caller falls back to the page function. A row is minted only
   * where Chromium exposes a disclosure (role DisclosureTriangle, not ignored): an explicit valid
   * role, an unrendered summary or one inside a closed details is skipped exactly as the browser
   * decides.
   */
  private async disclosuresFromBrowser(): Promise<SummaryInfo[] | undefined> {
    // Mint-and-detach a CDP session per call (the original shape) detaches a
    // sibling session on every observe, and Chromium tears down per-target
    // domain state — including a foreign WebAuthn virtual-authenticator
    // environment another session attached. One session per page, reused
    // across observes (it attaches to the page target, so it survives
    // navigation) and detached only when the page closes — or dropped and
    // re-minted when it dies (disclosureCdp) — keeps sibling sessions'
    // domain state intact without pinning a dead session forever.
    const cdp = await this.disclosureCdp();
    if (cdp === undefined) return undefined;
    try {
      const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
      const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
        nodeId: root.nodeId,
        selector: SUMMARY_SELECTOR,
      });
      return await Promise.all(
        nodeIds.map(async (nodeId, index): Promise<SummaryInfo> => {
          const { node } = await cdp.send('DOM.describeNode', { nodeId });
          const { nodes } = await cdp.send('Accessibility.getPartialAXTree', {
            backendNodeId: node.backendNodeId,
            fetchRelatives: false,
          });
          const ax = nodes[0];
          const property = (name: string) =>
            ax?.properties?.find((candidate) => candidate.name === name)?.value?.value;
          const attributes = node.attributes ?? [];
          const hasPopup = attributes.some((value, i) => i % 2 === 0 && value === 'aria-haspopup');
          const disclosure =
            ax !== undefined && !ax.ignored && ax.role?.value === 'DisclosureTriangle';
          return {
            index,
            name: String(ax?.name?.value ?? ''),
            expanded: property('expanded') === true,
            visible: disclosure,
            explicitRole: !disclosure,
            hasPopup,
          };
        })
      );
    } catch (error) {
      // A CDP engine that lacks these domains (Obscura), or a DOM that changed between the
      // calls: fall back to the validated page-function scan rather than minting nothing.
      // A session that DIED mid-scan is additionally dropped from the cache — the 'close'
      // event normally does it, this covers a send that failed before the event landed —
      // so the next observe re-mints instead of falling back forever. Identity-guarded:
      // a racer may already have re-minted, and detaching the fresh session would repeat
      // the sibling-state teardown this design avoids. An unsupported-domain failure
      // (Obscura) keeps the cache: re-minting per observe would churn sessions there.
      if (
        error instanceof Error &&
        /closed/i.test(error.message) &&
        this.disclosureCdpSession === cdp
      )
        this.closeDisclosureCdp();
      return undefined;
    }
  }

  /**
   * Lazily minted, page-lifetime CDP session for the disclosure scan. The
   * minting PROMISE is cached (mirroring formIdentityInitialization):
   * concurrent observes share one session instead of racing mints whose
   * loser would be overwritten in the cache and never detached. The cache
   * is invalidated by the session's own 'close' event (target closed,
   * renderer crash, browser-side detach) and by a dead-session send failure
   * in disclosuresFromBrowser, so a dead session is re-minted on the next
   * observe instead of pinning the page to the page-function fallback —
   * untrusted page data — for the rest of its lifetime.
   */
  private disclosureCdpSession: import('playwright').CDPSession | undefined;
  private disclosureCdpInitialization:
    | Promise<import('playwright').CDPSession | undefined>
    | undefined;

  private async disclosureCdp(): Promise<import('playwright').CDPSession | undefined> {
    if (this.disclosureCdpSession !== undefined) return this.disclosureCdpSession;
    if (this.disclosureCdpInitialization !== undefined) return this.disclosureCdpInitialization;
    const pending = (async (): Promise<import('playwright').CDPSession | undefined> => {
      try {
        const session = await this.page.context().newCDPSession(this.page);
        session.once('close', () => {
          // Identity-guarded: a newer session may already be cached by the
          // time a dead one's close event is delivered.
          if (this.disclosureCdpSession === session) this.disclosureCdpSession = undefined;
        });
        this.disclosureCdpSession = session;
        return session;
      } catch {
        return undefined;
      }
    })();
    this.disclosureCdpInitialization = pending;
    // pending never rejects (a failed mint resolves undefined), so the
    // derived finally-promise cannot leak an unhandled rejection.
    void pending.finally(() => {
      if (this.disclosureCdpInitialization === pending)
        this.disclosureCdpInitialization = undefined;
    });
    return pending;
  }

  /**
   * One batched round-trip describing interactive controls that carry no ARIA
   * role (div/span widget triggers, automation-attributed containers) - the
   * elements locator.ariaSnapshot() cannot emit, so observe would otherwise
   * never mint refs for them. Dedup is selector-level: candidates carry no
   * role attribute, so anything the snapshot covers through an explicit role
   * is excluded, and same-node handle dedup is unnecessary for the rest.
   * `visible` here is a layout-box heuristic; observe overwrites it with the
   * authoritative Playwright isVisible for bound elements.
   */
  private async describeFormControlNames(
    root: import('playwright').Page | import('playwright').Frame
  ): Promise<string[]> {
    // Pass one of the two-pass, cross-root G1 design: names only, cheap to
    // run on every scan root before context derivation (round-3/F6).
    return root.locator(FORM_CONTROL_SELECTOR).evaluateAll(g1CollectNamesPageFunction);
  }

  private async describeFormControls(
    root: import('playwright').Page | import('playwright').Frame,
    pageWideNameCounts: Record<string, number>,
    ownRootPassOneCounts: Record<string, number>
  ): Promise<FormControlInfo[]> {
    // Pass two: full derivation using counts merged across ALL roots. The
    // page functions live in form-control-context.ts — self-contained so
    // evaluateAll can serialize their source, pure so the naming rules are
    // unit-testable without Chromium (round-3/F8). The page function
    // enforces the cap (args.cap) — the single enforcement point (round-7/F8).
    return root.locator(FORM_CONTROL_SELECTOR).evaluateAll(g1DescribePageFunction, {
      pageWideNameCounts,
      ownRootPassOneCounts,
      cap: MAX_FORM_CONTROLS,
    });
  }

  /** Client-facing context for a refusal: which ref, in which revision, what it was. */
  private refusalDetails(ref: string, stored?: { role: string; name?: string }) {
    return {
      ref,
      revision: this.revision,
      ...(stored
        ? { role: stored.role, ...(stored.name !== undefined ? { name: stored.name } : {}) }
        : {}),
    };
  }

  async resolve(target: EngineTarget): Promise<ResolvedTarget> {
    if (!isRefTarget(target)) {
      throw new EngineError(
        'INVALID_REQUEST',
        'resolve addresses observed refs; near-text targets resolve at act time',
        false
      );
    }
    const stored = this.refStore.get(target.ref);
    const binding = this.bindings.get(target.ref);
    if (!stored) {
      throw new EngineError(
        'TARGET_NOT_FOUND',
        `Element not found: ${target.ref} (observe the page to mint refs)`,
        false,
        // An unknown ref carries no contradicting live evidence - the engine
        // simply lost track of it - so a remap heal may consume this refusal.
        { ...this.refusalDetails(target.ref), remapEligible: true }
      );
    }
    if (!binding) {
      // DOM-only fallback can discover a control without enough semantics to
      // bind it. The ref was observed, but is not safe to act on yet.
      throw new EngineError(
        'STALE_TARGET',
        'Observed target could not be bound safely; observe again.',
        true,
        {
          ...this.refusalDetails(target.ref, stored),
          remapEligible: true,
        }
      );
    }
    if (!(await binding.handle.evaluate((node) => node.isConnected))) {
      throw new EngineError(
        'STALE_TARGET',
        'Observed node was detached or replaced; observe again.',
        false,
        {
          ...this.refusalDetails(target.ref, stored),
          remapEligible: true,
        }
      );
    }
    const visible = await binding.handle.isVisible();
    const enabled = await binding.handle.isEnabled();
    if (visible && enabled) {
      // Some CDP adapters materialize fresh JavaScript wrappers for the same
      // DOM node. Compare DOM identity, not wrapper-object equality.
      const current =
        (await binding.locator.count()) === 1
          ? await binding.locator.elementHandle({ timeout: 1000 })
          : null;
      let matchesOriginal = false;
      try {
        matchesOriginal =
          current !== null &&
          (await binding.handle.evaluate(
            (original, candidate) => original.isSameNode(candidate),
            current
          ));
      } finally {
        await current?.dispose();
      }
      if (!matchesOriginal) {
        throw new EngineError(
          'STALE_TARGET',
          'Observed target identity or semantic state changed; observe again.',
          false,
          {
            ...this.refusalDetails(target.ref, stored),
            remapEligible: true,
          }
        );
      }
      const expectedSnapshot = binding.snapshot ?? binding.documentSnapshot;
      if (expectedSnapshot === undefined) {
        throw new EngineError(
          'STALE_TARGET',
          'Semantic evidence is unavailable; observe again.',
          true,
          this.refusalDetails(target.ref, stored)
        );
      }
      // Evidence provenance is fixed at observation. A failed fresh element check
      // cannot switch to document evidence or substitute the old value.
      if (binding.expectedOpen !== undefined) {
        // Bounded: an engine that cannot resolve the parent (Obscura) refuses fast instead of
        // waiting out the action timeout. An unreadable state is treated as a changed one.
        const open = await binding.locator
          .locator('xpath=..')
          .getAttribute('open', { timeout: DISCLOSURE_STATE_READ_MS })
          .then(
            (value) => value !== null,
            () => undefined
          );
        if (open !== binding.expectedOpen) {
          throw new EngineError(
            'STALE_TARGET',
            'Observed disclosure state changed; observe again.',
            true,
            this.refusalDetails(target.ref, stored)
          );
        }
      }
      const semanticLocator =
        binding.snapshot !== undefined ? binding.locator : this.page.locator('body');
      const liveSnapshot = snapshotDigest(
        await semanticLocator.ariaSnapshot({
          timeout: this.snapshotTimeoutMs,
        })
      );
      if (liveSnapshot !== expectedSnapshot) {
        throw new EngineError(
          'STALE_TARGET',
          'Observed semantic state changed; observe again.',
          true,
          this.refusalDetails(target.ref, stored)
        );
      }
    }

    return {
      ref: target.ref,
      fingerprint: canonicalFingerprint({ ...stored, visible, enabled }),
      role: stored.role,
      ...(stored.name !== undefined ? { name: stored.name } : {}),
      visible,
      enabled,
    };
  }

  /** Locator for a stored element, addressed semantically (never selectors). */
  private locatorFor(ref: string) {
    const binding = this.bindings.get(ref);
    if (!binding) {
      throw new EngineError(
        'TARGET_NOT_FOUND',
        `Element not found: ${ref} (observe the page to mint refs)`,
        false,
        this.refusalDetails(ref, this.refStore.get(ref))
      );
    }
    return binding.handle;
  }

  /**
   * TD-BROWSER-18 gap 1: drive a custom ARIA combobox under `act select`
   * (Cloudflare settings rows, member selects). Click-open flow only: toggle
   * the popup open (skipped when aria-expanded already reads true), wait
   * bounded for visible option rows, match the requested value against row
   * text (exact, then substring, case-insensitive — first DOM-order match
   * wins), and click the row with a real Playwright gesture. Scan AND click
   * run in the control's owning frame and address rows through the same
   * NodeList semantics, so a second DOM-resident listbox elsewhere can never
   * shift the ordinal. Multi-value reuses an open popup and reopens between
   * picks when the widget closes it. Typing-filter comboboxes (input with
   * aria-autocomplete) are out of scope and the open timeout says so.
   * Returns the matched row text per picked value, in order.
   */
  private async driveComboboxSelect(
    dom: Page | import('playwright').Frame,
    control: ElementHandle,
    values: string[],
    /** Throws once the page has gone to another site. Opening the list can take it there. */
    assertOrigin: () => void
  ): Promise<string[]> {
    const matched: string[] = [];
    for (const value of values) {
      const pattern = await control.evaluate(comboboxPattern).catch(() => {
        throw new EngineError(
          'STALE_TARGET',
          'Combobox control re-rendered or detached during select; observe again',
          false
        );
      });
      if ((pattern.expanded ?? '') !== 'true') {
        await control.click({ timeout: COMBOBOX_OPEN_TIMEOUT_MS });
      }
      // Wait bounded for the popup's visible rows — portaled listboxes render
      // a tick after the click, so poll instead of asserting immediately.
      const deadline = Date.now() + COMBOBOX_OPEN_TIMEOUT_MS;
      let rows: ComboboxRow[] = await dom
        .evaluate(visibleComboboxOptions, pattern.scopeId)
        .catch(() => [] as ComboboxRow[]);
      while (rows.length === 0 && Date.now() < deadline) {
        await this.page.waitForTimeout(100);
        rows = await dom
          .evaluate(visibleComboboxOptions, pattern.scopeId)
          .catch(() => [] as ComboboxRow[]);
      }
      assertOrigin();
      if (rows.length === 0) {
        throw new EngineError(
          'ACTION_TIMEOUT',
          `combobox did not open a visible option list within ${COMBOBOX_OPEN_TIMEOUT_MS}ms` +
            (pattern.autocomplete !== null
              ? '; typing-filter comboboxes (aria-autocomplete) are not supported by act select — fill and observe the filtered rows manually'
              : ''),
          false,
          { timeoutMs: COMBOBOX_OPEN_TIMEOUT_MS }
        );
      }
      const lowered = value.trim().toLowerCase();
      const match =
        rows.find((row) => !row.disabled && row.text.toLowerCase() === lowered) ??
        rows.find((row) => !row.disabled && row.text.toLowerCase().includes(lowered));
      if (match === undefined) {
        const listing = boundedComboboxListing(rows.slice(0, 10).map((row) => row.text));
        throw new EngineError(
          'TARGET_NOT_FOUND',
          `option "${value}" is not in the open combobox; visible options: ` +
            (listing.text.length > 0 ? listing.text : '(none)'),
          false,
          { requested: value, options: listing.items }
        );
      }
      // Re-resolve the row inside the scan's own root/frame, then click the
      // ElementHandle — a real gesture, never a main-frame ordinal lookup.
      const handle = await dom.evaluateHandle(comboboxOptionAt, {
        scopeId: pattern.scopeId,
        index: match.index,
        text: match.text,
      });
      const row = handle.asElement();
      assertOrigin();
      if (row === null) {
        await handle.dispose().catch(() => {});
        throw new EngineError(
          'STALE_TARGET',
          'Combobox option rows changed between scan and click; observe and select again',
          false
        );
      }
      try {
        await row.click({ timeout: COMBOBOX_OPEN_TIMEOUT_MS });
      } finally {
        await handle.dispose().catch(() => {});
      }
      matched.push(match.text);
    }
    return matched;
  }

  /**
   * TD-BROWSER-18 gap 6: resolve a near-text target to an element and bind
   * it like an observed one. The probe (bounded: text nodes and controls,
   * MAIN FRAME only) finds visible text containing the needle — one rect per
   * match, so a wrapped label contributes its match's line box, not the
   * union of all its lines — then picks the unique interactive element
   * nearest it, or with `row: true` the trailing element in that line's
   * visual row. The chosen element is minted a ref in the SAME
   * refStore/bindings the observation path uses, so the staleness and
   * visibility/enabled gates run unchanged on the ordinary ref path;
   * locatorFor is never bypassed. Remap is NOT part of this flow: a
   * near-text refusal is final; retrying the act re-resolves geometry.
   *
   * Refusal shapes: no text match, no interactive candidate, or no row
   * candidate → TARGET_NOT_FOUND; several equidistant/equally-ranked
   * candidates → TARGET_AMBIGUOUS with a bounded candidate listing.
   */
  private nearTextMintCounter = 0;

  private async resolveNearTextTarget(target: NearTextTarget): Promise<string> {
    const needle = target.nearText;
    if (typeof needle !== 'string' || needle.length === 0 || needle.length > NEAR_TEXT_MAX_LENGTH) {
      throw new EngineError(
        'INVALID_REQUEST',
        `nearText requires a non-empty needle of at most ${NEAR_TEXT_MAX_LENGTH} characters`,
        false
      );
    }
    const row = target.row === true;
    const probe: NearTextProbe = await this.page.evaluate(probeNearText, needle);
    const truncated =
      probe.truncatedText || probe.truncatedControls
        ? " (probe truncated: the page exceeded the probe's node bounds, so matches may be missing)"
        : '';
    const choice = chooseNearControl(probe, row);
    switch (choice.outcome) {
      case 'no-text':
        // The text may genuinely be visible inside a CHILD FRAME: this probe
        // never leaves the main frame, so the message says so and stays final.
        throw new EngineError(
          'TARGET_NOT_FOUND',
          `No visible text matching '${needle}' in the main frame${truncated}`,
          false
        );
      case 'no-control':
        throw new EngineError(
          'TARGET_NOT_FOUND',
          `No interactive element near text '${needle}'${truncated}`,
          false
        );
      case 'no-row':
        throw new EngineError(
          'TARGET_NOT_FOUND',
          `No interactive element shares the text's visual row with '${needle}'${truncated}`,
          false
        );
      case 'ambiguous':
        throw new EngineError(
          'TARGET_AMBIGUOUS',
          `Multiple interactive elements ${row ? 'in the visual row of' : 'near'} '${needle}': ${describeNearCandidates(choice.candidates ?? [])}`,
          true,
          { candidates: choice.candidates?.length ?? 0, nearText: needle, row }
        );
      case 'ok':
        break;
    }
    const chosen = choice.control;
    if (chosen === undefined) {
      throw new EngineError(
        'TARGET_NOT_FOUND',
        `No interactive element near '${needle}'${truncated}`,
        false
      );
    }

    // The probe's XPath re-identifies the node for both the handle and the
    // binding locator. The probe→bind window is real and stated plainly: a
    // hostile page's mutation observer can re-point the XPath at another node
    // in that window, and the binding's later verification compares the
    // binding against itself, which cannot catch a swap that happened before
    // the bind. From the act's dispatch onward the ordinary machinery — DOM
    // identity check, snapshot evidence, staleness on every later use —
    // governs the minted ref like any observed one.
    const locator = this.page.locator(`xpath=${chosen.xpath}`);
    const handle = await locator.elementHandle({ timeout: 1000 });
    if (handle === null) {
      throw new EngineError(
        'TARGET_NOT_FOUND',
        `Element near '${needle}' vanished between probe and bind; retry`,
        true
      );
    }
    const snapshot: string | undefined = snapshotDigest(
      await locator.ariaSnapshot({ timeout: this.snapshotTimeoutMs })
    );
    const ref = `e${this.revision}_${NEAR_TEXT_REF_BASE + this.nearTextMintCounter++}`;
    this.refStore.set(ref, {
      ref,
      role: chosen.role,
      ...(chosen.text !== '' ? { name: chosen.text } : {}),
      visible: true,
      enabled: true,
    });
    this.bindings.set(ref, { handle, locator, snapshot, documentSnapshot: undefined });
    return ref;
  }

  async act(action: EngineAction): Promise<ActionEffect> {
    const coordinate = action.type === 'clickAt' || action.type === 'uploadAt';
    const probe = action.type === 'fetch';
    if (coordinate) this.assertCoordinateInput();
    if (probe) this.assertPageFetch();
    if (
      (coordinate && this.ordinaryInput > 0) ||
      (this.coordinateController?.busy &&
        !this.coordinateController.owns(action.coordinateToken)) ||
      (probe && (this.ordinaryInput > 0 || this.coordinateController?.busy)) ||
      (this.pageFetchController?.busy && !this.pageFetchController.owns(action.fetchToken)) ||
      (!coordinate && !probe && this.pageFetchController?.busy)
    )
      throw new EngineError('SESSION_BUSY', 'Another input owns this page', false);
    if (!coordinate && !probe) this.ordinaryInput++;
    try {
      return await this.actInternal(action);
    } finally {
      if (!coordinate && !probe) this.ordinaryInput--;
    }
  }
  private async actInternal(action: EngineAction): Promise<ActionEffect> {
    if (this.coordinateController?.busy && !this.coordinateController.owns(action.coordinateToken))
      throw new EngineError('SESSION_BUSY', 'A prepared coordinate gesture owns this page', false);
    if (this.pageFetchController?.busy && !this.pageFetchController.owns(action.fetchToken))
      throw new EngineError('SESSION_BUSY', 'A prepared probe owns this page', false);
    try {
      return await this.performAction(action);
    } catch (error) {
      const failure = normalizeEngineError(error);
      let details = failure.details;
      // F2: opt-in healing. resolve() fails BEFORE any locator action runs,
      // so the remap retry cannot double-fire on the dead control. Live
      // semantic-evidence mismatches never carry remapEligible and are
      // therefore never healed.
      if (
        action.remap === true &&
        // Remap heals observed refs (role+name matching); near-text targets
        // never reach this path (their refusals are not STALE_TARGET).
        isRefTarget(action.target) &&
        failure.code === 'STALE_TARGET' &&
        details?.remapEligible === true
      ) {
        let remap: Awaited<ReturnType<PlaywrightPage['tryRemap']>>;
        try {
          remap = await this.tryRemap(action, this.lastObservationInclude ?? undefined);
        } catch {
          throw new EngineError(failure.code, failure.message, failure.retryable, details);
        }
        if ('action' in remap) {
          try {
            const effect = await this.performAction(remap.action);
            return { ...effect, remap: { from: action.target.ref, to: remap.to } };
          } catch (retryError) {
            const retryFailure = normalizeEngineError(retryError);
            throw new EngineError(
              retryFailure.code,
              retryFailure.message,
              retryFailure.retryable,
              retryFailure.details
            );
          }
        }
        throw new EngineError(failure.code, failure.message, failure.retryable, {
          ...details,
          candidates: remap.candidates,
        });
      }
      if (
        failure.code === 'ACTION_TIMEOUT' &&
        isRefTarget(action.target) &&
        details?.blockedBy === undefined
      ) {
        // A blocked main thread is a common CAUSE of the timeout we are
        // describing; bound the diagnostic so it cannot outlive the error.
        const blockedBy = await withDeadline(this.describeBlocker(action.target.ref), 2_000).catch(
          () => undefined
        );
        details = {
          ...details,
          ref: action.target.ref,
          ...(blockedBy ? { blockedBy } : {}),
        };
      }
      throw new EngineError(failure.code, failure.message, failure.retryable, details);
    }
  }

  /**
   * Re-observe and match the refused element by role+name. Exactly one
   * match heals; zero or several candidates refuse with the count rather
   * than guess. Returns the rebuilt action targeting the fresh ref.
   */
  private async tryRemap(
    action: EngineAction,
    includeTokens?: ObservationRequest['include']
  ): Promise<{ action: EngineAction; to: string } | { candidates: number }> {
    const target = action.target;
    if (target === undefined || !isRefTarget(target)) {
      return { candidates: 0 };
    }
    const stored = this.refStore.get(target.ref);
    if (stored === undefined) {
      return { candidates: 0 };
    }
    const fresh = await this.observe(includeTokens === undefined ? {} : { include: includeTokens });
    const candidates = fresh.elements.filter(
      (e) => e.role === stored.role && (stored.name === undefined || e.name === stored.name)
    );
    const match = candidates.length === 1 ? candidates[0] : undefined;
    if (match?.ref === undefined || match.ref === target.ref) {
      return { candidates: candidates.length };
    }
    return { action: { ...action, target: { ref: match.ref } }, to: match.ref };
  }

  /**
   * Name whatever covers a timed-out target's click point. Purely diagnostic:
   * every failure path throws, which the caller turns into "no blocker
   * reported" so diagnostics can never mask or alter the underlying timeout.
   */
  private async describeBlocker(
    ref: string
  ): Promise<{ tag: string; role?: string; name?: string }> {
    const binding = this.bindings.get(ref);
    if (!binding) {
      throw new Error(`no binding for ${ref}`);
    }
    return binding.handle.evaluate((node) => {
      const doc = node.ownerDocument;
      const win = doc.defaultView;
      if (!win) {
        throw new Error('no view');
      }
      const box = node.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) {
        throw new Error('no box');
      }
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      if (cx < 0 || cy < 0 || cx > win.innerWidth || cy > win.innerHeight) {
        throw new Error('off viewport');
      }
      for (const element of doc.elementsFromPoint(cx, cy)) {
        if (element === node || node.contains(element) || element.contains(node)) continue;
        const name = (element.getAttribute('aria-label') ?? element.textContent ?? '').trim();
        const role = element.getAttribute('role');
        return {
          tag: element.tagName.toLowerCase(),
          ...(role ? { role } : {}),
          ...(name ? { name: name.slice(0, 100) } : {}),
        };
      }
      throw new Error('unoccluded');
    });
  }

  /**
   * Opt-in occlusion census (F5): probe up to 30 visible observed elements
   * and aggregate whatever covers their click points. Purely diagnostic:
   * probe failures skip the element and never fail the observation.
   */
  private async collectOverlays(elements: StoredElement[]): Promise<OverlayBlocker[]> {
    const EXAMINE_CAP = 30;
    const blockers = new Map<string, OverlayBlocker>();
    let examined = 0;
    for (const element of elements) {
      if (examined >= EXAMINE_CAP) {
        break;
      }
      if (!element.visible) {
        continue;
      }
      const binding = this.bindings.get(element.ref ?? '');
      if (!binding) {
        continue;
      }
      examined += 1;
      const blocker = await binding.locator
        .evaluate((node) => {
          const doc = node.ownerDocument;
          const win = doc.defaultView;
          if (!win) {
            return undefined;
          }
          const box = node.getBoundingClientRect();
          if (box.width <= 0 || box.height <= 0) {
            return undefined;
          }
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          if (cx < 0 || cy < 0 || cx > win.innerWidth || cy > win.innerHeight) {
            return undefined;
          }
          for (const candidate of doc.elementsFromPoint(cx, cy)) {
            if (candidate === node || node.contains(candidate) || candidate.contains(node)) {
              continue;
            }
            const name = (
              candidate.getAttribute('aria-label') ??
              candidate.textContent ??
              ''
            ).trim();
            const role = candidate.getAttribute('role');
            return {
              tag: candidate.tagName.toLowerCase(),
              ...(role ? { role } : {}),
              ...(name ? { name: name.slice(0, 100) } : {}),
            };
          }
          return undefined;
        })
        .catch(() => undefined);
      if (blocker === undefined) {
        continue;
      }
      const key = JSON.stringify([blocker.tag, blocker.role ?? '', blocker.name ?? '']);
      const existing = blockers.get(key);
      if (existing) {
        existing.covers += 1;
      } else {
        blockers.set(key, { ...blocker, covers: 1 });
      }
    }
    return [...blockers.values()];
  }

  private async performAction(action: EngineAction): Promise<ActionEffect> {
    let dispatched = false;
    let isolated = false;
    let epoch: object | undefined;
    let root: import('playwright').Request | undefined;
    let latest: import('playwright').Request | undefined;
    const chain = new WeakSet<import('playwright').Request>();
    let navigationObservation: ActionEffect['navigationObservation'];
    const inspect = (request: import('playwright').Request) => {
      if (!chain.has(request)) return;
      const failure = this.navigationFailures?.get(request);
      if (failure?.kind === 'blocked' && isScopeDenialCode(failure.scope)) {
        navigationObservation = {
          status: 'blocked',
          reason: 'egress_policy',
          scope: failure.scope,
          observedDuring: 'action',
        };
      }
    };
    const started = (request: import('playwright').Request) => {
      try {
        if (!request.isNavigationRequest() || request.frame() !== this.page.mainFrame()) return;
        const previous = request.redirectedFrom();
        if (previous !== null) {
          // A redirect from a request predating this dispatch is not its evidence.
          if (!chain.has(previous)) {
            isolated = false;
            return;
          }
        } else if (root !== undefined) {
          // More than one independent main-document chain cannot be attributed.
          isolated = false;
          return;
        } else {
          root = request;
        }
        chain.add(request);
        latest = request;
      } catch {
        // Detached/worker requests have no reliable main-document attribution.
      }
    };
    const responded = (response: import('playwright').Response) => inspect(response.request());
    const onDispatch = () => {
      dispatched = true;
      this.actionDispatches += 1;
      epoch = this.actionNavigationEpoch = {};
      isolated = this.actionDispatches === 1 && this.navigationDispatches === 0;
      // Explicit navigate has its own result. Waits do not dispatch an interaction.
      if (action.type === 'navigate' || action.type === 'wait') isolated = false;
      if (!isolated || this.navigationFailures === undefined) return;
      this.page.on('request', started);
      this.page.on('response', responded);
      this.page.on('requestfailed', inspect);
    };
    try {
      const effect = await this.dispatchAction(action, onDispatch);
      // Read only this dispatch's one bounded chain; no last-denial state or grace wait.
      if (root !== undefined) inspect(root);
      if (latest !== undefined && latest !== root) inspect(latest);
      if (isolated && epoch === this.actionNavigationEpoch && navigationObservation !== undefined)
        return { ...effect, navigationObservation };
      return effect;
    } finally {
      this.page.off('request', started);
      this.page.off('response', responded);
      this.page.off('requestfailed', inspect);
      if (dispatched) this.actionDispatches -= 1;
    }
  }

  private async dispatchAction(
    requested: EngineAction,
    onDispatch: () => void
  ): Promise<ActionEffect> {
    const integrityError = validateUploadIntegrity(requested);
    if (integrityError) throw new EngineError('INVALID_REQUEST', integrityError);
    // TD-BROWSER-18 gap 6: a near-text target resolves NOW, at act time, and
    // is rewritten to a minted ref so everything below — the staleness gate,
    // visibility/enabled checks, locatorFor, remap — runs on the ordinary
    // ref path unchanged.
    const action: EngineAction = isNearTextTarget(requested.target)
      ? { ...requested, target: { ref: await this.resolveNearTextTarget(requested.target) } }
      : requested;
    // Upload skips the visibility gate: file inputs are hidden by design and
    // a targeted upload addresses an observed ref whose handle was bound
    // regardless of visibility.
    if (action.target && action.type !== 'upload') {
      const live = await this.resolve(action.target);
      if (!live.visible) throw new EngineError('TARGET_NOT_VISIBLE', 'Target is not visible');
      if (!live.enabled) throw new EngineError('TARGET_DISABLED', 'Target is disabled');
    }
    if (action.target !== undefined) {
      const binding = this.bindings.get(targetRef(action));
      if (binding?.formEvidence) {
        // Frame-owned bindings re-verify against their own frame's identity
        // state; the main state handle lives in the main context and cannot
        // cross into a child frame's evaluate.
        const frameState =
          binding.frame !== undefined && !binding.frame.isDetached()
            ? await this.ensureFrameIdentityState(binding.frame).catch(() => undefined)
            : undefined;
        const stateHandle =
          binding.frame !== undefined ? frameState : (this.formIdentityState ?? undefined);
        if (stateHandle === undefined)
          throw new EngineError('STALE_TARGET', 'Form document changed', false);
        if ('autofill-popup-state' in binding.formEvidence)
          await (binding.frame ?? this.page).evaluate(refreshFormPopupEvidence, stateHandle);
        let live: { attributes: Record<string, string>; value?: string };
        try {
          live = await binding.handle.evaluate(captureFormEvidence, stateHandle);
        } catch (error) {
          throw new EngineError(
            'INTERNAL',
            `form evidence re-verification failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            false
          );
        }
        if (JSON.stringify(live.attributes) !== JSON.stringify(binding.formEvidence))
          throw new EngineError(
            'STALE_TARGET',
            'Observed form control or fieldset identity changed',
            false
          );
      }
    }
    const actionId = `action-${Date.now()}`;
    const startTimestamp = new Date().toISOString();
    const oldRevision = this.revision;

    if (action.type === 'clickAt' || action.type === 'uploadAt') {
      const assertCurrent = action.coordinateAssertCurrent;
      const beforeDispatch = action.coordinateBeforeDispatch;
      if (
        typeof assertCurrent !== 'function' ||
        typeof beforeDispatch !== 'function' ||
        typeof action.coordinateToken !== 'object' ||
        action.coordinateToken === null
      )
        throw new EngineError(
          'INVALID_REQUEST',
          'Coordinate input requires a prepared approved gesture',
          false
        );
      const result = await this.coordinates().perform(
        action.coordinateToken,
        assertCurrent as () => void,
        async () => {
          await (beforeDispatch as () => Promise<void>)();
          onDispatch();
        }
      );
      this.bumpRevision();
      return {
        actionId,
        startTimestamp,
        endTimestamp: new Date().toISOString(),
        oldRevision,
        newRevision: this.revision,
        result,
      };
    }
    if (action.type === 'fetch') {
      // One prepared, consent-bound probe: no DOM mutation, so the page
      // revision is unchanged. The hidden transport fields arrive via the
      // service adapter, exactly as coordinate input's do.
      const assertCurrent = action.fetchAssertCurrent;
      const beforeDispatch = action.fetchBeforeDispatch;
      if (
        typeof assertCurrent !== 'function' ||
        typeof beforeDispatch !== 'function' ||
        typeof action.fetchToken !== 'object' ||
        action.fetchToken === null
      )
        throw new EngineError(
          'INVALID_REQUEST',
          'A fetch probe requires a prepared, approved request',
          false
        );
      const result = await this.probes().perform(
        action.fetchToken,
        assertCurrent as () => void,
        async () => {
          await (beforeDispatch as () => Promise<void>)();
          onDispatch();
        }
      );
      return {
        actionId,
        startTimestamp,
        endTimestamp: new Date().toISOString(),
        oldRevision,
        newRevision: this.revision,
        result,
      };
    }
    const assertOrigin = () => {
      if (action.onOrigin === undefined || originOf(this.page.url()) === action.onOrigin) return;
      throw new EngineError(
        'POLICY_DENIED',
        'The page went to another site, so the rest of this action was not done. Observe again.',
        false
      );
    };
    assertOrigin();
    const press = (target: ElementHandle, run: () => Promise<void>) =>
      action.exactTarget ? pressOnly(target, run, action.exactTarget) : run();
    onDispatch();
    // Execute action based on type. Targeted actions go through the ref
    // store, addressing elements semantically; selectors never appear.
    // TD-18 gap 1 review R1: combobox picks surface the row they matched so
    // a substring-match wrong-pick is visible to the caller.
    let selectMatchedOption: string | undefined;
    switch (action.type) {
      case 'acceptDialog':
      case 'dismissDialog': {
        // Dialog actions are non-mutating and act on the held Dialog
        // directly: locators stall while a dialog is open.
        const held = this.pendingDialog;
        if (!held) {
          throw new Error('no dialog open');
        }
        clearTimeout(held.timer);
        this.pendingDialog = undefined;
        if (action.type === 'acceptDialog') {
          await held.dialog.accept(action.promptText as string | undefined);
        } else {
          await held.dialog.dismiss();
        }
        this.enqueueEvent({
          type: 'dialog.closed',
          timestamp: new Date().toISOString(),
          sessionId: 'unknown',
          pageId: this.id,
          data: {
            reason: action.type === 'acceptDialog' ? 'accepted' : 'dismissed',
            dialogType: held.dialog.type(),
          },
        });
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
      case 'navigate':
        await this.navigateInternal({ url: action.url as string });
        break;
      case 'click': {
        const locator = this.locatorFor(targetRef(action));
        await press(locator, () => locator.click());
        this.bumpRevision();
        break;
      }
      case 'fill': {
        const locator = this.locatorFor(targetRef(action));
        if (action.exactTarget) await assertField(locator);
        const expected = action.expectValue;
        if (expected !== undefined && typeof expected !== 'string')
          throw new EngineError('INVALID_REQUEST', 'expectValue must be a string');
        // One probe serves three duties: fillability for verification, the
        // sensitivity classification for mismatch redaction, and the
        // node-lifetime mark that keeps a classified field's values withheld
        // across show-password toggles and later observations.
        const probe = await locator.evaluate(sensitiveFillProbe, action.sensitive === true);
        if (expected !== undefined && !probe.fillable)
          throw new EngineError(
            'ENGINE_UNSUPPORTED',
            'Fill verification requires a native input or textarea'
          );
        // Sensitive fills (explicit flag, password inputs, autocomplete
        // credential semantics) keep their value out of mismatch details even
        // without the sensitive flag: a site-side normalization of a literal
        // credential must not surface in error payloads.
        const sensitiveInput = probe.sensitive;
        await locator.fill(String(action.value ?? ''));
        // A field's input handler may have committed an effect even if it reverted
        // the value. Never replay the write to manufacture success. The first read
        // can also race a late async normalization (masking, formatting), so a
        // mismatch gets one settle + re-read before failing. Value-bearing details
        // are withheld for sensitive fills and classified inputs.
        let actual: string | undefined;
        try {
          if (expected !== undefined) {
            actual = await locator.inputValue();
            if (actual !== expected) {
              await this.page.waitForTimeout(FILL_VERIFY_SETTLE_MS);
              actual = await locator.inputValue();
            }
            if (actual !== expected) {
              throw new EngineError(
                'VALUE_MISMATCH',
                'Field value differs after filling. Inspect current state before another write.',
                false,
                sensitiveInput
                  ? { ref: targetRef(action), reads: 2 }
                  : {
                      ref: targetRef(action),
                      expected,
                      actual,
                      reads: 2,
                    }
              );
            }
          }
        } finally {
          this.bumpRevision();
        }
        return {
          actionId,
          startTimestamp,
          endTimestamp: new Date().toISOString(),
          oldRevision,
          newRevision: this.revision,
          result: {
            success: true,
            ...(expected !== undefined ? { verified: true } : {}),
          },
        };
      }
      case 'select': {
        const locator = this.locatorFor(targetRef(action));
        // TD-BROWSER-18 gap 1: `selectOption` only drives a native <select>.
        // On a custom combobox it waits out the full actionability timeout
        // and fails with a generic timeout (observed on Cloudflare settings
        // rows and member selects). Classify the target first: a drivable
        // ARIA combobox (role=combobox or aria-haspopup=listbox, with an
        // open affordance) is driven open→pick; anything else fast-fails
        // naming the actual element.
        const tag = await locator
          .evaluate((node) => node.tagName.toLowerCase())
          .catch(() => undefined);
        if (action.exactTarget)
          await assertPlainOptions(locator, (action.values as string[]) ?? []);
        if (tag !== undefined && tag !== 'select') {
          const pattern = await locator.evaluate(comboboxPattern).catch(() => {
            // The element answered the tag probe, so a failed classify read
            // means it re-rendered or detached — stale, not undrivable.
            throw new EngineError(
              'STALE_TARGET',
              'Select target re-rendered or detached during select; observe again',
              false
            );
          });
          if (!pattern.drivable) {
            throw new EngineError(
              'INVALID_REQUEST',
              pattern?.combobox === true
                ? `select requires a native <select>; the target is a <${tag}> combobox with ` +
                    'no drivable open affordance (aria-expanded, aria-haspopup=listbox, or ' +
                    'aria-controls/aria-owns). Click the control to open it, then observe and ' +
                    'click the option row.'
                : `select requires a native <select> element; the target is a <${tag}> ` +
                    '(custom combobox). Click the control to open it, then observe and ' +
                    'click the option row.',
              false,
              { actualTag: tag }
            );
          }
          const values = (action.values as string[] | undefined) ?? [];
          if (values.length === 0) {
            throw new EngineError('INVALID_REQUEST', 'select requires at least one value');
          }
          // Scan and click must both run where the control lives: a combobox
          // observed in a child iframe is driven through its frame, never the
          // main frame (whose option rows are unrelated page data).
          const dom = this.bindings.get(targetRef(action))?.frame ?? this.page;
          const matchedOptions = await this.driveComboboxSelect(dom, locator, values, assertOrigin);
          this.bumpRevision();
          selectMatchedOption = matchedOptions.at(-1);
          break;
        }
        await locator.selectOption((action.values as string[]) ?? []);
        this.bumpRevision();
        break;
      }
      case 'upload': {
        // Local path validation happens before any page contact: a missing
        // file is a caller mistake, not page state, and must leave the page
        // (and the revision) untouched.
        const paths = (action.paths as string[] | undefined) ?? [];
        if (paths.length === 0) {
          throw new EngineError('INVALID_REQUEST', 'upload requires at least one path');
        }
        const files: Array<{ name: string; size: number; sha256?: string }> = [];
        let upload: string[] | Awaited<ReturnType<typeof readVerifiedUpload>> = paths;
        if (action.sha256 !== undefined) {
          upload = await readVerifiedUpload(
            paths[0] as string,
            action.sha256 as string,
            action.mimeType as string | undefined
          );
          files.push({ name: upload.name, size: upload.buffer.length, sha256: upload.sha256 });
        } else {
          const { stat } = await import('node:fs/promises');
          const { basename } = await import('node:path');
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
        }
        // Browser-verified evidence, read BEFORE bumpRevision - releaseRefs
        // disposes the handles the ref path binds. Structural casts: this
        // package compiles without DOM lib, so the input's file-list shape
        // is described locally.
        let inputFiles: string[] | null = null;
        if (action.target) {
          // Same-revision staleness gates still apply: resolve() passes
          // hidden elements (its identity/snapshot checks only run for
          // visible+enabled targets), so a detached ref refuses exactly like
          // any other targeted action instead of failing inside Playwright.
          // Only the visibility pre-check is skipped for this action.
          await this.resolve(action.target as EngineTarget);
          const handle = this.locatorFor(targetRef(action));
          await handle.setInputFiles(upload);
          inputFiles = await handle.evaluate(readFileInputNames).catch(() => null);
          this.bumpRevision();
        } else {
          // Un-targeted mode: the single-file-input page is the common case;
          // ambiguity is refused with per-input detail rather than guessed.
          const locator = this.page.locator('input[type=file]');
          const count = await locator.count();
          if (count === 0) {
            throw new EngineError('TARGET_NOT_FOUND', 'No file input found on the page');
          }
          if (count > 1) {
            const inputs = await this.describeFileInputs();
            throw new EngineError(
              'TARGET_AMBIGUOUS',
              `Page has ${count} file inputs; observe with include:["fileInputs"] and target one by ref`,
              false,
              {
                count,
                inputs,
                advice:
                  'Call observe with include:["fileInputs"] to mint refs for every file input (hidden ones included), then pass target: { ref } to upload.',
              }
            );
          }
          await locator.setInputFiles(upload);
          inputFiles = await locator.evaluate(readFileInputNames).catch(() => null);
          this.bumpRevision();
        }
        return {
          actionId,
          startTimestamp,
          endTimestamp: new Date().toISOString(),
          oldRevision,
          newRevision: this.revision,
          result: {
            success: true,
            files,
            ...(inputFiles ? { inputFiles } : {}),
          },
        };
      }
      case 'press': {
        // Repeat keypresses run inside one action: every revision bump
        // invalidates refs, so spinbutton-style N-press interactions need
        // the whole run to share a single revision. Count is schema-bounded
        // (1-20); clamp defensively for engines reached without validation.
        const count = Math.max(1, Math.min(20, Math.trunc(Number(action.count ?? 1)) || 1));
        const locator = action.target ? this.locatorFor(targetRef(action)) : undefined;
        let delivered = 0;
        try {
          const pressAll = async () => {
            for (let i = 0; i < count; i += 1) {
              assertOrigin();
              await (locator ?? this.page.keyboard).press(String(action.key));
              delivered += 1;
            }
          };
          if (action.exactTarget && locator) {
            await assertNoChoice(locator, String(action.key));
            await keysOnly(locator, pressAll, action.exactTarget);
          } else await pressAll();
        } finally {
          // Landed presses mutated the page even if a later press failed:
          // bump so stale refs cannot be trusted after a partial run.
          if (delivered > 0) this.bumpRevision();
        }
        break;
      }
      case 'scroll': {
        const amount = Number(action.amount ?? 500);
        const deltaX = Number(
          action.deltaX ??
            (action.direction === 'left' ? -amount : action.direction === 'right' ? amount : 0)
        );
        const deltaY = Number(
          action.deltaY ??
            (action.direction === 'up' ? -amount : action.direction === 'down' ? amount : 0)
        );
        if (action.target) {
          await this.locatorFor(targetRef(action)).evaluate(
            (element, delta) => element.scrollBy(delta.x, delta.y),
            { x: deltaX, y: deltaY }
          );
        } else {
          await this.page.mouse.wheel(deltaX, deltaY);
        }
        this.bumpRevision();
        break;
      }
      case 'dblclick': {
        const locator = this.locatorFor(targetRef(action));
        await press(locator, () => locator.dblclick());
        this.bumpRevision();
        break;
      }
      case 'hover': {
        // Hover is non-mutating observation support: no revision bump, so
        // refs live across it.
        const locator = this.locatorFor(targetRef(action));
        await locator.hover();
        break;
      }
      case 'typeText': {
        // Real per-character keystrokes (focus + keydown/textInput/keyup per
        // char), for widgets that ignore programmatic value setting: search-
        // as-you-type boxes, typeahead filters, keystroke-driven masks.
        const text = String(action.value ?? '');
        if (!text) throw new EngineError('INVALID_REQUEST', 'typeText requires a value');
        const delay = Math.max(0, Math.min(1000, Math.trunc(Number(action.delay ?? 0)) || 0));
        const locator = action.target ? this.locatorFor(targetRef(action)) : undefined;
        const exact = action.exactTarget ? locator : undefined;
        if (exact) {
          // Before anything that would end an approval for this state of the page.
          await assertField(exact);
          await exact.focus();
          await assertTakesText(exact);
        }
        try {
          // focus + keyboard.type is the same event stream Playwright's
          // pressSequentially produces (per-char keydown/textInput/keyup).
          if (locator) {
            // Typed secrets get the same node-lifetime classification as
            // filled ones: a password typed into a password input stays
            // sensitive when the page later toggles the field to text.
            await locator.evaluate(sensitiveFillProbe, false).catch(() => {});
            await locator.focus();
          }
          if (action.onOrigin === undefined && !exact)
            await this.page.keyboard.type(text, { delay });
          else {
            const typeAll = async () => {
              for (const character of text) {
                assertOrigin();
                if (exact) await assertTakesText(exact);
                await this.page.keyboard.type(character, { delay });
              }
            };
            // A line break is the Enter key.
            if (exact && action.exactTarget && /[\r\n]/.test(text))
              await keysOnly(exact, typeAll, action.exactTarget);
            else await typeAll();
          }
        } finally {
          this.bumpRevision();
        }
        break;
      }
      case 'clear': {
        const locator = this.locatorFor(targetRef(action));
        if (action.exactTarget) await assertField(locator);
        await locator.fill('');
        this.bumpRevision();
        break;
      }
      case 'check':
      case 'uncheck': {
        const handle = this.locatorFor(targetRef(action));
        const desired = action.type === 'check';
        // Preserve idempotence; choose the visible label BEFORE dispatch, never
        // retry a possibly applied native click after an ambiguous timeout.
        if ((await handle.isChecked()) === desired) break;
        const labelHandle = await handle.evaluateHandle((node) => {
          if (node.tagName.toLowerCase() !== 'input' || !['checkbox', 'radio'].includes(node.type))
            return null;
          const box = node.getBoundingClientRect();
          const style = node.ownerDocument.defaultView.getComputedStyle(node);
          const clipped =
            box.width <= 1 || box.height <= 1 || style.clipPath !== 'none' || style.clip !== 'auto';
          if (!clipped) return null;
          return (
            (Array.from(node.labels ?? []) as Array<typeof node>).find((label) => {
              const rect = label.getBoundingClientRect();
              const css = node.ownerDocument.defaultView.getComputedStyle(label);
              return (
                rect.width > 1 &&
                rect.height > 1 &&
                css.visibility === 'visible' &&
                css.display !== 'none'
              );
            }) ?? null
          );
        });
        try {
          const label = labelHandle.asElement();
          if (label) {
            await press(handle, () => label.click());
            if ((await handle.isChecked()) !== desired)
              throw new EngineError(
                'VALUE_MISMATCH',
                'Associated label click did not establish the requested checked state; observe before retrying.'
              );
          } else {
            await press(handle, () => handle.setChecked(desired));
          }
        } finally {
          void labelHandle.dispose().catch(() => {});
          this.bumpRevision();
        }
        break;
      }
      case 'wait': {
        // Non-mutating; bounded by the condition's timeout.
        const condition = action.condition as { until?: string; timeoutMs?: number };
        // urlPattern/selectorVisible/minElements are service-evaluated (the
        // service polls engine state to its own deadline). Waiting for
        // 'load' here would double-wait and can fail the act before the
        // real poll ever runs.
        const serviceEvaluated =
          condition?.until === 'urlPattern' ||
          condition?.until === 'selectorVisible' ||
          condition?.until === 'minElements';
        if (!serviceEvaluated) {
          const state = condition?.until === 'networkidle' ? 'networkidle' : 'load';
          // Playwright reads an explicit 0 as "wait forever" - clamp.
          const timeout =
            condition?.timeoutMs !== undefined ? Math.max(1, condition.timeoutMs) : undefined;
          await this.waitForLoadState(state, { timeout });
        }
        break;
      }
      case 'goBack':
      case 'goForward': {
        const response =
          action.type === 'goBack' ? await this.page.goBack() : await this.page.goForward();
        if (response !== null) {
          this.bumpRevision();
        }
        break;
      }
      case 'reload': {
        // A redirect or click may have brought an attached page to a refused host.
        const current = new URL(this.page.url());
        if (current.protocol === 'http:' || current.protocol === 'https:')
          await this.checkAttachedDestination(current);
        await this.page.reload();
        this.bumpRevision();
        break;
      }
      default:
        // Other action types are recorded without a revision bump.
        break;
    }

    const endTimestamp = new Date().toISOString();

    return {
      actionId,
      startTimestamp,
      endTimestamp,
      oldRevision,
      newRevision: this.revision,
      result:
        selectMatchedOption !== undefined
          ? { success: true, matchedOption: selectMatchedOption }
          : { success: true },
    };
  }

  async extract(_request: ExtractionRequest): Promise<ExtractionResult> {
    const data = (await this.page.textContent('body')) || '';

    return {
      data: { text: data },
      evidence: [],
      warnings: [],
    };
  }

  async screenshot(request: ScreenshotRequest): Promise<CapturedArtifact> {
    if (
      this.engine.supportsCoordinateInput &&
      !request.fullPage &&
      (!request.format || request.format === 'png') &&
      (await this.disclosureCdp())
    ) {
      const capture = await this.coordinates().capture();
      return {
        artifactId: `screenshot-${Date.now()}`,
        type: 'screenshot',
        contentType: 'image/png',
        sizeBytes: capture.bytes.length,
        url: `/v1/artifacts/screenshot-${Date.now()}`,
        bytesBase64: capture.bytes.toString('base64'),
        coordinates: capture.coordinates,
      };
    }
    const screenshot = await this.page.screenshot({
      fullPage: request.fullPage || false,
      type: request.format || 'png',
    });

    return {
      artifactId: `screenshot-${Date.now()}`,
      type: 'screenshot',
      contentType: `image/${request.format || 'png'}`,
      sizeBytes: screenshot.length,
      url: `/v1/artifacts/screenshot-${Date.now()}`,
      // Production bug fix: this field used to be silently absent, and
      // the service's Buffer.from(undefined ?? '', 'base64') turned every
      // real screenshot into a 0-byte artifact. See CapturedArtifact's doc.
      bytesBase64: screenshot.toString('base64'),
    };
  }

  async pdf(request: PdfRequest): Promise<CapturedArtifact> {
    const buffer = await this.page.pdf({
      landscape: request.landscape || false,
      printBackground: request.printBackground || false,
    });

    return {
      artifactId: `pdf-${Date.now()}`,
      type: 'pdf',
      contentType: 'application/pdf',
      sizeBytes: buffer.length,
      url: `/v1/artifacts/pdf-${Date.now()}`,
      bytesBase64: buffer.toString('base64'),
    };
  }

  async *events(): AsyncIterable<EngineEvent> {
    while (true) {
      while (this.eventQueue.length > 0) {
        yield this.eventQueue.shift() as EngineEvent;
      }
      if (this.eventsClosed) {
        return;
      }
      await new Promise<void>((resolve) => {
        this.eventWaiters.push(resolve);
      });
    }
  }

  /** Emit download.created/finished into the event stream. */
  notifyDownloadCreated(filename: string, downloadId: string): void {
    this.enqueueEvent({
      type: 'download.created',
      timestamp: new Date().toISOString(),
      sessionId: 'unknown',
      pageId: this.id,
      data: { filename, downloadId },
    });
  }

  notifyDownloadFinished(filename: string, downloadId: string): void {
    this.enqueueEvent({
      type: 'download.finished',
      timestamp: new Date().toISOString(),
      sessionId: 'unknown',
      pageId: this.id,
      data: { filename, downloadId },
    });
  }

  /**
   * Wait for a browser load state (spec 11.1). Real waits on the real
   * engine; the service maps missed deadlines to ACTION_TIMEOUT.
   */
  async waitForLoadState(
    state: 'load' | 'domcontentloaded' | 'networkidle',
    options: { timeout?: number | undefined } = {}
  ): Promise<void> {
    await this.page.waitForLoadState(state, {
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    });
  }

  /**
   * Wait until a CSS selector is visible (the `selectorVisible` wait
   * primitive). Real locator visibility, not a sleep; the service maps
   * missed deadlines to ACTION_TIMEOUT.
   */
  async waitForSelector(selector: string, options: { timeoutMs?: number } = {}): Promise<void> {
    // Playwright reads an explicit 0 as "wait forever" - clamp to a floor.
    const timeoutMs = Math.max(1, options.timeoutMs ?? 5000);
    try {
      await this.page.locator(selector).waitFor({
        state: 'visible',
        timeout: timeoutMs,
      });
    } catch (error) {
      const failure = normalizeEngineError(error);
      throw new EngineError(
        'ACTION_TIMEOUT',
        `Selector '${selector}' did not become visible within ${timeoutMs}ms.`,
        true,
        { selector, timeoutMs, ...failure.details }
      );
    }
  }

  private closeDisclosureCdp(): void {
    this.coordinateController?.invalidate();
    this.pageFetchController?.invalidate();
    void this.disclosureCdpSession?.detach().catch(() => {});
    this.disclosureCdpSession = undefined;
  }

  async close(): Promise<void> {
    this.coordinateController?.close();
    this.pageFetchController?.close();
    this.eventsClosed = true;
    this.closeDisclosureCdp();
    this.releaseRefs();
    this.removeSelf();
    if (this.pendingDialog) {
      clearTimeout(this.pendingDialog.timer);
      this.pendingDialog = undefined;
    }
    const waiters = this.eventWaiters;
    this.eventWaiters = [];
    for (const wake of waiters) {
      wake();
    }
    // Hygiene D1: the constructor attaches 'close'/'dialog'/'load'/'console'
    // listeners (setupEventListeners) that were never explicitly removed -
    // a session churning many pages accumulated handler stubs on each
    // Playwright Page object until it was GC'd. Removed by name (not
    // page.removeAllListeners()) so Playwright's own internally-attached
    // page listeners survive - stripping those raced a context-level
    // route handler into an unhandled "route.abort: ...has been closed"
    // rejection during teardown (caught by the Obscura CDP suite).
    this.page.off('close', this.onPageClose);
    this.page.off('dialog', this.onPageDialog);
    this.page.off('load', this.onPageLoad);
    this.page.off('console', this.onPageConsole);
    this.page.off('pageerror', this.onPageError);
    this.page.off('crash', this.onPageCrashed);
    this.page.off('framenavigated', this.onFrameNavigated);
    await this.formIdentityState?.dispose().catch(() => {});
    this.formIdentityState = undefined;
    // With requests intercepted, Chromium can lose this while the page leaves for another site.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new EngineError(
              'ACTION_TIMEOUT',
              'The browser did not close the page. Close the session instead.',
              false
            )
          ),
        PAGE_CLOSE_TIMEOUT_MS
      );
    });
    try {
      await Promise.race([this.page.close(), late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
