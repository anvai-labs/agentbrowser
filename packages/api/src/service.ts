import { createHash } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import {
  compileEventReplayFilter,
  cookieSeedWarnings,
  DenialTrace,
  type DeniedHostSummary,
  denialTraceLine,
  EventReplayPatternError,
  eventReplayUrl,
  hostMatchesPattern,
  PageCostHistory,
  ScopeTraffic,
  scopeDenialDetail,
  scopeIdentityHints,
  summarizeDeniedHosts,
} from '@agentbrowser/core';
import { gatewayBudget, SessionGateway, type UpstreamProxy } from '@agentbrowser/egress-gateway';
import type { GrantService } from '@agentbrowser/grants';
import {
  attachmentIdentityKind,
  boundFetchResult,
  captureAttachmentIdentity,
  DOWNLOAD_REFUSALS,
  EVENT_REPLAY_MAX_RESPONSE_BYTES,
  eventReplayStream,
  isFilteredEventReplay,
  isNavigationFailureReason,
  isScopeDenialCode,
  MAX_PLAN_STEPS,
  type NavigationFailureReason,
  navigationFailureDetailFromParts,
  parseFetchAction,
  parseScopeBudgetTopup,
  parseViewportCapture,
  refusalFacts,
  sessionLeaseRemainingMs,
  validateEventReplaySelector,
  validateScopeAssetAmendment,
  validateSessionRequest,
} from '@agentbrowser/protocol';
import { actionGrant, describeAction } from './action-grants.js';
import type { Refusal } from './ask-operator.js';
import { applyBountyDefaults, bountyPacing } from './bounty-defaults.js';
import { DestinationAccess } from './destination-access.js';
import {
  createDownloadFolder,
  type DownloadFolder,
  type SavedDownload,
} from './download-folder.js';
import {
  allowsLarge,
  bytesOf,
  type DownloadLimits,
  downloadLimitsFromEnvironment,
  examine,
  extraTimeFor,
  type FileContent,
} from './downloaded-file.js';
import { ENGAGEMENT_ID, EngagementLedger, engagementPath } from './engagement-ledger.js';
import { evidenceLifetime } from './evidence-lifetime.js';
import { evidenceOrigins, evidenceStateDigest, filterEvidenceState } from './evidence-state.js';
import { type FileType, fileTypeOf, nameInUrl } from './file-type.js';
import {
  ATTACHED_HOST_LISTS_WARNING,
  attachRequestHasOptions,
  type CdpAttachAdmission,
  FLOOR_ATTACH_OPTIONS,
  FLOOR_OPERATOR_REQUIRED,
  handoffFloor,
  ownPortRefusal,
  requireCdpAttachAdmission,
  SCOPE_SERVICE_WORKERS,
  withFloor,
} from './floor.js';
import { handoffGrant } from './handoff-grant.js';
import { type OwnerPublication, ownerPublication } from './owner-publication.js';
import { PRODUCT_VERSION } from './product-version.js';
import {
  amendScope,
  assetChange,
  budgetChange,
  byGrant,
  byOperator,
  SCOPE_CHANGES,
  type ScopeChange,
} from './scope-amendments.js';
import { SessionAuthority } from './session-authority.js';
import {
  type ActionDecision,
  type PolicyChange,
  type PolicyEdition,
  PolicyEditions,
  type SessionRules,
} from './session-rules.js';
import {
  actingAsOperator,
  askForNewSession,
  isOrdinary,
  mayArriveSignedIn,
  mayType,
  type OnRisk,
  SiteAccess,
  takesTurn,
  worksControls,
} from './site-access.js';
/**
 * AgentBrowserService - the composition root
 *
 * Wires the real stack together: SessionCoordinator for lifecycle, an
 * injected BrowserEngine, ObservationNormalizer for semantic observations,
 * ActionExecutor for ref-based actions, NetworkPolicy for navigation egress
 * (SSRF defense on by default), and the ApprovalGate for high-risk elements.
 *
 * The service is the revision authority: it stamps normalized refs and
 * validates staleness in its own revision space, and projects engine action
 * effects into that space. Element refs are scoped to session + page and are
 * only accepted as refs - never selectors.
 */

import {
  type ApplicationAdapter,
  ApplicationAuthority,
  type ApplicationReadEvidenceSourceOptions,
  type ApplicationReceiptEvidenceSourceOptions,
  type ApplicationRequest,
  type ApplicationReviewSelector,
  captureEvidenceReviewSource,
  captureReviewDisclosure,
  composePublicationContext,
  defineApplicationReadEvidenceSource,
  defineApplicationReceiptEvidenceSource,
  type EvidenceReviewSelector,
  type EvidenceReviewSource,
  NATIVE_FORM_REVIEW_TYPE,
  type OperationJournal,
  type OperationPublication,
  type PreparedApplicationConsent,
  type PreparedApplicationOperationReview,
  type PreparedEvidenceReview,
  type PreparedReviewDisclosure,
  prepareEvidenceReview,
  runVerifiedOutcome,
  type SessionPublication,
  selectApplicationReview,
  selectEvidenceReview,
  snapshotAuthorizationInput,
  snapshotPublication,
  synchronousResult,
  TrustedEvidenceSourceRegistry,
  type TrustedVerifierRegistry,
} from '@agentbrowser/control';
import type {
  ApprovalReviewBinding,
  ArtifactMetadata,
  InMemoryTracer,
  MetricsRegistry,
  SessionContext,
  Span,
  StructuredLogger,
} from '@agentbrowser/core';
import {
  ActionExecutor,
  ActionRiskPolicy,
  type ActionRiskPolicyOptions,
  ApprovalError,
  ApprovalGate,
  type ApprovalToken,
  ArtifactStore,
  assertCookieRequestSize,
  BoundedCache,
  budgetObservation,
  canonicalJson,
  covers,
  isHighRiskEffect,
  JsonLedger,
  MAX_COOKIE_COUNT,
  MAX_COOKIE_REQUEST_BYTES,
  ObservationNormalizer,
  projectionActive,
  projectObservation,
  type RuledControl,
  SecretManager,
  SessionCoordinator,
  SessionState,
  usableHost,
} from '@agentbrowser/core';
import {
  type BrowserEngine,
  EngineError,
  type EngineEvent,
  type EnginePage,
  type EngineRequestRecord,
  type EngineSession,
  type EngineSessionOptions,
  HANDOFF_RTC_REMOVAL_INIT_SCRIPT,
  type NativeFormEvidence,
  type NormalizedCookie,
  normalizeEngineError,
  normalizeNavigationFailure,
  type ProtocolErrorCode,
  parseNativeFormEvidence,
  type RawPageState,
  type RequestPolicy,
} from '@agentbrowser/engine';
import {
  extractForms,
  extractJsonLd,
  extractLinks,
  extractMarkdown,
  extractRecords,
  extractTables,
  extractVisibleText,
  RecordsSelectorError,
  SchemaExtractor,
} from '@agentbrowser/extraction';
import {
  compileUrlPattern as compileSharedUrlPattern,
  type DestinationPolicy,
  EngagementScopePolicy,
  type EngagementScopeStatus,
  effectivePort,
  type FloorPolicy,
  type NetworkPolicy,
  SessionHostPolicy,
  scopeConfigurationIssues,
} from '@agentbrowser/policy';
import {
  type Authorizer,
  asksOnRisk,
  asksOperator,
  type CapabilityAction,
  HOSTED_RULE,
  LegacyAuthorizer,
  type OperatorAnswers,
  operatorCheck,
  UnruledRefusedAuthorizer,
} from '@agentbrowser/policy-engine';
import type {
  ActionNavigationObservation,
  EgressEnforcement,
  EventReplaySelector,
  ObservationRequest,
  OperatorApprovalView,
  OutcomeRunReport,
  OutcomeRunRequest,
  PageElement,
  PageState,
  PdfRequest,
  PlanReport,
  PolicyDecision,
  ScreenshotRequest,
  SessionEventsPage,
} from '@agentbrowser/protocol';
import {
  createOutcomeRunReportParser,
  DEFAULT_EXTRACT_MAX_BYTES,
  DELIVERED_OBSERVATION_INCLUDES,
  DELIVERED_WAIT_TYPES,
  type DeliveredExtractFormat,
  decodeWireAction,
  MAX_FORM_CONTROLS_PER_ROOT,
  parseActionNavigationObservation,
  parseExtractMaxBytes,
  parseOutcomeRunRequest,
  parseRef,
  REF_PATTERN,
  type SnapshotControl,
  snapshotJsonData,
  VERIFICATION_SNAPSHOT_LIMITS,
  validateApplicationBinding,
  validateApplicationExecute,
  validateApplicationReview,
  validateApprovalPolicy,
  validateDeliveredWaitCondition,
  validateEngagementScope,
  validateObservationRequest,
  validateScreenshotRequest,
} from '@agentbrowser/protocol';
import { runAutofill } from './autofill.js';
import {
  DownloadInspection,
  type DownloadInspector,
  type DownloadScan,
  type DownloadSubject,
  type InspectionSlot,
} from './download-inspection.js';
import {
  DownloadBudget,
  DownloadTransport,
  type DownloadTransportOptions,
} from './download-transport.js';
import { searchJournalNamespaces } from './journal-config.js';
import {
  createDefaultNetworkPolicy,
  networkPolicyFromEnvironment,
} from './network-policy-config.js';
import type { SessionPrincipal } from './session-authority.js';
import { createUploadGuard, type UploadGuard } from './upload-guard.js';

/** Typed failure carrying a protocol error code. */
export class ServiceError extends Error {
  constructor(
    public code: ProtocolErrorCode,
    message: string,
    public retryable = false,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}

/** A stored download, and where a copy was saved when the caller asked for one. */
type DownloadReceipt = ArtifactMetadata & { savedPath?: string };

/** A downloaded file that may be kept. */
interface KeptFile {
  readonly content: FileContent;
  readonly type: FileType;
  readonly scan: DownloadScan;
  readonly filename: string | undefined;
  readonly saveAs: string;
  /** Throws when the session may no longer keep it. Asked just before it appears in a folder. */
  readonly assertAllowed: () => void;
}

const withWarning = (stored: ArtifactMetadata, warning: string): DownloadReceipt => ({
  ...stored,
  warnings: [...(stored.warnings ?? []), warning],
});

const withSavedFile = (stored: ArtifactMetadata, { path, marked }: SavedDownload) => ({
  ...(marked
    ? stored
    : withWarning(stored, 'The saved file could not be marked as coming from the internet.')),
  savedPath: path,
});

interface ArtifactLabels {
  filename?: string;
  sessionId?: string;
  coordinates?: import('@agentbrowser/protocol').ViewportCapture;
  /** For the agent; never text from the page or the file. */
  warnings?: string[];
  savedBytes?: number;
}

/** A full approval gate is a limit the caller can act on, not an internal fault. */
export function approvalQuotaError(error: unknown): ServiceError | undefined {
  return error instanceof ApprovalError && error.code === 'QUOTA_EXCEEDED'
    ? new ServiceError('QUOTA_EXCEEDED', error.message, error.retryable, error.details)
    : undefined;
}

export interface ServiceSessionRequest {
  mode?: 'bounty';
  trace?: 'denials' | 'off';
  cdpAttach?: boolean;
  controlMode?: 'delegated';
  tenantId?: string;
  engine?: string;
  ttlMs?: number;
  idleTimeoutMs?: number;
  viewport?: { width: number; height: number };
  locale?: string;
  timezoneId?: string;
  headless?: boolean;
  userAgent?: string;
  /**
   * Seed cookies for the session's context, to reuse an already-authenticated
   * session (e.g. bypass an SSO / device-trust login the browser can't pass).
   */
  cookies?: NormalizedCookie[];
  /** Downloads are denied unless the session explicitly allows them. */
  allowDownloads?: boolean;
  maxDownloadBytes?: number;
  /** Per-session host rules, chained over the SSRF base (restrict-only). */
  allowedHosts?: string[];
  blockedHosts?: string[];
  approval?: import('@agentbrowser/protocol').ApprovalPolicy;
  /**
   * ADR-019: off by default. Explicit per-session acceptance that service
   * workers bypass the egress choke point, for destinations whose anti-fraud
   * tooling keys off service-worker presence.
   */
  allowServiceWorkers?: boolean;
  /**
   * T7 slice 2a: engagement scope, enforced by EngagementScopePolicy as
   * the outermost restrict-only layer of the session's policy chain.
   */
  scope?: import('@agentbrowser/protocol').EngagementScope;
  /**
   * Per-session override (1-30000ms, default 5000) for the whole-page
   * ariaSnapshot budget observe() uses before degrading to a DOM-tag-only
   * fallback. Raise it for a session known to navigate large/complex forms.
   */
  snapshotTimeoutMs?: number;
  /**
   * TD-BROWSER-16 (ADR-025 §5): mark this session as carrying operator
   * credentials. Server-side only — the wire SessionRequestSchema does not
   * accept it, and phase 6's handoff operation sets it on the session.
   */
  credentialSource?: 'operator';
}

/**
 * The operator-granted action lease (ADR-025 §5): within it, unknown-effect
 * actions on its hosts run without review — one count per action. High-risk
 * effects are never admitted by a lease. Granted only on an operator route;
 * an agent cannot request, extend or widen one.
 */
interface ActiveActionLease {
  hosts: string[];
  grantedAt: number;
  expiresAt: number;
  maxActions: number;
  remainingActions: number;
  /** The audit event fires once, at the exhaustion actually observed. */
  exhaustedLogged: boolean;
  /** The rules it was granted under. Others end it. */
  rules: string;
}

/** Lease bounds from ADR-025 §5. */
const ACTION_LEASE_MAX_HOSTS = 16;
const ACTION_LEASE_MAX_DURATION_MS = 4 * 60 * 60 * 1000;
const ACTION_LEASE_MAX_ACTIONS = 500;

/** The count/time projection of a live lease (hosts stay with the lease). */
function leaseProjection(
  lease: ActiveActionLease
): Omit<import('@agentbrowser/protocol').ActionLease, 'hosts'> {
  return {
    grantedAt: lease.grantedAt,
    expiresAt: lease.expiresAt,
    maxActions: lease.maxActions,
    remainingActions: lease.remainingActions,
  };
}

/** A page URL's hostname, or '' when unparseable (never covered — fail closed). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/\.$/, '');
  } catch {
    return '';
  }
}

export type ServiceSessionView = import('@agentbrowser/protocol').SessionView;

/** The ledger's `request` record: an allowlist of already-redacted, origin+path-only fields. */
const LEDGER_REQUEST_FIELDS = [
  'method',
  'url',
  'hostname',
  'resourceType',
  'status',
  'bytes',
  'blocked',
  'reason',
  'scope',
  'redirect',
  'detail',
  'passthrough',
  'probe',
] as const;

function ledgerRecord(ledger: EngagementLedger, record: EngineRequestRecord): void {
  if (record.type === 'request.headersInjected') {
    ledger.append(record.type, {
      url: record.data.url,
      hostname: record.data.hostname,
      headers: record.data.headers,
    });
    return;
  }
  const out: Record<string, unknown> = {
    outcome: record.type === 'request.failed' ? 'failed' : 'finished',
  };
  for (const key of LEDGER_REQUEST_FIELDS)
    if (record.data[key] !== undefined) out[key] = record.data[key];
  ledger.append('request', out);
}

/**
 * P1-6a (ADR-033): the rotation advisory as a ledger-feed entry — not a
 * request record, but queued and flushed alongside them when the ledger opens
 * late. Origin+path only; the query never reaches it.
 */
interface RotationLedgerEntry {
  type: 'auth.rotation-suspected';
  data: { refresh: string; identity: string; status: number };
}

function rotationLedgerRecord(ledger: EngagementLedger, entry: RotationLedgerEntry): void {
  ledger.append(entry.type, entry.data);
}

export interface ServicePageView {
  pageId: string;
  sessionId: string;
  status: string;
  /** Optional best-effort cached URL; may lag navigation and is not security evidence. */
  url?: string;
  title?: string;
  /** Present on popup pages: the service page id of the window.open opener. */
  openerPageId?: string;
}

/**
 * A delivered wait condition (spec 11.1 + F6/F7). Which extra field is
 * meaningful depends on `until`; the service validates that pairing before
 * anything runs.
 */
export interface ServiceWaitCondition {
  until: string;
  timeoutMs?: number | undefined;
  /** urlPattern: glob (wildcards) or a slash-delimited regex. */
  pattern?: string | undefined;
  /** selectorVisible: CSS selector polled for visibility. */
  selector?: string | undefined;
  /** minElements: minimum observed element count. */
  count?: number | undefined;
}

export interface ServiceActRequest {
  action: string;
  at?: import('@agentbrowser/protocol').CoordinatePoint;
  target?: { ref: string } | undefined;
  value?: string | undefined;
  /** Native-field comparison after one fill; no write replay. */
  expectValue?: string | undefined;
  values?: string[] | undefined;
  paths?: string[] | undefined;
  sha256?: string | undefined;
  mimeType?: string | undefined;
  deltaX?: number | undefined;
  deltaY?: number | undefined;
  key?: string | undefined;
  direction?: 'up' | 'down' | 'left' | 'right' | undefined;
  amount?: number | undefined;
  observe?: 'after' | 'none' | undefined;
  expectedRevision?: number | undefined;
  approvalToken?: string | undefined;
  /** Prompt answer for acceptDialog. */
  promptText?: string | undefined;
  /** Per-character delay for typeText keystrokes (0-1000ms). */
  delay?: number | undefined;
  /** Post-action wait condition (spec 11.1). */
  wait?: ServiceWaitCondition | undefined;
  /** Wait-action condition (the `wait` ACTION; distinct from post-action wait). */
  condition?: ServiceWaitCondition | undefined;
  /** F2: opt-in healing when the targeted control was replaced. */
  remap?: boolean | undefined;
  /**
   * TD-BROWSER-8 Phase 2: wait (before this plan step runs) until an
   * element whose name contains this substring appears - for fields
   * revealed by a prior step. Plan-step-only; never forwarded to
   * toProtocolAction. Bounded by waitMs (default 5000ms).
   */
  waitForLabel?: string | undefined;
  waitMs?: number | undefined;
  /**
   * F3: batch envelope - a bounded 1..20 step sequence run through
   * executePlan's machinery. Exclusive with `action`; when present, act()
   * dispatches to the batch path before anything reads `action`.
   */
  steps?: ServiceActRequest[] | undefined;
}

export interface ServiceActResult {
  status: 'success';
  actionId: string;
  newRevision: number;
  observation?: PageState | undefined;
  /** Why the post-action wait completed (spec 11.1). */
  waitReason?: string | undefined;
  /** Present only when the engine healed a replaced target (F2). */
  remap?: { from: string; to: string } | undefined;
  /** Evidence payload, present only for actions that produce one (upload: attached files). */
  result?: unknown;
  /** A scoped navigation was blocked while the completed action was running. */
  navigationObservation?: ActionNavigationObservation;
}

/** One step's outcome inside a batch (F3); failures are in-band. */
export interface ServiceBatchStepResult {
  step: number;
  ok: boolean;
  actionId?: string;
  /** Present when this step was healed by the opt-in remap (F2). */
  remap?: { from: string; to: string } | undefined;
  /** Per-action evidence (upload: attached files), matching single-act. */
  result?: unknown;
  navigationObservation?: ActionNavigationObservation;
  error?: string;
}

export interface ServiceBatchActResult {
  status: 'success' | 'failed';
  completed: number;
  results: ServiceBatchStepResult[];
  oldRevision: number;
  newRevision: number;
  mode: 'stable' | 'verified';
  waitReason?: string | undefined;
  observation?: PageState | undefined;
  error?: { code: string; message: string } | undefined;
}

/** Public-safe identity passed to trusted evidence-review composition. */
export interface ServiceEvidenceReviewRequest {
  readonly application?: ApplicationReviewSelector;
  readonly identity: Readonly<{
    tenant: string;
    sessionId: string;
    sessionIncarnation: string;
    pageId: string;
  }>;
  readonly source: Readonly<{
    ownerId: string;
    contract: Readonly<{ id: string; version: string }>;
  }>;
}

/** Trusted host observation scoped to the current review admission, never client supplied. */
export interface ServiceEvidenceReviewContext {
  readonly nativeForm: PreparedNativeFormRead;
}

/** Event replay envelope: the protocol's SessionEventsPage with engine events. */
export type SessionEventPage = Omit<SessionEventsPage, 'events'> & { events: EngineEvent[] };

export interface ServiceDependencies {
  defaultMode?: 'bounty';
  /** Trusted startup capability. Absent means disabled. */
  cdpAttachAdmission?: CdpAttachAdmission;
  /**
   * ADR-034: daemon host/profile hints backing the session view's
   * self-identifying `attachment` line, so an agent can verify which Chrome it
   * is driving before navigating. Hints are operator-supplied startup facts
   * (hostname basename; operator profile basename), validated against the
   * bounded protocol shape at projection time — an invalid hint omits the
   * identity rather than shipping an unverified claim. Absent means the
   * session view carries no attachment identity at all.
   */
  attachmentIdentity?: Readonly<{ hostHint: string; profileHint?: string }>;
  /**
   * TD-BROWSER-16 phase 6 (ADR-025 §3): the operator login browser, injected
   * by the server (narrow structural type — no engine dependency here). The
   * handoff floors on enabled+open and reads through it; absent means the
   * login browser is disabled and every handoff refuses.
   */
  loginBrowser?: {
    readonly isEnabled: boolean;
    readonly isOpen: boolean;
    read(): Promise<{
      cookies: Array<{
        name: string;
        value: string;
        domain: string;
        path: string;
        expires: number;
        httpOnly: boolean;
        secure: boolean;
        sameSite: string;
      }>;
      skipped: { partitioned: number; expired: number };
    }>;
  };
  /**
   * @deprecated Has no effect. Durability is never a configuration claim: it is available only
   * while an `operationJournal` is attached and open.
   */
  durableJournalAvailable?: boolean;
  /**
   * C4b (J-d): an opened durable operation journal (trusted deployment configuration, see
   * `journal-config.ts`). With it, application writes requesting `executionRequirement:
   * 'durable'` are journaled; durable is advertised and accepted only while it is open and
   * accepting. The caller owns its lifetime and closes it after `shutdown()`.
   */
  operationJournal?: OperationJournal;
  /**
   * T5 J3d (D7): namespaces rotated away from, opened read-and-recover on the same store. They
   * are searched by recovery and never take a new intent (the store refuses past the horizon).
   */
  historyJournals?: readonly { readonly namespaceId: string; readonly journal: OperationJournal }[];
  /** J3d: configured history namespaces the store refused; recovery treats them as unread. */
  refusedHistoryNamespaces?: readonly string[];
  /** Operator-owned maximum complete extraction response bytes. */
  extractMaxBytes?: number;
  approvalPolicy?: ActionRiskPolicyOptions;
  /**
   * TD-BROWSER-15: decides approvals and capability grants. Default: the
   * legacy authorizer (today's rules). An injected authorizer replaces
   * `approvalPolicy.unknownRisk` entirely (the rules still classify). Egress
   * exceptions are answered by the network policy's own hook until phase 4
   * wires one authorizer to both.
   */
  authorizer?: Authorizer;
  /**
   * TD-BROWSER-15 phase 4: the loaded policy's version, stamped on every
   * session created under it. Absent for the legacy (environment) authorizer.
   */
  policyVersion?: string;
  /**
   * TD-BROWSER-15 phase 4: true when API keys configure tenants. Without
   * keys, a caller's tenantId is a claim, not an identity, so capability
   * questions carry no tenant: the implicit `Tenant::"local"` decides.
   */
  tenantsConfigured?: boolean;
  /**
   * TD-BROWSER-15 phase 4: a loaded policy. It decides instead of `authorizer`, `policyVersion`,
   * `approvalPolicy` and `extractMaxBytes`, and about the network instead of `networkPolicy`.
   */
  policy?: PolicyEdition;
  engine: BrowserEngine;
  /**
   * TD-BROWSER-7 Phase 1: named auxiliary engines. createSession routes by
   * the request's `engine` field; unknown names fail loudly.
   */
  engines?: Record<string, BrowserEngine>;
  coordinator?: SessionCoordinator;
  normalizer?: ObservationNormalizer;
  executor?: ActionExecutor;
  networkPolicy?: NetworkPolicy;
  /** Ports of this service that no session may reach; may grow once the server listens. */
  ownPorts?: () => ReadonlySet<number>;
  /** ADR-035: give sessions their own gateway where the engine and the session allow it. */
  egressGateway?: boolean;
  /** The operator limits the size of responses, which only a check inside the browser can do. */
  limitsResponses?: boolean;
  /** ADR-035 §6: how all connections that are not nearby leave. Needs the gateway. */
  upstreamProxy?: UpstreamProxy | undefined;
  /** Which local files an agent may attach to a page. */
  uploadGuard?: UploadGuard;
  /** Unset: downloads cannot be saved to folders. */
  downloadFolder?: DownloadFolder;
  /** Default: today's small limits. */
  downloadLimits?: DownloadLimits;
  /** Operator-owned checks every downloaded file must pass, in order. */
  downloadInspectors?: readonly DownloadInspector[];
  approvalGate?: ApprovalGate;
  /** ADR-036: a human decides actions that need approval; without it the caller's token does. */
  grants?: GrantService;
  /** Risky things that no policy rule covers: `local` asks the operator, `hosted` refuses. */
  onRisk?: OnRisk;
  /** Somebody has an operator key, so a detailed review can be answered. */
  reviewers?: boolean;
  /** Secret registry; values are redacted from every service output. */
  secretManager?: SecretManager;
  /** Operator startup opt-in: disable the loopback block for local-machine
   * sessions (AGENTBROWSER_ALLOW_LOOPBACK). Present only when the operator
   * set the flag; session/request input can never reach it.
   */
  allowLoopback?: string | undefined;
  /** Operator private-IP CIDR exceptions (AGENTBROWSER_ALLOWED_CIDRS). */
  allowedPrivateCIDRs?: string | undefined;
  /** Operator startup response cap; never read from session/request input. */
  maxResponseBytes?: string | undefined;
  /** Artifact retention store; defaults to a bounded in-memory store. */
  artifactStore?: ArtifactStore;
  /** T10 M2: where engagement ledgers are written; unset refuses `scope.ledger`. */
  engagement?: import('./engagement-config.js').EngagementConfig;
  /** Payload fetcher for downloads; injectable for tests. */
  downloader?(
    url: string,
    options: DownloadTransportOptions
  ): Promise<{ bytes: Uint8Array; contentType: string }>;
  /** Operation tracer; absent means tracing is disabled. */
  tracer?: InMemoryTracer;
  /** Operation metrics; absent means metrics are disabled. */
  metrics?: MetricsRegistry;
  /** Structured operation log; absent means no operation logging. */
  logger?: StructuredLogger;
  /** Operator diagnostic sink; sanitized denial metadata only. */
  traceSink?: (line: string) => void;
  /** How often to reconcile service state with coordinator expiry (ms). */
  sweepIntervalMs?: number;
  /**
   * Operator-level session defaults (env-plumbed via bin.ts). A request
   * still overrides either per session; these just move the baseline for
   * deployments whose workloads systematically need longer (e.g. headed
   * human-in-the-loop flows vs the 10-min default idle).
   */
  defaultTtlMs?: number;
  defaultIdleTimeoutMs?: number;
  /** Trusted deployment-owned verification definitions; never populated by requests. */
  verifierRegistry?: TrustedVerifierRegistry;
  /** Trusted read-only evidence adapters paired to verifier capabilities. */
  evidenceSourceRegistry?: TrustedEvidenceSourceRegistry<ServiceOutcomeEvidenceContext>;
  /**
   * Build evidence sources after the service-owned ApplicationAuthority exists.
   * Mutually exclusive with a prebuilt evidenceSourceRegistry.
   */
  evidenceSourceRegistryProvider?: (
    sources: ServiceEvidenceSourceBuilder
  ) => TrustedEvidenceSourceRegistry<ServiceOutcomeEvidenceContext>;
  /**
   * Trusted application adapters for the shared-infra application surface.
   * The service composes the ApplicationAuthority over its own
   * SessionAuthority - bindings key on the authority's SessionControl
   * objects, so an externally built authority could never see them.
   */
  applicationAdapters?: readonly ApplicationAdapter[];
  /** J3c part 2: bound on one adapter reconcile call (default 10 s); slower counts unresolved. */
  journalReconcileTimeoutMs?: number;
  /**
   * Synchronous trusted deployment composition for public evidence reviews.
   * The returned collector may use context.nativeForm within this admission only.
   */
  evidenceReviewProvider?: (
    request: ServiceEvidenceReviewRequest,
    context: ServiceEvidenceReviewContext
  ) => { action: Record<string, unknown>; source: EvidenceReviewSource } | undefined;
}

/** Minimum context exposed to a trusted evidence adapter. */
export interface ServiceOutcomeEvidenceContext {
  readonly sessionId: string;
  readonly pageId: string;
  readonly tenantId?: string;
  readonly signal: AbortSignal;
}

/** Narrow lazy source factory; it exposes no raw authority or receipt reader. */
export interface ServiceEvidenceSourceBuilder {
  applicationReceipt(
    config: ApplicationReceiptEvidenceSourceOptions
  ): ReturnType<typeof defineApplicationReceiptEvidenceSource<ServiceOutcomeEvidenceContext>>;
  applicationRead(
    config: ApplicationReadEvidenceSourceOptions
  ): ReturnType<typeof defineApplicationReadEvidenceSource<ServiceOutcomeEvidenceContext>>;
}

/** Admission-owned reader for a bounded native form witness. */
export interface PreparedNativeFormRead {
  readonly identity: Readonly<{
    sessionId: string;
    pageId: string;
    sessionIncarnation: string;
  }>;
  assertAuthority(): void;
  readonly publication: Readonly<{ assertCurrent(): void }>;
  read(signal?: AbortSignal): Promise<NativeFormEvidence>;
}

interface PageContext {
  sessionId: string;
  enginePage: EnginePage;
  /** Service page id of the window.open opener, when adopted as a popup. */
  openerPageId?: string;
  revision: number;
  /** The last observation handed to a client, in service revision space. */
  lastObservation?:
    | {
        revision: number;
        url: string;
        engineRevision?: number;
        /** normalized ref -> engine ref */
        refMap: Map<string, string>;
        byRef: Map<string, PageElement>;
      }
    | undefined;
  /** Recent observations by revision, for sinceRevision diffs. */
  history: Map<number, ObservationSnapshot>;
}

/** A snapshot of one observation, keyed both ways for diffing. */
interface ObservationSnapshot {
  byRef: Map<string, PageElement>;
  byEngineRef: Map<string, PageElement>;
}

/** How many recent revisions per page are diffable (raised 25% from 8, 2026-10-10). */
const HISTORY_LIMIT = 10;

/** Observation options as they arrive from a route body (possibly undefined). */
export type PartialObservation = {
  mode?: ObservationRequest['mode'] | undefined;
  maxElements?: number | undefined;
  maxBytes?: number | undefined;
  sinceRevision?: number | undefined;
  continueFrom?: number | undefined;
  include?: string[] | undefined;
  /** Optional readiness wait applied BEFORE the snapshot (SPA readiness). */
  wait?: ServiceWaitCondition | undefined;
  /** Compact projection (opt-in): roles/name/scopeRef/limit/includeFields. */
  roles?: string[] | undefined;
  name?: string | undefined;
  text?: string | undefined;
  scopeRef?: string | undefined;
  limit?: number | undefined;
  includeFields?: ObservationRequest['includeFields'] | undefined;
};

/** Optional observation enrichments the stack actually delivers. */
/** Longest graceful shutdown waits for in-flight controlled runs to settle. */
const SHUTDOWN_DRAIN_MS = 30_000;

const DELIVERED_INCLUDES = new Set<string>(DELIVERED_OBSERVATION_INCLUDES);

/**
 * T5 B-dur (B2): failures KNOWN to be raised before a browser effect (a refusal, a stale or
 * missing target, a policy or approval decision, a bad request). Every other failure — a
 * timeout, a crash, an internal error, a post-effect verification gap such as
 * `ENGINE_UNSUPPORTED` "the fill may have completed", `VALUE_MISMATCH`, an untyped error — may
 * follow an effect, so it is outcome-unknown. An allowlist, so a new code is unknown by default.
 */
export const BROWSER_KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set([
  'INVALID_REQUEST',
  'INVALID_TENANT_ID',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'POLICY_DENIED',
  'APPROVAL_REQUIRED',
  'SESSION_NOT_FOUND',
  'PAGE_NOT_FOUND',
  'STALE_TARGET',
  'TARGET_NOT_FOUND',
  'TARGET_AMBIGUOUS',
  'TARGET_NOT_VISIBLE',
  'TARGET_DISABLED',
  'PLAN_WAIT_TIMEOUT',
  'OPERATION_CONFLICT',
  'SESSION_BUSY',
  'QUOTA_EXCEEDED',
]);

/**
 * Failures raised AFTER an effect was reported done (the post-action wait or observation: a click
 * that closed its page then fails the follow-up read with PAGE_NOT_FOUND). Whatever their code,
 * the effect happened, so they are outcome-unknown, never a known pre-effect failure.
 */
const postEffectFailures = new WeakSet<object>();
const afterEffect = (error: unknown): unknown => {
  if (typeof error === 'object' && error !== null) postEffectFailures.add(error);
  return error;
};

const isPostEffectFailure = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && postEffectFailures.has(error);
const carryAfterEffect = <T>(from: unknown, to: T): T =>
  typeof from === 'object' && from !== null && postEffectFailures.has(from)
    ? (afterEffect(to) as T)
    : to;

/** May a browser effect have happened before this failure? (Untyped failures: yes.) */
export const browserFailureOutcomeUnknown = (error: unknown): boolean => {
  if (typeof error === 'object' && error !== null && postEffectFailures.has(error)) return true;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code !== 'string' || !BROWSER_KNOWN_FAILURE_CODES.has(code);
};
const outcomeUnknownFailure = browserFailureOutcomeUnknown;

/**
 * Plan and batch reports whose failing step's effect is unknown. The wire report keeps only the
 * step's message, so the service remembers the fact beside the object instead of changing it.
 */
const outcomeUnknownReports = new WeakSet<object>();
const markOutcomeUnknown = <T extends object>(report: T, unknown: boolean): T => {
  if (unknown) outcomeUnknownReports.add(report);
  return report;
};

/**
 * T5 B-dur (B2): does a durable browser operation's 200 report hide an effect whose outcome is
 * unknown (a plan or batch step lost its result, or an autofill receipt is `uncertain`)? Such a
 * report is journaled in doubt, never as a known `failed`.
 */
/** A copy of a report (e.g. with warnings added) keeps the original's outcome-unknown fact. */
export function copyBrowserReport<T extends object>(source: object, copy: T): T {
  return markOutcomeUnknown(copy, outcomeUnknownReports.has(source));
}

export function browserReportOutcomeUnknown(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  if (outcomeUnknownReports.has(body)) return true;
  const receipts = (body as { receipts?: unknown }).receipts;
  return (
    Array.isArray(receipts) &&
    receipts.some((receipt) => (receipt as { status?: unknown } | null)?.status === 'uncertain')
  );
}

interface AdoptedPopup {
  pageId: string;
  enginePage: EnginePage;
  startPump: boolean;
}

const NOBODY_TO_ASK =
  'the policy wants the operator asked, and nobody can be: set AGENTBROWSER_GRANTS_FILE';
const refuseForOperator: Refusal = (code, message, details) =>
  new ServiceError(code, message, false, { review: 'operator', ...details });

/** Older adapters fall back to a live observation, never an empty or stale URL. */
const currentUrlOf = async ({ enginePage }: PageContext): Promise<string> =>
  enginePage.getUrl ? enginePage.getUrl() : (await enginePage.observe({})).url;

const RECHECK_MS = 30_000;

const UNCHECKED_ADDRESSES_WARNING =
  'The upstream proxy looks up host names, so the network policy checks names only, and not the addresses they lead to.';

/** The gateway looks each name up once and checks the address that it then uses. */
const withoutAddresses = (policy: FloorPolicy): RequestPolicy =>
  Object.create(policy, { checkResolvedAddresses: { value: undefined } });

export class AgentBrowserService {
  readonly authority: SessionAuthority;
  /**
   * Composed over this service's own SessionAuthority; without adapters
   * every application operation still fails closed (bind rejects, no
   * binding can exist), so the surface is inert until a deployment opts in.
   */
  readonly applicationAuthority: ApplicationAuthority;
  private readonly controlledContexts = new WeakSet<SessionContext>();
  private readonly cdpAttachAdmission: CdpAttachAdmission;
  private readonly bountyDefaults: { mode?: 'bounty'; ttlMs?: number; idleTimeoutMs?: number };
  private readonly scopeTraffic = new Map<string, ScopeTraffic>();
  private readonly pageCostHistory = new PageCostHistory();
  private readonly engine: BrowserEngine;
  private readonly engines: Map<string, BrowserEngine> = new Map();
  private readonly coordinator: SessionCoordinator;
  private readonly normalizer: ObservationNormalizer;
  private readonly executor: ActionExecutor;
  private readonly networkPolicy: NetworkPolicy;
  private readonly ownPorts: () => ReadonlySet<number>;
  private readonly egressGateway: boolean;
  private readonly limitsResponses: boolean;
  private readonly upstreamProxy: UpstreamProxy | undefined;
  private readonly gateways = new Set<SessionGateway>();
  private readonly gatewayConnections = gatewayBudget();
  private readonly egressEnforcement = new Map<string, EgressEnforcement>();
  private readonly uploadGuard: UploadGuard;
  private readonly downloadFolder: DownloadFolder;
  private readonly downloadLimits: DownloadLimits;
  private readonly downloadInspection: DownloadInspection;
  /** TD-BROWSER-15: operator decisions go through one seam; legacy until a policy file. */
  private readonly policies: PolicyEditions;
  private readonly policyDecidesNetwork: boolean;
  private readonly sessionRules = new Map<string, SessionRules>();
  private readonly approvalGate: ApprovalGate;
  private readonly grants: GrantService | undefined;
  private readonly onRisk: OnRisk | undefined;
  private readonly reviewers: boolean;
  private readonly destinationAccess = new Map<string, DestinationAccess>();
  private readonly siteAccess = new Map<string, SiteAccess>();
  private readonly pageTurns = new Map<string, Promise<void>>();
  private readonly secretManager: SecretManager;
  private readonly artifacts: ArtifactStore;
  private readonly downloader: ServiceDependencies['downloader'];
  private readonly downloadBudget = new DownloadBudget();
  private readonly downloads = new Map<string, DownloadTransport>();
  private shuttingDown = false;
  private readonly tracer?: InMemoryTracer;
  private readonly metrics?: MetricsRegistry;
  private readonly logger?: StructuredLogger;
  private readonly verifierRegistry: TrustedVerifierRegistry | undefined;
  private readonly evidenceSourceRegistry:
    | TrustedEvidenceSourceRegistry<ServiceOutcomeEvidenceContext>
    | undefined;
  private readonly evidenceReviewProvider: ServiceDependencies['evidenceReviewProvider'];
  private readonly operationJournal: OperationJournal | undefined;
  /**
   * J3c part 2: each adapter's opt-in reconcile, captured ONCE at construction (never re-read
   * from the caller's objects), keyed by adapter id.
   */
  private readonly reconcilers: ReadonlyMap<string, NonNullable<ApplicationAdapter['reconcile']>>;
  /** J3c part 2: how long one adapter reconcile may take before it counts as unresolved. */
  private readonly reconcileTimeoutMs: number;
  private readonly historyJournals: readonly OperationJournal[];
  private readonly refusedHistoryNamespaces: readonly string[];
  /** J3d: which journal returned each recovery record, so a write commits to its owner. */
  private readonly recordJournals = new WeakMap<object, OperationJournal>();
  /** Per-session download policy, captured at creation (denying by default). */
  private readonly sessionDownloadPolicy = new Map<
    string,
    { allowDownloads: boolean; maxDownloadBytes: number }
  >();
  /** Per-session egress chain (fast-fail + engine choke point, one verdict). */
  private readonly sessionPolicies = new Map<string, RequestPolicy>();
  private readonly sessionUserAgents = new Map<string, string>();
  private readonly sessionSeedWarnings = new Map<
    string,
    { owner: SessionContext; warnings: string[] }
  >();
  /** Each scoped session's engagement scope, for status and dry-run checks (T10 M2). */
  private readonly assetClassified = new Set<string>();
  private readonly deniedHosts = new Map<
    string,
    { hosts: DeniedHostSummary[]; truncated: boolean }
  >();
  private readonly initializingEvidence = new Set<string>();
  private readonly sessionScopes = new Map<string, EngagementScopePolicy>();
  private readonly sessionSecretDisposers = new Map<string, () => void>();
  /** Each ledgered session's engagement ledger (T10 M2). */
  private readonly sessionLedgers = new Map<string, EngagementLedger>();
  /** Ledger closes in progress, awaited by closeSession and shutdown. */
  private readonly ledgerClosings = new Map<string, Promise<void>>();
  private readonly engagement: import('./engagement-config.js').EngagementConfig | undefined;
  /** TD-15 phase 4: per-session memo disposers, cleared at close. */
  private readonly sessionPolicyDisposers = new Map<string, () => void>();
  private readonly sessionApprovalPolicies = new Map<
    string,
    import('@agentbrowser/protocol').ApprovalPolicy
  >();
  /**
   * TD-BROWSER-16 phase 5 (ADR-025 §5): sessions carrying operator
   * credentials. Set only server-side (the handoff marks it in phase 6;
   * embedders may set it on ServiceSessionRequest) — no agent-facing schema
   * accepts it. In a marked session high-risk and unknown effects need an
   * act.reviewed decision, unless an active lease covers the host.
   */
  private readonly sessionCredentialSources = new Map<string, 'operator'>();
  /** The session's own host allowlist (request + scope), for lease validation. */
  private readonly sessionHostAllowlists = new Map<string, string[]>();
  /** The operator-granted action lease per marked session; one at a time. */
  private readonly actionLeases = new Map<string, ActiveActionLease>();
  /** TD-BROWSER-16 phase 6: per-session floor inputs recorded at create. */
  private readonly sessionHandoffFacts = new Map<
    string,
    {
      allowedHosts: string[];
      scopeAllowedHosts: string[];
      pathRuleSuffixes: string[];
      allowServiceWorkers: boolean;
      cdpAttach: boolean;
      hostLists: boolean;
      controlMode?: 'delegated';
    }
  >();
  /** TD-BROWSER-16 phase 6: serializes each session's handoff end to end. */
  private readonly handoffLocks = new Map<string, Promise<unknown>>();
  /** TD-BROWSER-16 phase 6: the operator login browser (server-injected). */
  private readonly loginBrowser: NonNullable<ServiceDependencies['loginBrowser']> | undefined;
  /**
   * ADR-034: daemon host/profile hints for the session view's self-identifying
   * `attachment` line. Raw strings here; the bounded protocol capture runs at
   * projection time, so an invalid hint omits the identity (fail closed).
   */
  private readonly attachmentHints:
    | Readonly<{ hostHint: string; profileHint?: string }>
    | undefined;
  /**
   * TD-BROWSER-16 phase 6: true while the api passes no engine
   * webSocketPolicy, making deny-upgrade the deployment default. See the
   * handoff's floor.handoff.websocket guard.
   */
  private readonly webSocketPolicyDefaultDeny = true;
  private readonly controlDecisions = new BoundedCache<string, ControlDecision[]>({
    maxEntries: 256,
  });
  private readonly pages = new Map<string, PageContext>();
  private pageCounter = 0;
  /** Audit log of sessions terminated by engine crashes (TD-024). */
  private readonly crashLog: Array<{
    sessionId: string;
    reason: string;
    errorDetail?: string;
    timestamp: string;
  }> = [];
  /** Session -> event listeners, fed by per-page engine event pumps. */
  private readonly scopeTracers = new Map<string, DenialTrace>();
  private readonly scopeTraceModes = new Map<string, 'denials' | 'off'>();
  private readonly traceSink: ((line: string) => void) | undefined;
  private readonly scopeTraceDropped = new Map<string, number>();
  private readonly eventListeners = new Map<string, Set<(event: EngineEvent) => void>>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: ServiceDependencies) {
    this.traceSink = deps.traceSink;
    this.bountyDefaults = {
      ...(deps.defaultMode ? { mode: deps.defaultMode } : {}),
      ...(deps.defaultTtlMs !== undefined ? { ttlMs: deps.defaultTtlMs } : {}),
      ...(deps.defaultIdleTimeoutMs !== undefined
        ? { idleTimeoutMs: deps.defaultIdleTimeoutMs }
        : {}),
    };
    this.operationJournal = deps.operationJournal;
    this.historyJournals = (deps.historyJournals ?? []).map((entry) => entry.journal);
    this.refusedHistoryNamespaces = [...(deps.refusedHistoryNamespaces ?? [])];
    this.authority = new SessionAuthority(
      this.operationJournal !== undefined ? { journal: this.operationJournal } : {}
    );
    this.cdpAttachAdmission = deps.cdpAttachAdmission ?? 'disabled';
    this.attachmentHints = deps.attachmentIdentity;
    this.loginBrowser = deps.loginBrowser;
    const { evidenceReviewProvider, evidenceSourceRegistry, evidenceSourceRegistryProvider } = deps;
    if (evidenceReviewProvider !== undefined && typeof evidenceReviewProvider !== 'function')
      throw new Error('Invalid evidence review provider');
    this.evidenceReviewProvider = evidenceReviewProvider;
    if (evidenceSourceRegistry !== undefined && evidenceSourceRegistryProvider !== undefined)
      throw new Error('Evidence source registry and provider are mutually exclusive');
    this.applicationAuthority = new ApplicationAuthority(
      this.authority,
      deps.applicationAdapters ?? [],
      {
        consentPolicy: (review, tokenId) => this.prepareApplicationConsent(review, tokenId),
        durableWrites: this.operationJournal !== undefined,
      }
    );
    // Captured AFTER the application authority has validated every adapter (a null or duplicate
    // entry is refused there with its typed error, never a TypeError here).
    const reconcilers = new Map<string, NonNullable<ApplicationAdapter['reconcile']>>();
    for (const adapter of deps.applicationAdapters ?? []) {
      const reconcile = (adapter as { reconcile?: unknown }).reconcile;
      if (reconcile === undefined) continue;
      if (typeof reconcile !== 'function')
        throw new Error(`Application adapter ${adapter.id} has a non-function reconcile`);
      reconcilers.set(
        adapter.id,
        reconcile.bind(adapter) as NonNullable<ApplicationAdapter['reconcile']>
      );
    }
    this.reconcilers = reconcilers;
    // setTimeout fires at once for NaN, negatives or anything past 2^31-1, which would make every
    // reconcile count as unresolved: refuse such a value at construction instead.
    const reconcileTimeoutMs = deps.journalReconcileTimeoutMs ?? 10_000;
    if (
      !Number.isSafeInteger(reconcileTimeoutMs) ||
      reconcileTimeoutMs < 1 ||
      reconcileTimeoutMs > 2_147_483_647
    )
      throw new Error('journalReconcileTimeoutMs must be an integer from 1 to 2147483647');
    this.reconcileTimeoutMs = reconcileTimeoutMs;
    if (evidenceSourceRegistryProvider !== undefined) {
      if (typeof evidenceSourceRegistryProvider !== 'function')
        throw new Error('Invalid evidence source registry provider');
      const applicationAuthority = this.applicationAuthority;
      const sources: ServiceEvidenceSourceBuilder = Object.freeze({
        applicationReceipt: (config: ApplicationReceiptEvidenceSourceOptions) =>
          defineApplicationReceiptEvidenceSource<ServiceOutcomeEvidenceContext>(
            applicationAuthority,
            config
          ),
        applicationRead: (config: ApplicationReadEvidenceSourceOptions) =>
          defineApplicationReadEvidenceSource<ServiceOutcomeEvidenceContext>(
            applicationAuthority,
            config
          ),
      });
      const registry = evidenceSourceRegistryProvider(sources);
      if (
        registry !== null &&
        (typeof registry === 'object' || typeof registry === 'function') &&
        'then' in registry &&
        typeof registry.then === 'function'
      ) {
        void Promise.resolve(registry).catch(() => undefined);
        throw new Error('Evidence source registry provider must be synchronous');
      }
      if (!(registry instanceof TrustedEvidenceSourceRegistry))
        throw new Error('Evidence source registry provider returned an invalid registry');
      this.evidenceSourceRegistry = registry;
    } else {
      this.evidenceSourceRegistry = evidenceSourceRegistry;
    }
    this.onRisk = deps.onRisk;
    this.reviewers = deps.reviewers === true;
    this.policies = new PolicyEditions(
      this.withProfile(deps.policy ?? editionOfDependencies(deps)),
      deps.tenantsConfigured ?? false
    );
    this.policyDecidesNetwork = deps.policy !== undefined;
    this.engine = deps.engine;
    for (const [name, engine] of Object.entries(deps.engines ?? {})) {
      this.engines.set(name, engine);
    }
    this.coordinator =
      deps.coordinator ??
      new SessionCoordinator({
        cleanupCheckIntervalMs: 3_600_000,
        ...(deps.defaultTtlMs !== undefined ? { defaultTtlMs: deps.defaultTtlMs } : {}),
        ...(deps.defaultIdleTimeoutMs !== undefined
          ? { defaultIdleTimeoutMs: deps.defaultIdleTimeoutMs }
          : {}),
        // Hygiene G2: previously this background cleanup path had no way
        // to reach the service's injected logger and fell back to
        // console.error, invisible in a production log pipeline.
        ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      });
    this.normalizer = deps.normalizer ?? new ObservationNormalizer();
    this.executor = deps.executor ?? new ActionExecutor(this.normalizer);
    // SSRF defenses are on by default (ADR-006): loopback, private ranges and
    // cloud metadata endpoints are blocked unless a policy is injected.
    const noPorts: ReadonlySet<number> = new Set();
    const ownPorts = deps.ownPorts ?? (() => noPorts);
    // A page must not reach the gateway of another session either.
    this.ownPorts = () =>
      new Set([
        ...ownPorts(),
        ...[...this.gateways].map(({ port }) => port),
        ...[this.engine, ...this.engines.values()].flatMap((engine) => [
          ...(engine.controlPorts?.() ?? []),
        ]),
      ]);
    this.egressGateway = deps.egressGateway === true;
    this.limitsResponses = deps.limitsResponses === true;
    this.upstreamProxy = deps.upstreamProxy;
    this.downloadLimits = deps.downloadLimits ?? downloadLimitsFromEnvironment({});
    this.downloadFolder =
      deps.downloadFolder ?? createDownloadFolder({ roots: [], protectedPaths: [] });
    this.uploadGuard = deps.uploadGuard ?? createUploadGuard({ protectedPaths: [] });
    this.networkPolicy =
      deps.networkPolicy ??
      (deps.allowLoopback !== undefined ||
      deps.allowedPrivateCIDRs !== undefined ||
      deps.maxResponseBytes !== undefined
        ? networkPolicyFromEnvironment({
            AGENTBROWSER_ALLOWED_CIDRS: deps.allowedPrivateCIDRs,
            AGENTBROWSER_ALLOW_LOOPBACK: deps.allowLoopback,
            AGENTBROWSER_MAX_RESPONSE_BYTES: deps.maxResponseBytes,
          })
        : createDefaultNetworkPolicy());
    this.approvalGate =
      deps.approvalGate ??
      new ApprovalGate({
        cleanupIntervalMs: 3_600_000,
        ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      });
    this.grants = deps.grants;
    // An empty registry redacts nothing; a populated one is enforced at every
    // output boundary (observations, error messages, error details).
    this.secretManager = deps.secretManager ?? new SecretManager();
    this.artifacts = deps.artifactStore ?? new ArtifactStore();
    this.engagement = deps.engagement;
    this.downloader = deps.downloader;
    this.downloadInspection = new DownloadInspection(deps.downloadInspectors);
    this.verifierRegistry = deps.verifierRegistry;
    // Telemetry is opt-in per concern: each is wired only when provided.
    if (deps.tracer !== undefined) {
      this.tracer = deps.tracer;
    }
    if (deps.metrics !== undefined) {
      this.metrics = deps.metrics;
    }
    if (deps.logger !== undefined) {
      this.logger = deps.logger;
    }
    // Reconcile with coordinator expiry so TTL/idle lapses release service
    // state (page registry, listeners, policies) instead of leaking it.
    const sweepIntervalMs = deps.sweepIntervalMs ?? 30_000;
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepExpiredSessions(), sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  /** Drop service state for sessions the coordinator no longer tracks. */
  private sweepExpiredSessions(): void {
    const tracked = new Set<string>([
      ...this.sessionDownloadPolicy.keys(),
      ...this.eventListeners.keys(),
      ...[...this.pages.values()].map((page) => page.sessionId),
    ]);
    for (const sessionId of tracked) {
      // coordinator.get() lazily expires TTL/idle-lapsed sessions.
      if (this.coordinator.get(sessionId) === undefined) {
        // Report only the retained cause; missing history does not prove expiry.
        const cause = this.coordinator.inspectTerminal(sessionId)?.view.closeCause;
        const reason =
          cause === 'engine_disconnected'
            ? 'engine-disconnected'
            : cause === 'ttl_expired' || cause === 'idle_expired'
              ? 'session-expired'
              : 'session-ended';
        const listeners = this.eventListeners.get(sessionId);
        if (listeners !== undefined) {
          const expiredEvent: EngineEvent = {
            type: 'page.destroyed',
            timestamp: new Date().toISOString(),
            sessionId,
            data: { reason },
          };
          for (const listener of [...listeners]) {
            try {
              listener(expiredEvent);
            } catch {
              // A misbehaving listener never blocks the sweep.
            }
          }
        }
        this.deleteSessionState(sessionId);
      }
    }
  }

  /**
   * Drop every per-session/page tracked resource for a session. The one
   * place the teardown set is expressed, so a new tracked map cannot
   * reintroduce the leak class TD-BROWSER-9 (A8) closed.
   */
  private deleteSessionState(sessionId: string, expectedSecretDisposer?: () => void): void {
    this.initializingEvidence.delete(sessionId);
    this.egressEnforcement.delete(sessionId);
    this.deniedHosts.delete(sessionId);
    this.scopeTracers.delete(sessionId);
    this.scopeTraceModes.delete(sessionId);
    this.scopeTraffic.delete(sessionId);
    this.scopeTraceDropped.delete(sessionId);
    this.assetClassified.delete(sessionId);
    this.authority.remove(sessionId);
    this.downloads.get(sessionId)?.revoke(new ServiceError('SESSION_NOT_FOUND', 'Session closed'));
    this.downloads.delete(sessionId);
    for (const [pageId, page] of this.pages) {
      if (page.sessionId === sessionId) {
        this.pages.delete(pageId);
        this.churn.delete(this.churnKey(sessionId, pageId));
      }
    }
    this.sessionPolicyDisposers.get(sessionId)?.();
    this.sessionPolicyDisposers.delete(sessionId);
    this.sessionRules.get(sessionId)?.end();
    this.sessionRules.delete(sessionId);
    this.eventListeners.delete(sessionId);
    this.eventHistory.delete(sessionId);
    this.requestHistory.delete(sessionId);
    this.sessionDownloadPolicy.delete(sessionId);
    this.sessionPolicies.delete(sessionId);
    this.destinationAccess.delete(sessionId);
    this.siteAccess.delete(sessionId);
    const ledger = this.sessionLedgers.get(sessionId);
    if (ledger !== undefined) {
      this.sessionLedgers.delete(sessionId);
      const scope = this.sessionScopes.get(sessionId);
      // No traffic the ledger could miss: stop the scope before the file closes.
      scope?.stop('session closed');
      const status = scope?.status();
      const closing = ledger
        .close({ ...(status !== undefined ? { scope: status } : {}) })
        .catch(() => {})
        .finally(() => this.ledgerClosings.delete(sessionId));
      this.ledgerClosings.set(sessionId, closing);
    }
    this.sessionScopes.delete(sessionId);
    this.sessionUserAgents.delete(sessionId);
    this.sessionSeedWarnings.delete(sessionId);
    this.sessionApprovalPolicies.delete(sessionId);
    this.sessionCredentialSources.delete(sessionId);
    this.sessionHostAllowlists.delete(sessionId);
    this.actionLeases.delete(sessionId);
    this.approvalGate.releaseSession(sessionId);
    this.grants?.closeSession(sessionId);
    this.sessionHandoffFacts.delete(sessionId);
    this.handoffLocks.delete(sessionId);
    // TD-BROWSER-16 phase 2's release valve: handoff-registered values stop
    // redacting once their session is gone.
    const dispose = expectedSecretDisposer ?? this.sessionSecretDisposers.get(sessionId);
    if (
      !expectedSecretDisposer ||
      this.sessionSecretDisposers.get(sessionId) === expectedSecretDisposer
    )
      this.sessionSecretDisposers.delete(sessionId);
    if (dispose) dispose();
    else this.secretManager.clearSessionSecrets(sessionId);
  }

  /**
   * Run an operation under a span: success ends it with outcome ok, failure
   * marks it error with the protocol code. Children link to the span.
   */
  private captureOwnerPublication(sessionId?: string): OwnerPublication {
    const owner =
      sessionId === undefined ? undefined : this.coordinator.captureForCleanup(sessionId);
    const scopeOwner = sessionId === undefined ? undefined : this.sessionScopes.get(sessionId);
    const ledgerOwner = sessionId === undefined ? undefined : this.sessionLedgers.get(sessionId);
    return ownerPublication(
      () =>
        owner && sessionId !== undefined
          ? this.secretManager.captureRegisteredScopedRedactor(sessionId)
          : (input, keys = true) =>
              keys ? this.secretManager.redactUntrusted(input) : this.secretManager.redact(input),
      () => {
        scopeOwner?.stop('redaction unavailable');
        ledgerOwner?.append('recording.failed', { reason: 'redaction_unavailable' });
      }
    );
  }

  private publicationError(
    error: unknown,
    operation: string,
    publication: OwnerPublication
  ): ServiceError {
    try {
      return this.mapError(error, operation, undefined, (value, keys = true) =>
        keys ? publication.data(value) : publication.values(value)
      );
    } catch {
      const fixed = publication.failure();
      return new ServiceError(fixed.code, fixed.message, false, fixed.details);
    }
  }

  private traced<T>(
    name: string,
    attributes: Record<string, unknown>,
    operation: (span: Span | undefined) => Promise<T>
  ): Promise<T> {
    const secretScope = typeof attributes.sessionId === 'string' ? attributes.sessionId : undefined;
    const publication = this.captureOwnerPublication(secretScope);
    const span = this.tracer?.startSpan(name, publication.values(attributes));
    const startedAt = Date.now();
    return operation(span).then(
      (value) => {
        this.telemetry(name, 'ok', attributes, startedAt, undefined);
        if (span) {
          this.tracer?.endSpan(span, { outcome: 'ok' });
        }
        return value;
      },
      (error) => {
        const mapped = this.publicationError(error, name, publication);
        const code = mapped.code;
        try {
          this.telemetry(name, 'error', attributes, startedAt, code);
          if (span) {
            this.tracer?.failSpan(
              span,
              code,
              publication.values(error instanceof Error ? error.message : String(error))
            );
            this.tracer?.endSpan(span);
          }
        } catch {
          const fixed = publication.failure();
          throw carryAfterEffect(
            error,
            new ServiceError(fixed.code, fixed.message, false, fixed.details)
          );
        }
        // The mapped, redacted error keeps a post-effect mark (T5 B-dur, B2).
        throw carryAfterEffect(error, mapped);
      }
    );
  }

  /** Record metrics and a structured log line for one completed operation. */
  private telemetry(
    operation: string,
    outcome: 'ok' | 'error',
    attributes: Record<string, unknown>,
    startedAt: number,
    code: string | undefined
  ): void {
    if (this.metrics) {
      this.metrics.incrementCounter('operations_total', { operation, outcome });
      this.metrics.observe('operation_duration_ms', Date.now() - startedAt, { operation });
      if (code !== undefined) {
        this.metrics.incrementCounter('errors_total', { code });
      }
    }
    if (
      outcome === 'error' &&
      typeof attributes.sessionId === 'string' &&
      /(?:^|\.)(?:navigate|act|plan|autofill)$/.test(operation)
    ) {
      for (const hint of this.scopeTracers.get(attributes.sessionId)?.hints(performance.now()) ??
        [])
        this.publishScopeTrace(
          attributes.sessionId,
          'scope.dependency-starved',
          hint,
          typeof attributes.pageId === 'string' ? attributes.pageId : undefined
        );
    }
    if (this.logger) {
      const fields: Record<string, unknown> = this.secretManager.redact({ ...attributes, outcome });
      if (code !== undefined) {
        fields.code = code;
      }
      if (outcome === 'error') {
        this.logger.warn(operation, fields);
      } else {
        this.logger.info(operation, fields);
      }
    }
  }

  private publishScopeTrace(
    sessionId: string,
    type: 'scope.denied' | 'scope.dependency-starved',
    data: Record<string, unknown>,
    pageId?: string
  ): void {
    const owner = this.coordinator.get(sessionId);
    if (!owner || this.initializingEvidence.has(sessionId) || owner.signal.aborted) return;
    const event: EngineEvent = {
      type,
      timestamp: new Date().toISOString(),
      sessionId,
      ...(pageId ? { pageId } : {}),
      data: this.secretManager.redactUntrustedScoped(data, sessionId) as Record<string, unknown>,
    };
    try {
      const detail = event.data as Record<string, unknown>;
      const line =
        type === 'scope.denied'
          ? denialTraceLine({
              ...detail,
              timestamp: event.timestamp,
            } as import('@agentbrowser/protocol').ScopeDenialDetail & { timestamp: string })
          : `${event.timestamp} ${detail.message}`;
      if (this.traceSink) this.traceSink(line);
      else if (process.stderr.writableLength <= 64 * 1024) {
        const lost = this.scopeTraceDropped.get(sessionId) ?? 0;
        process.stderr.write(
          `${lost ? `[trace: ${lost} diagnostic lines lost to output backpressure] ` : ''}${line}\n`
        );
      } else
        this.scopeTraceDropped.set(sessionId, (this.scopeTraceDropped.get(sessionId) ?? 0) + 1);
    } catch {
      this.scopeTraceDropped.set(sessionId, (this.scopeTraceDropped.get(sessionId) ?? 0) + 1);
    }

    if (!this.canPublishEvents(sessionId, owner) || !this.recordEvent(sessionId, event)) return;
    for (const listener of [...(this.eventListeners.get(sessionId) ?? [])]) {
      if (!this.canPublishEvents(sessionId, owner)) break;
      try {
        listener(structuredClone(event));
      } catch {
        /* Listener isolation. */
      }
    }
  }

  private traceScopeDenial(
    sessionId: string,
    data: Record<string, unknown>,
    pageId?: string
  ): void {
    const tracer = this.scopeTracers.get(sessionId);
    if (!tracer) return;
    const owner = this.coordinator.get(sessionId);
    const safeData = this.secretManager.redactUntrustedScoped(data, sessionId);
    const detail =
      owner && this.canPublishEvents(sessionId, owner)
        ? tracer.note(safeData, performance.now())
        : scopeDenialDetail(safeData);
    if (detail) this.publishScopeTrace(sessionId, 'scope.denied', detail, pageId);
  }

  /**
   * Subscribe to a session's engine events (page loads, console output,
   * crashes). Returns an unsubscribe function, or undefined when the session
   * does not exist. Events are stamped with the service's session and page
   * ids before delivery.
   */
  subscribe(sessionId: string, listener: (event: EngineEvent) => void): (() => void) | undefined {
    if (!this.coordinator.get(sessionId)) {
      return undefined;
    }
    const listeners = this.eventListeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.eventListeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
    };
  }

  /** Pull a page's engine events forever, dispatching to session listeners. */
  /**
   * A3 evidence: bounded per-session event history (the spec's
   * "per-session event ledger"). Every engine event crosses pumpEvents;
   * console lines replay from here for late subscribers.
   */
  private readonly eventHistory = new Map<string, JsonLedger<EngineEvent>>();
  private static readonly EVENT_HISTORY_LIMIT = 500;
  /**
   * Request lifecycle events get their OWN bounded ledger (spec 5.1
   * network summary): a subresource-heavy page emits dozens of requests
   * per navigation, and sharing the console ledger would evict exactly
   * the console lines the replay buffer exists for.
   */
  private readonly requestHistory = new Map<string, JsonLedger<EngineEvent>>();
  private static readonly REQUEST_HISTORY_LIMIT = 1000;
  /**
   * F10 guard: a page gone wild with window.open must not translate into
   * unbounded service pages. Further popups are closed engine-side.
   */
  private static readonly MAX_POPUPS_PER_SESSION = 20;
  /**
   * F10 guard: adoption is async (it round-trips the engine's page list),
   * so concurrent page.created events would otherwise race on the
   * first-unknown-page selection. Chained per session, adoptions run in
   * event order and observe each other's registrations.
   */
  private readonly adoptionChains = new Map<string, Promise<AdoptedPopup | undefined>>();

  /**
   * T10 M2: the ledger file of one of this tenant's engagements, open or closed
   * (survives the session and restarts). NOT_FOUND for another tenant's id: the
   * path is derived from the caller's tenant, so it cannot name someone else's file.
   */
  async engagementLedgerFile(
    tenantId: string,
    engagementId: string
  ): Promise<{ path: string; bytes: number }> {
    if (this.engagement === undefined || !ENGAGEMENT_ID.test(engagementId))
      throw new ServiceError('NOT_FOUND', 'Engagement not found');
    const path = engagementPath(this.engagement.directory, tenantId, engagementId);
    const info = await lstat(path).catch(() => undefined);
    if (info === undefined || !info.isFile())
      throw new ServiceError('NOT_FOUND', 'Engagement not found');
    return { path, bytes: info.size };
  }

  private engagementIdOf(sessionId: string): { engagementId: string } | undefined {
    const ledger = this.sessionLedgers.get(sessionId);
    return ledger !== undefined ? { engagementId: ledger.engagementId } : undefined;
  }

  private recordEvent(sessionId: string, event: EngineEvent): boolean {
    const isRequest = event.type.startsWith('request.') || event.type.startsWith('scope.');
    const store = isRequest ? this.requestHistory : this.eventHistory;
    const limit = isRequest
      ? AgentBrowserService.REQUEST_HISTORY_LIMIT
      : AgentBrowserService.EVENT_HISTORY_LIMIT;
    let buffer = store.get(sessionId);
    if (buffer === undefined) {
      buffer = new JsonLedger<EngineEvent>({
        maxEntries: limit,
        maxBytes: isRequest ? 2 * 1024 * 1024 : 1024 * 1024,
        maxEntryBytes: 64 * 1024,
      });
      store.set(sessionId, buffer);
    }
    const before = buffer.stats;
    const accepted = buffer.push(event);
    if (!accepted)
      this.metrics?.incrementCounter('events_dropped_total', {
        ledger: isRequest ? 'request' : 'other',
        reason: 'oversized',
      });
    const evictions = buffer.stats.evicted - before.evicted;
    for (let index = 0; index < evictions; index++)
      this.metrics?.incrementCounter('events_evicted_total', {
        ledger: isRequest ? 'request' : 'other',
      });
    return accepted;
  }

  getSessionEventStats(sessionId: string) {
    this.requireSession(sessionId);
    const empty = { entries: 0, bytes: 0, dropped: 0, evicted: 0 };
    return {
      other: this.eventHistory.get(sessionId)?.stats ?? empty,
      request: this.requestHistory.get(sessionId)?.stats ?? empty,
    };
  }

  /**
   * Recent events for a session, oldest first per ledger. A `request.*`
   * type filter serves the request ledger; no filter returns both ledgers
   * (console/other first, then requests - cross-ledger interleaving order
   * is not preserved, documented at the route).
   */
  getSessionEvents(sessionId: string, typeFilter?: string): EngineEvent[];
  getSessionEvents(sessionId: string, options: EventReplaySelector): SessionEventPage;
  getSessionEvents(
    sessionId: string,
    input?: string | EventReplaySelector
  ): EngineEvent[] | SessionEventPage {
    this.requireSession(sessionId);
    let selector = input;
    if (selector !== undefined && typeof selector !== 'string') {
      const validated = validateEventReplaySelector(selector);
      if (!validated.ok)
        throw new ServiceError('INVALID_REQUEST', 'Invalid event replay selector.');
      selector = validated.value;
      if (isFilteredEventReplay(selector)) return this.filteredSessionEvents(sessionId, selector);
    }
    // Paging (N1 G2) applies to one stream at a time — the cursors are
    // per-stream ledger sequences. Served before materializing either ledger.
    if (
      selector !== undefined &&
      typeof selector !== 'string' &&
      (selector.since !== undefined || selector.limit !== undefined)
    ) {
      const typeFilter = selector.type;
      if (typeFilter === undefined) throw new Error('since/limit require a type filter');
      const limit = selector.limit ?? 200;
      const since = selector.since ?? -1;
      const ledger =
        typeFilter.startsWith('request.') || typeFilter.startsWith('scope.')
          ? this.requestHistory.get(sessionId)
          : this.eventHistory.get(sessionId);
      // Filter by the exact type while scanning: the cursor advances past
      // other types in the same ledger instead of returning them.
      const page = ledger?.page(since, limit, (event) => event.type === typeFilter);
      return {
        events: (page?.rows ?? []).map(({ seq, value }) => ({ ...value, seq })),
        nextCursor: page?.lastScanned ?? since,
        oldestSeq: page?.oldestSeq ?? 0,
        // A gap is relative to a cursor the caller held; a first read without
        // since asked for whatever is retained.
        gap: selector.since !== undefined && (page?.gap ?? false),
      };
    }
    const others = this.eventHistory.get(sessionId)?.toArray() ?? [];
    const requests = this.requestHistory.get(sessionId)?.toArray() ?? [];
    // Legacy positional form: an array, exactly as callers have always seen.
    // No selector at all is the merged view.
    if (selector === undefined) {
      return [...others, ...requests];
    }
    if (typeof selector === 'string') {
      if (selector.startsWith('request.') || selector.startsWith('scope.')) {
        return requests.filter((event) => event.type === selector);
      }
      return others.filter((event) => event.type === selector);
    }
    // The filtered-no-paging form returns an envelope with a sentinel cursor
    // for existing shape-agnostic callers.
    const typeFilter = selector.type;
    if (typeFilter === undefined) {
      // Over HTTP the route always builds an object selector, so `{}` is the
      // "no selector" merged view — not a filter for events with an undefined
      // type (which matches nothing).
      return { events: [...others, ...requests], nextCursor: -1 };
    }
    if (typeFilter.startsWith('request.') || typeFilter.startsWith('scope.')) {
      return { events: requests.filter((event) => event.type === typeFilter), nextCursor: -1 };
    }
    return { events: others.filter((event) => event.type === typeFilter), nextCursor: -1 };
  }

  /** One bounded retained stream, filtered only after captured-owner publication. */
  private filteredSessionEvents(
    sessionId: string,
    selector: EventReplaySelector
  ): SessionEventPage {
    const owner = this.requireSession(sessionId);
    const publication = this.captureOwnerPublication(sessionId);
    const guard = this.controlledContexts.has(owner)
      ? this.authority.outputGuard(sessionId)
      : undefined;
    const assertCurrent = () => {
      guard?.();
      if (this.coordinator.get(sessionId) !== owner || owner.signal.aborted)
        throw new ServiceError('CONTROL_REVOKED', 'Event replay owner changed.');
    };
    try {
      assertCurrent();
      const stream = eventReplayStream(selector);
      if (!stream) throw new ServiceError('INVALID_REQUEST', 'Select one event replay stream.');
      let matches: (event: EngineEvent) => boolean;
      try {
        matches = compileEventReplayFilter(selector);
      } catch (error) {
        if (error instanceof EventReplayPatternError)
          throw new ServiceError('INVALID_REQUEST', 'Invalid event URL pattern.');
        throw error;
      }
      assertCurrent();
      const ledger =
        stream === 'request'
          ? this.requestHistory.get(sessionId)
          : this.eventHistory.get(sessionId);
      const since = selector.since ?? -1;
      const filter = { version: 1 as const, stream };
      let payloadBytes = 0;
      let emitted = 0;
      const overflow = () =>
        new ServiceError('OUTPUT_TRUNCATED', 'Event replay exceeds the output budget.', false, {
          rule: 'floor.events.output',
        });
      const page = ledger?.scanPage<EngineEvent & { seq: number }>(
        since,
        selector.limit ?? 200,
        (value, seq, window) => {
          assertCurrent();
          const data = value.data === undefined ? undefined : publication.data(value.data);
          if (
            data !== undefined &&
            (data === null || typeof data !== 'object' || Array.isArray(data))
          )
            throw publication.failure();
          if (
            data &&
            (value.type.startsWith('request.') || value.type.startsWith('scope.')) &&
            Object.hasOwn(data, 'url')
          ) {
            data.url = eventReplayUrl(data.url);
          }
          const safe: EngineEvent = {
            type: value.type,
            timestamp: publication.identifier(value.timestamp),
            sessionId: publication.identifier(value.sessionId),
            ...(value.pageId !== undefined ? { pageId: publication.identifier(value.pageId) } : {}),
            ...(data !== undefined ? { data } : {}),
          };
          assertCurrent();
          // Small fixed envelope serialization accounts for cursor digit growth
          // even when the current row is skipped. Each candidate row is measured once.
          const envelopeBytes = Buffer.byteLength(
            JSON.stringify({
              events: [],
              nextCursor: seq,
              oldestSeq: window.oldestSeq,
              gap: selector.since !== undefined && window.gap,
              filter,
            }),
            'utf8'
          );
          if (envelopeBytes + payloadBytes > EVENT_REPLAY_MAX_RESPONSE_BYTES) {
            if (!emitted) throw overflow();
            return { action: 'stop' };
          }
          if (!matches(safe)) return { action: 'skip' };
          const row = { ...safe, seq };
          const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
          const addition = rowBytes + (emitted ? 1 : 0);
          if (envelopeBytes + payloadBytes + addition > EVENT_REPLAY_MAX_RESPONSE_BYTES) {
            if (!emitted) throw overflow();
            return { action: 'stop' };
          }
          payloadBytes += addition;
          emitted++;
          return { action: 'emit', value: row };
        }
      );
      assertCurrent();
      return {
        events: (page?.rows ?? []).map(({ value }) => value),
        nextCursor: page?.lastScanned ?? since,
        oldestSeq: page?.oldestSeq ?? 0,
        gap: selector.since !== undefined && (page?.gap ?? false),
        filter,
      };
    } catch (error) {
      throw this.publicationError(error, 'events.replay', publication);
    }
  }

  private canPublishEvents(sessionId: string, owner: SessionContext): boolean {
    if (this.coordinator.get(sessionId) !== owner || owner.signal.aborted) return false;
    return (
      !this.controlledContexts.has(owner) ||
      this.authority.get(sessionId)?.view().state === 'AGENT_ACTIVE'
    );
  }

  private pumpEvents(sessionId: string, pageId: string, enginePage: EnginePage): void {
    const owner = this.requireSession(sessionId);
    let publication: OwnerPublication;
    try {
      publication = this.captureOwnerPublication(sessionId);
    } catch {
      return;
    }
    let redactionLost = false;
    const redactEvent = (event: EngineEvent): EngineEvent | undefined => {
      try {
        return {
          type: event.type,
          timestamp: publication.identifier(event.timestamp),
          sessionId: publication.identifier(sessionId),
          pageId: publication.identifier(pageId),
          ...(event.data !== undefined ? { data: publication.data(event.data) } : {}),
        };
      } catch {
        redactionLost = true;
        publication.failure();
        return undefined;
      }
    };
    void (async () => {
      let sawDestroyed = false;
      try {
        for await (const event of enginePage.events()) {
          if (this.coordinator.get(sessionId) !== owner || owner.signal.aborted) break;
          let stamped = redactEvent(event);
          if (!stamped) break;
          if (stamped.type === 'page.created') {
            const adopted = await this.adoptPopupSerialized(sessionId, event.data).catch(
              () => undefined
            );
            // Public lifecycle evidence uses service handles, never adapter IDs.
            // No target is invented when an immediate-close popup is already gone.
            stamped = {
              ...stamped,
              pageId: adopted?.pageId ?? pageId,
              data: {
                openerPageId: pageId,
                phase: adopted ? 'registered' : 'unavailable',
                ...(adopted ? { pageId: adopted.pageId } : {}),
              },
            };
            if (adopted?.startPump)
              queueMicrotask(() => {
                if (this.coordinator.get(sessionId) === owner && this.pages.has(adopted.pageId))
                  this.pumpEvents(sessionId, adopted.pageId, adopted.enginePage);
              });
          } else if (stamped.type === 'page.destroyed') {
            sawDestroyed = true;
            this.reapPage(sessionId, pageId);
          }
          if (!this.canPublishEvents(sessionId, owner)) continue;
          if (!this.recordEvent(sessionId, stamped)) continue;
          const listeners = this.eventListeners.get(sessionId);
          if (listeners) {
            for (const listener of [...listeners]) {
              if (!this.canPublishEvents(sessionId, owner)) break;
              try {
                listener(structuredClone(stamped));
              } catch {
                // A misbehaving listener never breaks the stream.
              }
            }
          }
        }
      } catch {
        // The engine page went away; the pump simply ends.
      }
      // Real engines close pages without announcing it - the stream just
      // ends. Fan the declared page.destroyed so replay and WS clients see
      // the same lifecycle for every engine. Gated on an EXISTING ledger:
      // recordEvent creates on demand, so a pump outliving its session
      // (teardown or crash-recovery race) would otherwise resurrect a
      // deleted ledger with a lone synthetic event.
      if (
        !sawDestroyed &&
        !redactionLost &&
        this.eventHistory.has(sessionId) &&
        this.canPublishEvents(sessionId, owner)
      ) {
        const synthesized = redactEvent({
          type: 'page.destroyed',
          timestamp: new Date().toISOString(),
          sessionId,
          pageId,
          data: { reason: 'streamEnded' },
        });
        if (synthesized && this.recordEvent(sessionId, synthesized)) {
          const listeners = this.eventListeners.get(sessionId);
          if (listeners) {
            for (const listener of [...listeners]) {
              if (!this.canPublishEvents(sessionId, owner)) break;
              try {
                listener(structuredClone(synthesized));
              } catch {
                // A misbehaving listener never breaks the stream.
              }
            }
          }
        }
      }
      // Stream ended (page closed engine-side): drop the registry entry so
      // listPages stops reporting a dead page id.
      this.reapPage(sessionId, pageId);
    })();
  }

  /**
   * Adopt a page the engine created on its own (a popup): register it in
   * service page space under its opener and start its event pump. The
   * popup never round-trips through createPage; listPages is the client's
   * discovery path to its id.
   */
  /**
   * Serialize a session's adoptions: each page.created is adopted after the
   * previous one settles, in event order, so concurrent popups cannot race
   * on the engine page list. Never throws; the pump keeps flowing.
   */
  private adoptPopupSerialized(
    sessionId: string,
    data: unknown
  ): Promise<AdoptedPopup | undefined> {
    const previous = this.adoptionChains.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.adoptPopup(sessionId, data))
      .finally(() => {
        if (this.adoptionChains.get(sessionId) === next) {
          this.adoptionChains.delete(sessionId);
        }
      });
    this.adoptionChains.set(sessionId, next);
    return next;
  }

  private async adoptPopup(sessionId: string, data: unknown): Promise<AdoptedPopup | undefined> {
    const owner = this.requireSession(sessionId);
    const payload = data as { openerPageId?: unknown; pageId?: unknown } | null;
    const openerEnginePageId = payload?.openerPageId;
    const popupEnginePageId = payload?.pageId;
    if (typeof openerEnginePageId !== 'string' || typeof popupEnginePageId !== 'string') {
      return;
    }
    const owned = [...this.pages.entries()].filter(([, page]) => page.sessionId === sessionId);
    const opener = owned.find(([, page]) => page.enginePage.id === openerEnginePageId);
    if (opener === undefined) {
      return; // Opener already gone; nothing to attach the popup under.
    }
    // Idempotence: a replayed or raced page.created must not double-register.
    const existing = owned.find(([, page]) => page.enginePage.id === popupEnginePageId);
    if (existing)
      return { pageId: existing[0], enginePage: existing[1].enginePage, startPump: false };
    // Cap: runaway popup storms are closed engine-side, never adopted.
    const popupCount = owned.filter(([, page]) => page.openerPageId !== undefined).length;
    if (popupCount >= AgentBrowserService.MAX_POPUPS_PER_SESSION) {
      this.metrics?.incrementCounter('popups_rejected_total', { sessionId });
      this.logger?.warn('popup.cap-reached', {
        sessionId,
        cap: AgentBrowserService.MAX_POPUPS_PER_SESSION,
      });
      try {
        const engineSession = this.requireSession(sessionId).engineSession;
        const stray = (await engineSession.pages()).find((page) => page.id === popupEnginePageId);
        await stray?.close();
      } catch {
        // Engine gone or close failed; nothing further to do.
      }
      return;
    }
    let popup: EnginePage | undefined;
    try {
      const engineSession = this.requireSession(sessionId).engineSession;
      popup = (await engineSession.pages()).find((page) => page.id === popupEnginePageId);
    } catch {
      return; // The engine session is gone; nothing to adopt.
    }
    if (
      popup === undefined ||
      this.coordinator.get(sessionId) !== owner ||
      owner.signal.aborted ||
      this.pages.get(opener[0]) !== opener[1]
    ) {
      return;
    }
    const popupPageId = `pg_${++this.pageCounter}_${popup.id}`;
    this.pages.set(popupPageId, {
      sessionId,
      enginePage: this.guardPage(sessionId, popup),
      revision: 1,
      history: new Map(),
      openerPageId: opener[0],
    });
    return { pageId: popupPageId, enginePage: popup, startPump: true };
  }

  /** Drop a page's registry and churn state (page.destroyed or pump end). */
  private reapPage(sessionId: string, pageId: string): void {
    const page = this.pages.get(pageId);
    if (page?.sessionId === sessionId) {
      this.pages.delete(pageId);
    }
    this.churn.delete(this.churnKey(sessionId, pageId));
  }

  private isCrash(error: unknown): boolean {
    return normalizeEngineError(error).code === 'ENGINE_CRASHED';
  }

  /**
   * Terminate a session after an engine crash: drop its pages, remove it
   * from tracking, close the engine session best-effort, and record the
   * event for the cleanup audit.
   *
   * `errorDetail` is the underlying engine error's message (e.g. "Target
   * page, context or browser has been closed") — without it, every crash
   * looks identical in the logs and crash audit ("navigate: engine
   * crashed") regardless of what actually killed the browser.
   */
  private async recoverFromCrash(
    sessionId: string,
    reason: string,
    errorDetail?: string
  ): Promise<void> {
    // T10 M2: a ledgered session keeps its ledger open until the engine session is
    // gone, so the engine's close-time records (outcomes never observed) are kept.
    // The scope stops first: no new traffic while the session is torn down.
    const ledger = this.sessionLedgers.get(sessionId);
    const scope = this.sessionScopes.get(sessionId);
    if (ledger !== undefined) {
      scope?.stop('engine crashed');
      this.sessionLedgers.delete(sessionId);
    }
    this.deleteSessionState(sessionId);
    const terminate = () =>
      this.coordinator.terminate(sessionId, SessionState.ENGINE_CRASHED, reason).catch(() => {
        // The session may already be gone; the audit entry stands.
      });
    if (ledger === undefined) {
      await terminate();
    } else {
      // Tracked like any ledger close, so closeSession and shutdown wait for it.
      const closing = (async () => {
        await terminate();
        const status = scope?.status();
        await ledger
          .close({ crashed: true, ...(status !== undefined ? { scope: status } : {}) })
          .catch(() => {});
      })().finally(() => this.ledgerClosings.delete(sessionId));
      this.ledgerClosings.set(sessionId, closing);
      await closing;
    }
    this.metrics?.incrementCounter('sessions_crashed_total');
    this.logger?.error('session.crashed', { sessionId, reason, errorDetail });
    this.crashLog.push({
      sessionId,
      reason,
      ...(errorDetail !== undefined ? { errorDetail } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  /** Crash audit: which sessions died, why, and when. */
  getCrashLog(): ReadonlyArray<{
    sessionId: string;
    reason: string;
    errorDetail?: string;
    timestamp: string;
  }> {
    return this.crashLog;
  }

  // ---- tenant validation (lightweight security) -------------------------

  /**
   * Validate tenant ID format (lightweight security check).
   *
   * This is format validation only - it rejects obviously invalid or malicious
   * tenant IDs but does not verify authorization. Full tenant authorization is
   * tracked as TD-BROWSER-4.
   *
   * Rules:
   * - Must be non-empty if provided
   * - Must be 1-64 characters
   * - Must contain only alphanumeric characters, hyphens, and underscores
   * - Must not start or end with hyphen/underscore
   *
   * Examples of valid tenant IDs:
   * - "default"
   * - "tenant-123"
   * - "my_organization"
   * - "acme-corp_2024"
   *
   * Examples of invalid tenant IDs (rejected):
   * - "" (empty)
   * - "   " (whitespace)
   * - "../etc/passwd" (path traversal attempt)
   * - "<script>alert(1)</script>" (XSS attempt)
   * - "a".repeat(100) (too long)
   */
  private validateTenantId(tenantId: string | undefined): void {
    if (!tenantId) {
      // Empty tenant ID is allowed for backward compatibility (defaults to "default")
      return;
    }

    // Length check
    if (tenantId.length < 1 || tenantId.length > 64) {
      throw new ServiceError(
        'INVALID_TENANT_ID',
        `Tenant ID must be 1-64 characters, got ${tenantId.length}`
      );
    }

    // Format check: alphanumeric, hyphen, underscore only
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*[a-zA-Z0-9]$|^[a-zA-Z0-9]$/.test(tenantId)) {
      throw new ServiceError(
        'INVALID_TENANT_ID',
        'Tenant ID must contain only alphanumeric characters, hyphens, and underscores, and must not start or end with hyphen/underscore'
      );
    }
  }

  // ---- sessions -----------------------------------------------------------

  private scopeOf(sessionId: string): EngagementScopePolicy {
    if (!this.coordinator.get(sessionId))
      throw new ServiceError('SESSION_NOT_FOUND', `Session ${sessionId} not found`);
    const scope = this.sessionScopes.get(sessionId);
    if (scope === undefined) throw new ServiceError('NOT_FOUND', 'Session has no engagement scope');
    return scope;
  }

  /** The scope in effect, budget and denials (T10 M2); never an identity marker value. */
  getScopeStatus(sessionId: string): EngagementScopeStatus {
    return this.scopeOf(sessionId).status();
  }

  /** Shared locked preflight; callers retain their own tenant/context and grant checks. */
  private scopeAmendmentState(
    sessionId: string,
    expectedRevision: number
  ): { scope: EngagementScopePolicy; ledger: EngagementLedger } {
    const scope = this.scopeOf(sessionId);
    if ((scope.status().revision ?? 0) !== expectedRevision)
      throw new ServiceError(
        'INVALID_REQUEST',
        'Scope revision changed; re-read before approving',
        false,
        { rule: 'scope.amendment.revision' }
      );
    const ledger = this.sessionLedgers.get(sessionId);
    if (ledger?.state !== 'open')
      throw new ServiceError(
        'POLICY_DENIED',
        'Scope amendment requires an open engagement ledger',
        false,
        { scope: 'SCOPE_LEDGER_UNAVAILABLE' }
      );
    return { scope, ledger };
  }

  /** ADR-028: add hosts that pages may load their resources from. */
  async amendScopeAssets(
    sessionId: string,
    input: import('@agentbrowser/protocol').ScopeAssetAmendment,
    principal: SessionPrincipal
  ): Promise<EngagementScopeStatus> {
    return this.changeScope(sessionId, principal, () => {
      const checked = validateScopeAssetAmendment(input);
      if (!checked.ok) throw new ServiceError('INVALID_REQUEST', 'Invalid scope asset amendment');
      return assetChange(structuredClone(checked.value));
    });
  }

  /** ADR-029: a larger budget. What was spent stays spent. */
  async topUpScopeBudget(
    sessionId: string,
    input: import('@agentbrowser/protocol').ScopeBudgetTopup,
    principal: SessionPrincipal
  ): Promise<EngagementScopeStatus> {
    return this.changeScope(sessionId, principal, () => {
      try {
        return budgetChange(structuredClone(parseScopeBudgetTopup(input)));
      } catch {
        throw new ServiceError('INVALID_REQUEST', 'Invalid scope budget top-up');
      }
    });
  }

  /** The operator changes a scope directly. The owner of a session can ask for it (ADR-036). */
  private async changeScope(
    sessionId: string,
    principal: SessionPrincipal,
    parse: () => ScopeChange
  ): Promise<EngagementScopeStatus> {
    const asks = principal.actor === 'operator' ? this.grants : undefined;
    if (principal.actor !== 'human-operator' && !asks)
      throw new ServiceError(...FLOOR_OPERATOR_REQUIRED);
    const owner = this.coordinator.inspect(sessionId)?.context;
    if (!owner || owner.metadata.tenantId !== principal.tenant)
      throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
    const change = parse();
    return this.serializeHandoff(sessionId, async () => {
      const current = () => {
        if (owner.signal.aborted || this.coordinator.inspect(sessionId)?.context !== owner)
          throw new ServiceError('SESSION_NOT_FOUND', 'Session ended during amendment');
      };
      current();
      if (change.record === 'scope.amendment' && !this.assetClassified.has(sessionId))
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The selected engine cannot classify asset requests'
        );
      const chain = this.rulesOf(sessionId).identity;
      const session = { tenant: principal.tenant ?? '', sessionId, chain };
      try {
        const status = await amendScope({
          ...this.scopeAmendmentState(sessionId, change.expectedRevision),
          change,
          authorize: asks
            ? byGrant(
                asks,
                session,
                refuseForOperator,
                () => new ServiceError('INVALID_REQUEST', 'Ask for fewer hosts in one request')
              )
            : byOperator,
          evidence: { tenantId: principal.tenant, ...this.policyEvidence(sessionId) },
          current,
          notRecorded: () =>
            new ServiceError(
              'POLICY_DENIED',
              'Scope amendment could not be durably completed',
              false,
              { scope: 'SCOPE_LEDGER_UNAVAILABLE', rule: 'scope.amendment.commit' }
            ),
        });
        if (status.revision !== change.expectedRevision)
          this.grants?.outdated(sessionId, SCOPE_CHANGES);
        return status;
      } catch (error) {
        throw this.mapError(error);
      }
    });
  }

  /**
   * ADR-033 live reseed: replace a live session's cookies under the activation
   * gates. Human-operator only, tenant-bound, ledger-durable. Order is the
   * ADR's: authorization is recorded (synced) BEFORE any state change; new
   * browser input is excluded; network quiescence is established or the
   * reseed refuses with nothing changed; the auth generation kills pending
   * approvals, prepared reviewed operations and action leases BEFORE the
   * engine write; new values register as secrets before the write; completion
   * is recorded before success. Scope accounting (budget, pacing, expiry,
   * exclusions, ledger limits) is preserved verbatim — renewal is never a
   * fresh grant. A failed or undurable replacement stops the scope: the
   * session cannot act under old authority, and nothing auto-replays.
   */
  async reseedSession(
    sessionId: string,
    input: import('@agentbrowser/protocol').SessionReseedRequest,
    principal: SessionPrincipal
  ): Promise<import('@agentbrowser/protocol').SessionReseedResult> {
    if (principal.actor !== 'human-operator') throw new ServiceError(...FLOOR_OPERATOR_REQUIRED);
    const owner = this.coordinator.inspect(sessionId)?.context;
    if (!owner || owner.metadata.tenantId !== principal.tenant)
      throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
    const request = structuredClone(input);
    if (request.cookies.length > MAX_COOKIE_COUNT)
      throw new ServiceError('INVALID_REQUEST', 'Reseed exceeds the 1000-cookie bound');
    assertCookieRequestSize({ cookies: request.cookies });
    // The engine's NormalizedCookie requires explicit flags; absent wire
    // fields normalize to false / no sameSite the way every seed path does.
    const cookies: import('@agentbrowser/engine').NormalizedCookie[] = request.cookies.map(
      (cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        ...(cookie.expires !== undefined && cookie.expires !== -1
          ? { expires: cookie.expires }
          : {}),
        httpOnly: cookie.httpOnly ?? false,
        secure: cookie.secure ?? false,
        // Absent sameSite normalizes to Lax, the handoff's convention.
        sameSite: cookie.sameSite ?? 'Lax',
      })
    );
    return this.serializeHandoff(sessionId, async () => {
      const current = () => {
        if (owner.signal.aborted || this.coordinator.inspect(sessionId)?.context !== owner)
          throw new ServiceError('SESSION_NOT_FOUND', 'Session ended during reseed');
      };
      current();
      const engineSession = this.coordinator.get(sessionId)?.engineSession;
      if (
        engineSession === undefined ||
        engineSession.replaceCookies === undefined ||
        engineSession.inFlightRequests === undefined
      )
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The engine cannot reseed this session live',
          false,
          {
            rule: 'reseed.engine',
          }
        );
      // An engine that cannot see every request refuses here, before anything changes.
      await engineSession.inFlightRequests().catch((error: unknown) => {
        throw this.mapError(error);
      });
      // The engagement ledger is mandatory: an unrecordable reseed never runs.
      const { scope, ledger } = this.scopeAmendmentState(sessionId, request.expectedRevision);
      const seedSha256 = createHash('sha256')
        .update(
          canonicalJson(
            [...cookies].sort((a, b) =>
              `${a.name}\u0000${a.domain}\u0000${a.path}`.localeCompare(
                `${b.name}\u0000${b.domain}\u0000${b.path}`
              )
            )
          )
        )
        .digest('hex');
      const domains = [
        ...new Set(cookies.map((c) => c.domain.replace(/^\./, '').toLowerCase())),
      ].sort();
      // Review round 2: never SILENTLY truncate — every installed domain must
      // pass the floors, the policy decision and the durable evidence. A
      // wider renewal refuses (the handoff bounds its domain list too).
      if (domains.length > 100)
        throw new ServiceError(
          'INVALID_REQUEST',
          `Reseed spans ${domains.length} distinct domains; the bound is 100 — split the renewal`
        );
      // Review F3: the handoff's domain floors (ADR-033: seeding
      // retains all existing policy and protected-credential floors) —
      // domains usable, the session's own host entries within the reseeded
      // domains (a wrong-domain reseed would silently strip the session's
      // auth), and one policy decision per domain.
      for (const domain of domains) {
        const usable = usableHost(domain);
        if (!usable.ok)
          throw new ServiceError(
            'INVALID_REQUEST',
            `Reseed domain '${domain}' is not a usable host`
          );
      }
      const facts = this.sessionHandoffFacts.get(sessionId);
      // Review round 2 (F3): fail CLOSED on missing floor facts, and the
      // handoff's delegated-session refusal — a delegated session's operator
      // cookie renewal goes through its owner, not a direct reseed.
      if (facts === undefined || facts.controlMode === 'delegated')
        throw new ServiceError(
          'POLICY_DENIED',
          facts === undefined
            ? 'Reseed floor facts are unavailable for this session'
            : 'A delegated session cannot be reseeded directly',
          false,
          { rule: 'reseed.floors' }
        );
      // Live-acceptance refinement: coverage is judged against the domains
      // that ACTUALLY hold cookies in the current jar — the auth a wrong
      // reseed would strip. Requiring every scope host would make a
      // multi-registrable scope (e.g. vinted.com + vinted.net) forever
      // unreseedable, since image-CDN registrables carry no credentials.
      const jar = await this.coordinator.cookies(sessionId).catch(() => []);
      const held = [
        ...new Set(jar.map((cookie) => cookie.domain.replace(/^\./, '').toLowerCase())),
      ];
      for (const entry of held) {
        if (!domains.some((domain) => entry === domain || covers(domain, entry).ok))
          throw new ServiceError(
            'POLICY_DENIED',
            `The session holds cookies for '${entry}' outside the reseeded domains; renewal would silently strip them`,
            false,
            { rule: 'reseed.coverage' }
          );
      }
      const unchanged = this.rulesUnchanged(sessionId);
      for (const domain of domains) {
        const decision = this.rulesOf(sessionId).decide({
          action: 'cookie.handoff',
          context: { domain, tenantId: principal.tenant },
        });
        if (!decision.allowed)
          throw new ServiceError(
            'POLICY_DENIED',
            `Policy denies reseeding cookies for '${domain}'.`,
            false,
            { domain, rule: 'reseed.policy' }
          );
      }
      const evidence = {
        expectedRevision: request.expectedRevision,
        seedSha256,
        cookieCount: cookies.length,
        domains,
        authorizedBy: 'human-operator',
        tenantId: principal.tenant,
        ...this.policyEvidence(sessionId),
      };
      // Gate 1: durable authorization before any state change.
      await ledger.appendCritical('auth.reseed.authorized', evidence);
      let generationDone = false;
      const release = this.suspendBrowserInput(sessionId);
      try {
        current();
        // Gate 2: no admitted operation may still be draining.
        if (this.authority.busy(sessionId)) {
          ledger.append('auth.reseed.aborted', { ...evidence, stage: 'busy' });
          throw new ServiceError(
            'SESSION_BUSY',
            'An operation is still draining; retry the reseed',
            false,
            {
              rule: 'reseed.busy',
            }
          );
        }
        // Gate 3: network quiescence, bounded; a refusal changes nothing.
        const deadline = Date.now() + (request.quiescenceTimeoutMs ?? 5000);
        while (true) {
          current();
          if ((await engineSession.inFlightRequests()) === 0) break;
          if (Date.now() >= deadline) {
            ledger.append('auth.reseed.aborted', { ...evidence, stage: 'quiescence' });
            throw new ServiceError(
              'POLICY_DENIED',
              'Network quiescence was not reached; the reseed changed nothing. A never-settling request (e.g. a long-poll) keeps quiescence away — close the offending page and retry. A request a page abandoned counts for 20 seconds: wait, or raise quiescenceTimeoutMs.',
              false,
              { scope: 'RESEED_QUIESCENCE' }
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        try {
          unchanged();
        } catch (error) {
          ledger.append('auth.reseed.aborted', { ...evidence, stage: 'policy' });
          throw error;
        }
        // Gate 4: the auth generation — prepared authority dies BEFORE the write.
        const invalidated =
          this.approvalGate.invalidateSessionTokens(sessionId) +
          (this.grants?.signInChanged(sessionId) ?? 0);
        const leaseInvalidated = this.actionLeases.delete(sessionId);
        this.authority.invalidatePrepared(sessionId);
        generationDone = true;
        current();
        // Gate 5: new values are secrets before the write; old ones stay for
        // history. The renewal is operator-provided credential, exactly like
        // the handoff: the mark lands before the write, so a racing cookie
        // export is refused, never served unmarked.
        this.secretManager.registerSessionSecrets(
          sessionId,
          cookies.map((cookie) => cookie.value)
        );
        this.markOperatorCredentialSource(sessionId);
        this.rulesOf(sessionId).noteHandoff(domains);
        // Gate 6: the qualified replacement. A failure here may leave the jar
        // cleared — old authority is already gone, so the scope stops.
        try {
          await engineSession.replaceCookies(cookies);
        } catch (error) {
          // Nothing was written: the old login still stands and can continue.
          if (error instanceof EngineError && error.details?.jarUnchanged === true) {
            ledger.append('auth.reseed.aborted', { ...evidence, stage: 'drain' });
            throw this.mapError(error);
          }
          scope.stop('reseed incomplete');
          try {
            await ledger.appendCritical('auth.reseed.failed', { ...evidence, stage: 'replace' });
          } catch {
            // The scope is already stopped; the original failure is the answer.
          }
          throw this.mapError(error);
        }
        current();
        // Gate 7: the advisory answers the renewal; completion before success.
        scope.noteReseeded();
        const suspectedAfter = scope.status().authRotation?.suspected ?? false;
        try {
          await ledger.appendCritical('auth.reseed.completed', {
            ...evidence,
            invalidatedApprovals: invalidated,
            leaseInvalidated,
            suspectedAfter,
          });
        } catch {
          scope.stop('reseed incomplete');
          throw new ServiceError(
            'POLICY_DENIED',
            'The reseed could not be durably completed; the session was stopped',
            false,
            { scope: 'SCOPE_LEDGER_UNAVAILABLE', rule: 'reseed.commit' }
          );
        }
        return {
          seedSha256,
          cookies: cookies.length,
          domains,
          invalidated: { approvals: invalidated, lease: leaseInvalidated },
          authRotationSuspected: suspectedAfter,
        };
      } finally {
        release();
        // A failure before the generation bump changed no authority: nothing
        // to reconcile. After it, success paths have recorded completion and
        // failure paths stopped the scope — both durable, neither replayed.
        if (generationDone) this.coordinator.updateActivity(sessionId);
      }
    });
  }

  getScopeTraffic(sessionId: string): import('@agentbrowser/protocol').ScopeTrafficSummary {
    this.requireSession(sessionId);
    this.scopeOf(sessionId);
    const traffic = this.scopeTraffic.get(sessionId);
    if (!traffic)
      throw new ServiceError('ENGINE_UNSUPPORTED', 'Request fingerprinting unavailable');
    return traffic.summary();
  }

  getScopeDenied(sessionId: string): import('@agentbrowser/protocol').ScopeDeniedSummary {
    this.requireSession(sessionId);
    this.scopeOf(sessionId);
    const result = this.deniedHosts.get(sessionId);
    if (!result)
      throw new ServiceError(
        'ENGINE_UNSUPPORTED',
        'The selected engine cannot summarize request denials'
      );
    return structuredClone({
      hosts: [...result.hosts].sort(
        (a, b) => b.count - a.count || a.hostname.localeCompare(b.hostname)
      ),
      truncated: result.truncated,
    });
  }

  /** Dry run: would the scope rules allow this request now? Spends nothing, counts nothing. */
  checkScope(
    sessionId: string,
    request: { url: string; method?: string }
  ): { allowed: true } | { allowed: false; scope: string } {
    const scope = this.scopeOf(sessionId);
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      throw new ServiceError('INVALID_REQUEST', 'url must be an absolute http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new ServiceError('INVALID_REQUEST', 'url must be an absolute http(s) URL');
    return scope.check({ url: parsed.href, ...(request.method ? { method: request.method } : {}) });
  }

  async createSession(
    requestInput: ServiceSessionRequest,
    initialize?: (id: string, engineSession: EngineSession) => Promise<void>
  ): Promise<ServiceSessionView> {
    const input = applyBountyDefaults(requestInput, this.bountyDefaults);
    if (input.trace !== undefined && input.trace !== 'denials' && input.trace !== 'off')
      throw new ServiceError('INVALID_REQUEST', 'trace must be denials or off');
    if (input.trace === 'denials' && !input.scope)
      throw new ServiceError(
        'INVALID_REQUEST',
        'Denial tracing requires a contained engagement scope',
        false,
        { rule: 'scope.trace.required' }
      );
    const traceMode =
      input.trace ??
      (input.scope && (input.mode === 'bounty' || input.scope.program) ? 'denials' : 'off');
    if (
      input.userAgent !== undefined &&
      (typeof input.userAgent !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(input.userAgent))
    )
      throw new ServiceError(
        'INVALID_REQUEST',
        'userAgent must be 1–512 printable ASCII bytes',
        false,
        { rule: 'scope.userAgent.invalid' }
      );
    if (
      input.allowDownloads &&
      (input.userAgent !== undefined || input.scope?.requestHeaders !== undefined)
    )
      throw new ServiceError(
        'INVALID_REQUEST',
        'Research traffic identity is not supported by service-side downloads',
        false,
        { rule: 'scope.identity.downloads' }
      );
    let cookies: ServiceSessionRequest['cookies'];
    if (input.cookies !== undefined) {
      try {
        assertCookieRequestSize(input.cookies);
        if (
          !Array.isArray(input.cookies) ||
          input.cookies.length > MAX_COOKIE_COUNT ||
          !validateSessionRequest({ cookies: input.cookies }).ok
        )
          throw new Error('Invalid seed');
        cookies = JSON.parse(JSON.stringify(input.cookies)) as NonNullable<
          ServiceSessionRequest['cookies']
        >;
      } catch {
        throw new ServiceError('INVALID_REQUEST', 'Invalid or oversized cookie seed');
      }
    }
    const request = {
      ...input,
      ...(cookies ? { cookies } : {}),
      ...(input.approval ? { approval: { ...input.approval } } : {}),
    };
    if (
      request.approval?.review !== undefined &&
      (request.approval.review !== 'operator' ||
        request.controlMode !== 'delegated' ||
        !request.tenantId)
    )
      throw new ServiceError('INVALID_REQUEST', 'Operator review requires a controlled session');
    if (request.scope !== undefined) {
      // In-process embedders never cross the REST validator: an unknown scope
      // field is refused here too, never ignored (it would widen the engagement).
      const scopeCheck = validateEngagementScope(request.scope);
      if (!scopeCheck.ok)
        throw new ServiceError(
          'INVALID_REQUEST',
          `Invalid engagement scope: ${scopeCheck.issues
            .slice(0, 3)
            .map((issue) => `${issue.path || '/'} ${issue.message}`)
            .join('; ')}`,
          false,
          { rule: 'scope.invalid' }
        );
      // A rule that binds no allowed host would leave that host unrestricted: refuse it.
      const issues = scopeConfigurationIssues(request.scope);
      if (issues.length > 0)
        throw new ServiceError(
          'INVALID_REQUEST',
          `Engagement scope cannot be enforced as written: ${issues.slice(0, 3).join('; ')}`,
          false,
          {
            rule: issues.some((issue) => issue.startsWith('requestHeaders'))
              ? 'scope.requestHeaders.invalid'
              : issues.some((issue) => issue.startsWith('assetHosts'))
                ? 'scope.assets.invalid'
                : 'scope.unbound',
          }
        );
    }
    if (request.approval !== undefined) {
      const approvalCheck = validateApprovalPolicy(request.approval);
      if (!approvalCheck.ok)
        throw new ServiceError(
          'INVALID_REQUEST',
          `Invalid approval policy: ${approvalCheck.issues
            .slice(0, 3)
            .map((issue) => `${issue.path || '/'} ${issue.message}`)
            .join('; ')}`,
          false,
          { rule: 'approval.invalid' }
        );
    }
    if (request.scope !== undefined && request.allowServiceWorkers === true)
      throw new ServiceError(...SCOPE_SERVICE_WORKERS);
    if (request.scope?.ledger === true && this.engagement === undefined)
      throw new ServiceError(
        'INVALID_REQUEST',
        'An engagement ledger needs the operator to configure AGENTBROWSER_ENGAGEMENT_DIR.',
        false,
        { rule: 'scope.ledger.unconfigured' }
      );
    // Fail closed: a lane the ledger cannot record is refused, not left unrecorded.
    if (request.scope?.ledger === true && request.allowDownloads === true)
      throw new ServiceError(
        'INVALID_REQUEST',
        'An engagement ledger does not record service-side downloads; create the ledgered session without allowDownloads.',
        false,
        { rule: 'scope.ledger.downloads' }
      );

    if (request.cdpAttach === true) {
      if (attachRequestHasOptions(request, this.engine.name))
        throw new ServiceError(...FLOOR_ATTACH_OPTIONS);
      try {
        requireCdpAttachAdmission(this.cdpAttachAdmission);
      } catch (error) {
        throw this.mapError(error);
      }
      if ((await this.engine.capabilities()).supportsCdpAttach !== true)
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The configured engine does not support operator attachment.',
          false,
          { reason: 'CDP_ATTACH_UNSUPPORTED' }
        );
    }
    // Validate tenant ID format (lightweight security)
    this.validateTenantId(request.tenantId);

    const rules = this.policies.begin(request.tenantId);
    const create = async () => {
      if (this.shuttingDown)
        throw new ServiceError('SESSION_NOT_FOUND', 'Service is shutting down');
      // Snapshot before awaiting engine creation; all session consumers share it.
      // With a policy file loaded (TD-15 phase 4), each session's policy is
      // the floor plus the tenant-bound authorizer's exceptions, memoized.
      let recordOwnerId: string | undefined;
      const sharedPolicy = this.policyDecidesNetwork
        ? rules.networkPolicy()
        : request.allowDownloads
          ? this.networkPolicy.snapshot()
          : this.networkPolicy;
      const asking = this.grants;
      const grantOwner = <Id>(sessionId: Id) => ({
        tenant: request.tenantId ?? '',
        sessionId,
        get chain() {
          return rules.identity;
        },
      });
      // A scope or bounty session reaches only what its rules allow.
      const access =
        asking &&
        (this.onRisk === 'ask' || this.policyDecidesNetwork) &&
        !request.scope &&
        request.mode !== 'bounty'
          ? new DestinationAccess(
              asking,
              grantOwner(() => recordOwnerId),
              this.onRisk === 'ask'
            )
          : undefined;
      const basePolicy = access
        ? sharedPolicy.withExceptions((exceptions) => access.exceptions(exceptions))
        : sharedPolicy;
      const engineRequest: EngineSessionOptions & { engine: 'auto' } = { engine: 'auto' };
      if (request.cdpAttach === true) engineRequest.cdpAttach = true;
      engineRequest.downloadPolicy = {
        allow: request.allowDownloads ?? false,
        maxBytes: this.downloadLimitFor(request),
      };
      const engine = this.resolveEngine(request.engine);
      const capabilities = await engine.capabilities();
      if (request.scope?.assetHosts?.length && capabilities.assetRequestClassification !== true)
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The selected engine cannot classify static asset requests',
          false,
          { rule: 'scope.assets.engine' }
        );
      if (
        request.scope?.requestHeaders !== undefined &&
        capabilities.requestHeaderInjection !== true
      )
        throw new ServiceError(
          'INVALID_REQUEST',
          'The selected engine cannot inject scope request headers',
          false,
          { rule: 'scope.requestHeaders.engine' }
        );
      if (request.userAgent !== undefined && capabilities.userAgentOverride !== true)
        throw new ServiceError(
          'INVALID_REQUEST',
          'The selected engine cannot override userAgent',
          false,
          { rule: 'scope.userAgent.engine' }
        );
      // T10 M2: the ledger is fed by the engine's request recorder, which sees every
      // outcome (any page, popup or worker) before page attribution. Records that
      // arrive before the ledger file is open are held and flushed in order.
      const ledgerFeed =
        request.scope?.ledger === true
          ? {
              ledger: undefined as EngagementLedger | undefined,
              pending: [] as Array<EngineRequestRecord | RotationLedgerEntry>,
            }
          : undefined;
      if (traceMode === 'denials' && capabilities.requestRecording !== true)
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The engine cannot stream scope denials',
          false,
          { rule: 'scope.trace.engine' }
        );
      let traceSessionId: string | undefined;
      let recordOwnerContext: SessionContext | undefined;
      let recordRedactor: ((input: unknown) => unknown) | undefined;
      let disposeSecrets: (() => void) | undefined;
      let recordingFailed = false;
      const denied = { hosts: [] as DeniedHostSummary[], truncated: false };
      if (ledgerFeed && capabilities.requestRecording !== true)
        throw new ServiceError(
          'INVALID_REQUEST',
          'The selected engine cannot keep an engagement ledger',
          false,
          { rule: 'scope.ledger.engine' }
        );
      if (request.scope && capabilities.requestRecording === true) {
        engineRequest.requestRecorder = (record) => {
          if (recordingFailed) return;
          let safeData: unknown;
          try {
            if (!recordRedactor && recordOwnerId)
              recordRedactor = this.secretManager.captureRegisteredScopedRedactor(recordOwnerId);
            safeData = recordRedactor
              ? recordRedactor(record.data)
              : recordOwnerId
                ? this.secretManager.redactUntrustedScoped(record.data, recordOwnerId)
                : this.secretManager.redactUntrusted(record.data);
          } catch {
            recordingFailed = true;
            if (scopedPolicy instanceof EngagementScopePolicy)
              scopedPolicy.stop('request recording unavailable');
            ledgerFeed?.ledger?.append('recording.failed', { reason: 'redaction_unavailable' });
            return;
          }
          const redacted: EngineRequestRecord = {
            ...record,
            data: safeData as Record<string, unknown>,
          };
          const currentOwner =
            traceSessionId !== undefined &&
            recordOwnerContext !== undefined &&
            this.coordinator.captureForCleanup(traceSessionId) === recordOwnerContext;
          if (currentOwner && traceSessionId && record.type !== 'request.headersInjected')
            this.scopeTraffic
              .get(traceSessionId)
              ?.note(
                redacted.data,
                record.type === 'request.failed' && isScopeDenialCode(redacted.data.scope),
                this.sessionScopes.get(traceSessionId)?.status()
              );
          if (currentOwner && traceSessionId && record.type === 'request.failed')
            this.traceScopeDenial(traceSessionId, redacted.data);
          // P1-6a (ADR-033): advisory rotation detection. One event per
          // session when a refresh bounce is followed by a 401/403 on the
          // identity endpoint; the status hint is set either way, the ledger
          // event only when a ledger runs.
          if (currentOwner && traceSessionId && record.type !== 'request.headersInjected') {
            const advisory = this.sessionScopes
              .get(traceSessionId)
              ?.noteOutcome(record.type, redacted.data);
            if (advisory !== undefined) {
              const entry: RotationLedgerEntry = {
                type: advisory.event,
                data: {
                  refresh: advisory.refresh,
                  identity: advisory.identity,
                  status: advisory.status,
                },
              };
              if (ledgerFeed?.ledger) rotationLedgerRecord(ledgerFeed.ledger, entry);
              else if (ledgerFeed) ledgerFeed.pending.push(entry);
            }
          }
          for (const entry of summarizeDeniedHosts([redacted]).hosts) {
            const previous = denied.hosts.find((row) => row.hostname === entry.hostname);
            if (previous) {
              previous.count += entry.count;
              for (const [code, n] of Object.entries(entry.codes))
                previous.codes[code] = (previous.codes[code] ?? 0) + n;
              for (const [type, n] of Object.entries(entry.resourceTypes))
                previous.resourceTypes[type] = (previous.resourceTypes[type] ?? 0) + n;
            } else if (denied.hosts.length < 256) denied.hosts.push(entry);
            else denied.truncated = true;
          }
          if (ledgerFeed?.ledger) ledgerRecord(ledgerFeed.ledger, redacted);
          else if (ledgerFeed) ledgerFeed.pending.push(redacted);
        };
      }
      // TD-BROWSER-15: every capability this session asks for must be granted.
      // After the shutdown check and engine resolution, so those refusals keep
      // their precedence, and inside the trace, so denials are recorded.
      // Headed is what the session gets, not only what it asks: an always-
      // headed engine (Safari, ADR-011) is headed unless headless is demanded.
      const alwaysHeaded = (await engine.capabilities()).alwaysHeaded === true;
      for (const [action, requested] of [
        ['cdp.attach', request.cdpAttach === true],
        ['downloads', request.allowDownloads === true],
        ['serviceWorkers', request.allowServiceWorkers === true],
        ['cookie.seed', (request.cookies?.length ?? 0) > 0],
        [
          'session.headed',
          request.headless === false || (alwaysHeaded && request.headless !== true),
        ],
      ] as const) {
        if (requested) {
          this.requireCapability(action, rules);
          rules.granted.add(action);
        }
      }
      const askForThese = (how: 'find' | 'take') => {
        if (!asking) return;
        // Downloads are asked about one site at a time, when they are made.
        for (const action of rules.granted)
          if (action !== 'downloads' && action !== 'cookie.export' && this.isAsked(action, rules)) {
            askForNewSession(asking, grantOwner(undefined), action, refuseForOperator, how);
            if (how === 'take') rules.approved.add(action);
          }
      };
      askForThese('find');
      if (request.viewport !== undefined) engineRequest.viewport = request.viewport;
      if (request.locale !== undefined) engineRequest.locale = request.locale;
      if (request.timezoneId !== undefined) engineRequest.timezoneId = request.timezoneId;
      if (request.headless !== undefined) engineRequest.headless = request.headless;
      if (request.userAgent !== undefined) engineRequest.userAgent = request.userAgent;
      if (request.cookies !== undefined) engineRequest.cookies = request.cookies;
      if (request.allowServiceWorkers !== undefined)
        engineRequest.allowServiceWorkers = request.allowServiceWorkers;
      if (request.snapshotTimeoutMs !== undefined)
        engineRequest.snapshotTimeoutMs = request.snapshotTimeoutMs;

      // Per-session chain: session rules restrict; the SSRF base always runs.
      const hostPolicy =
        request.allowedHosts !== undefined || request.blockedHosts !== undefined
          ? new SessionHostPolicy(basePolicy, {
              ...(request.allowedHosts !== undefined ? { allowedHosts: request.allowedHosts } : {}),
              ...(request.blockedHosts !== undefined ? { blockedHosts: request.blockedHosts } : {}),
            })
          : basePolicy;
      // T7 slice 2a: the engagement scope is the outermost restrict-only
      // layer — hosts/paths/methods/identities/time/budget over the whole
      // chain, per request and per redirect hop.
      const scopedPolicy: SessionHostPolicy | NetworkPolicy | EngagementScopePolicy =
        request.scope !== undefined
          ? new EngagementScopePolicy(hostPolicy, request.scope)
          : hostPolicy;
      // TD-BROWSER-15 phase 0: the metadata floor wraps the whole chain, so it
      // holds whatever policy was injected (ADR-024 §1).
      const pacing =
        request.mode === 'bounty' && !request.cdpAttach && !request.scope
          ? bountyPacing(scopedPolicy)
          : undefined;
      const sessionPolicy = withFloor(
        pacing?.policy ?? scopedPolicy,
        this.ownPorts,
        this.upstreamProxy?.names === 'proxy'
      );

      const enforcement: EgressEnforcement = request.cdpAttach
        ? 'preflight'
        : alwaysHeaded
          ? 'none'
          : this.egressGateway &&
              capabilities.egressProxy === true &&
              sessionPolicy.checkDestination !== undefined
            ? // What a connection does not show: paths, and how many requests or bytes.
              request.scope ||
              pacing ||
              this.limitsResponses ||
              rules.maxResponseBytes !== undefined
              ? 'gateway+routed'
              : 'gateway'
            : 'routed';
      if (!enforcement.endsWith('routed')) rules.noteUnmeasured();
      // Connecting directly would pass by the proxy that the operator has to use.
      if (this.upstreamProxy && !enforcement.startsWith('gateway') && !request.cdpAttach)
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'This browser cannot use the upstream proxy',
          false,
          { reason: 'UPSTREAM_PROXY_UNSUPPORTED' }
        );
      const gateway =
        enforcement === 'gateway' || enforcement === 'gateway+routed'
          ? await this.openGateway(sessionPolicy, () => recordOwnerId)
          : undefined;
      let allocation: Awaited<ReturnType<SessionCoordinator['createOwned']>>;
      try {
        allocation = await this.coordinator.createOwned(
          {
            ...engineRequest,
            ...(request.tenantId !== undefined ? { tenantId: request.tenantId } : {}),
            ...(request.ttlMs !== undefined ? { ttlMs: request.ttlMs } : {}),
            ...(request.idleTimeoutMs !== undefined
              ? { idleTimeoutMs: request.idleTimeoutMs }
              : {}),
            ...(enforcement !== 'gateway'
              ? { requestPolicy: gateway ? withoutAddresses(sessionPolicy) : sessionPolicy }
              : {}),
            ...(gateway ? { egressProxy: gateway.forBrowser() } : {}),
          },
          engine,
          (sessionId) => {
            recordOwnerId = sessionId;
            try {
              disposeSecrets = this.secretManager.initializeSessionSecrets(
                sessionId,
                (request.cookies ?? []).map((cookie) => cookie.value)
              );
              recordRedactor = this.secretManager.captureRegisteredScopedRedactor(sessionId);
              recordRedactor?.('');
            } catch {
              recordingFailed = true;
              if (scopedPolicy instanceof EngagementScopePolicy)
                scopedPolicy.stop('credential redaction unavailable');
              throw new ServiceError('INTERNAL', 'Credential-safe session initialization failed');
            }
          }
        );
      } catch (error) {
        await gateway?.close();
        let failure: ServiceError;
        try {
          failure = this.mapError(error, 'session.create', recordOwnerId, recordRedactor);
        } catch {
          failure = new ServiceError('INTERNAL', 'Credential-safe session initialization failed');
        } finally {
          try {
            pacing?.stop();
          } finally {
            disposeSecrets?.();
          }
        }
        throw failure;
      }

      const { response: session, context } = allocation;
      if (gateway) {
        const end = () => void gateway.close();
        if (!context || context.signal.aborted) end();
        else context.signal.addEventListener('abort', end, { once: true });
      }
      recordOwnerContext = context;
      try {
        if (recordingFailed)
          throw new ServiceError('INTERNAL', 'Credential-safe request recording is unavailable');
        if (request.cookies?.length && recordOwnerId !== session.sessionId)
          throw new ServiceError(
            'INTERNAL',
            'Cookie owner was not initialized before engine allocation'
          );
        const inspection = this.coordinator.inspect(session.sessionId);
        if (
          this.shuttingDown ||
          !context ||
          inspection?.context !== context ||
          context.signal.aborted
        ) {
          throw new ServiceError('SESSION_NOT_FOUND', 'Session ended during creation');
        }
        // Nothing may run under the belief that the gateway decides when it does not.
        if (gateway && context.engineSession.egressProxied !== true)
          throw new ServiceError('INTERNAL', 'The browser did not accept its gateway');
        askForThese('take');
        // A late old allocation must not publish cleanup into a replacement
        // owner's textual session id. Fence every owner-indexed publication.
        if (disposeSecrets) this.sessionSecretDisposers.set(session.sessionId, disposeSecrets);
        if (initialize) this.initializingEvidence.add(session.sessionId);
        if (request.allowDownloads)
          this.downloads.set(
            session.sessionId,
            new DownloadTransport(
              {
                policy: sessionPolicy,
                budget: this.downloadBudget,
                admission: this.downloadBudget.connections.createSessionScope(8, context.signal),
                onlyOwnSizeLimit: this.downloadLimits.chosen,
                signal: context.signal,
                onOutcome: (outcome) => {
                  const fields = this.secretManager.redact({
                    sessionId: session.sessionId,
                    ...outcome,
                  });
                  if (outcome.outcome === 'error') this.logger?.warn('download.transport', fields);
                  else this.logger?.info('download.transport', fields);
                },
                onCleanupFailure: (fields) =>
                  this.logger?.warn(
                    'download.cleanup-failed',
                    this.secretManager.redact({ sessionId: session.sessionId, ...fields })
                  ),
              },
              {
                ...(this.downloader ? { fetch: this.downloader } : {}),
                upstream: this.upstreamProxy,
              }
            )
          );

        if (request.controlMode === 'delegated') {
          this.authority.register(session.sessionId, request.tenantId ?? '', context.signal);
          this.controlledContexts.add(context);
        }

        this.sessionDownloadPolicy.set(session.sessionId, {
          allowDownloads: request.allowDownloads === true,
          maxDownloadBytes: this.downloadLimitFor(request),
        });
        this.sessionPolicies.set(session.sessionId, sessionPolicy);
        this.sessionRules.set(session.sessionId, rules);
        this.egressEnforcement.set(session.sessionId, enforcement);
        if (access) this.destinationAccess.set(session.sessionId, access);
        if (asking || this.onRisk === 'refuse')
          this.siteAccess.set(
            session.sessionId,
            new SiteAccess(
              asking,
              grantOwner(session.sessionId),
              refuseForOperator,
              mayArriveSignedIn(request),
              this.onRisk
            )
          );
        traceSessionId = session.sessionId;
        if (request.scope || request.trace !== undefined)
          this.scopeTraceModes.set(session.sessionId, traceMode);
        if (request.scope && capabilities.requestRecording === true)
          this.scopeTraffic.set(session.sessionId, new ScopeTraffic(request.scope));
        if (traceMode === 'denials' && request.scope)
          this.scopeTracers.set(session.sessionId, new DenialTrace(request.scope.allowedHosts));
        if (capabilities.assetRequestClassification === true)
          this.assetClassified.add(session.sessionId);
        if (request.scope && capabilities.requestRecording === true)
          this.deniedHosts.set(session.sessionId, denied);
        if (request.userAgent !== undefined)
          this.sessionUserAgents.set(session.sessionId, request.userAgent);
        const seedWarnings = cookieSeedWarnings(request.cookies);
        if (seedWarnings.length)
          this.sessionSeedWarnings.set(session.sessionId, {
            owner: context,
            warnings: seedWarnings,
          });
        if (scopedPolicy instanceof EngagementScopePolicy)
          this.sessionScopes.set(session.sessionId, scopedPolicy);
        if (
          request.scope?.ledger === true &&
          this.engagement !== undefined &&
          scopedPolicy instanceof EngagementScopePolicy
        ) {
          const scope = scopedPolicy;
          const ledger = await EngagementLedger.open(
            {
              directory: this.engagement.directory,
              maxBytes: this.engagement.maxBytes,
              tenantId: request.tenantId ?? '',
              onUnavailable: (reason) => scope.stop(reason === 'full' ? 'full' : 'write failed'),
            },
            {
              sessionId: session.sessionId,
              ...(request.tenantId !== undefined ? { tenantId: request.tenantId } : {}),
              product: PRODUCT_VERSION,
              scope: scope.status(),
              ...(request.userAgent !== undefined ? { userAgent: request.userAgent } : {}),
            }
          ).catch(() => {
            // The outer cleanup discards only this captured allocation. A
            // reused textual id must never close a replacement session here.
            throw new ServiceError(
              'INTERNAL',
              'The engagement ledger could not be opened; the session was closed.',
              false,
              { rule: 'scope.ledger.unavailable' }
            );
          });
          if (
            this.shuttingDown ||
            this.coordinator.captureForCleanup(session.sessionId) !== context ||
            context.signal.aborted
          ) {
            await ledger.close({ cause: 'creation_failed' }).catch(() => {});
            throw new ServiceError('SESSION_NOT_FOUND', 'Session ended during creation');
          }
          this.sessionLedgers.set(session.sessionId, ledger);
          if (ledgerFeed !== undefined) {
            for (const entry of ledgerFeed.pending.splice(0)) {
              if (entry.type === 'auth.rotation-suspected') rotationLedgerRecord(ledger, entry);
              else ledgerRecord(ledger, entry);
            }
            ledgerFeed.ledger = ledger;
          }
        }
        if (pacing !== undefined)
          this.sessionPolicyDisposers.set(session.sessionId, () => pacing.stop());
        this.sessionApprovalPolicies.set(session.sessionId, { ...request.approval });
        // TD-BROWSER-16 phase 5: the marking and the session's own allowlist
        // (request + engagement scope), which bounds any lease the operator
        // grants later.
        if (request.credentialSource === 'operator')
          this.sessionCredentialSources.set(session.sessionId, 'operator');
        const allowlist = [...(request.allowedHosts ?? []), ...(request.scope?.allowedHosts ?? [])];
        // An attached session cannot enforce its list, so the list cannot bound a lease either.
        if (allowlist.length > 0 && request.cdpAttach !== true)
          this.sessionHostAllowlists.set(session.sessionId, allowlist);
        // TD-BROWSER-16 phase 6: the handoff's floor inputs, recorded at
        // create — the exact allowlist entries, the scope's path-rule
        // suffixes, and the service-worker/attachment/control facts.
        this.sessionHandoffFacts.set(session.sessionId, {
          allowedHosts: [...(request.allowedHosts ?? [])],
          scopeAllowedHosts: [...(request.scope?.allowedHosts ?? [])],
          pathRuleSuffixes: (request.scope?.pathRules ?? [])
            .map((rule) => rule.hostSuffix)
            .filter((suffix) => suffix !== undefined),
          allowServiceWorkers: request.allowServiceWorkers === true,
          cdpAttach: request.cdpAttach === true,
          hostLists: Boolean(request.allowedHosts?.length || request.blockedHosts?.length),
          ...(request.controlMode !== undefined ? { controlMode: request.controlMode } : {}),
        });

        if (initialize) await initialize(session.sessionId, context.engineSession);
        const finalInspection = this.coordinator.inspect(session.sessionId);
        if (!finalInspection || finalInspection.context !== context || context.signal.aborted) {
          throw new ServiceError('SESSION_NOT_FOUND', 'Session ended during creation');
        }
        // The rules may have changed while the browser started.
        const [outdated] = rules.outdated;
        if (outdated !== undefined)
          throw new ServiceError(
            'POLICY_DENIED',
            `The operator's rules changed while this session was created, and no longer allow: ${outdated}`,
            true,
            { action: outdated, rule: 'policy.reloaded' }
          );
        this.initializingEvidence.delete(session.sessionId);
        const result = this.sessionView(context, finalInspection.lease, true);
        this.metrics?.incrementCounter('sessions_created_total');
        this.metrics?.setGauge('sessions_active', this.coordinator.getSessionCount());
        return result;
      } catch (error) {
        let failure: ServiceError;
        try {
          failure = this.mapError(error, 'session.create', session.sessionId, recordRedactor);
        } catch {
          failure = new ServiceError('INTERNAL', 'Credential-safe session initialization failed');
        } finally {
          try {
            const current = this.coordinator.captureForCleanup(session.sessionId);
            if (context && (current === context || current === undefined)) {
              try {
                this.deleteSessionState(session.sessionId, disposeSecrets);
              } finally {
                await this.coordinator.discardIfCurrent(context, 'creation_failed');
              }
            }
          } catch {
            failure = new ServiceError('INTERNAL', 'Credential-safe session cleanup failed');
          } finally {
            disposeSecrets?.();
          }
        }
        throw failure;
      }
    };
    return this.traced('session.create', { tenantId: request.tenantId ?? '' }, create).catch(
      (error) => {
        rules.end();
        throw error;
      }
    );
  }

  /** Live pages are keyed by pageId and carry their owning sessionId. */
  invalidateControlObservations(sessionId: string): void {
    for (const page of this.pages.values()) {
      if (page.sessionId !== sessionId) continue;
      page.revision++;
      page.lastObservation = undefined;
      page.history.clear();
    }
    this.eventHistory.delete(sessionId);
    this.requestHistory.delete(sessionId);
  }

  private countPages(sessionId: string): number {
    let count = 0;
    for (const page of this.pages.values()) {
      if (page.sessionId === sessionId) {
        count += 1;
      }
    }
    return count;
  }

  /** Internal lifetime classification; authority removal never makes a controlled session legacy. */
  requiresSessionAuthority(sessionId: string): boolean {
    const context = this.coordinator.get(sessionId);
    return context !== undefined && this.controlledContexts.has(context);
  }

  /** ADR-027. Only the separately authenticated operator route may call this transfer. */
  async createEvidenceSession(
    sourceId: string,
    input: import('@agentbrowser/protocol').EvidencePassRequest,
    principal: SessionPrincipal
  ): Promise<ServiceSessionView> {
    if (principal.actor !== 'human-operator') throw new ServiceError(...FLOOR_OPERATOR_REQUIRED);
    if (input.tenantId !== undefined && input.tenantId !== principal.tenant)
      throw new ServiceError('FORBIDDEN', 'Evidence tenant does not match operator');
    const source = this.coordinator.inspect(sourceId)?.context;
    if (!source || source.metadata.tenantId !== principal.tenant)
      throw new ServiceError('SESSION_NOT_FOUND', 'Source session not found');
    if (this.sessionScopes.has(sourceId))
      throw new ServiceError(
        'FORBIDDEN',
        'Evidence transfer needs an unscoped operator source',
        false,
        { rule: 'floor.evidence.source' }
      );
    const request = structuredClone(input);
    const checked = validateEngagementScope(request.scope);
    if (!checked.ok || !request.scope.ledger)
      throw new ServiceError(
        'INVALID_REQUEST',
        'Evidence passes require a valid ledgered scope',
        false,
        { rule: 'scope.evidence.ledger' }
      );
    this.requireCapability('cookie.seed', this.policies.preview(principal.tenant));
    let selected = request.origins;
    if (!selected) {
      const urls = await Promise.all(
        [...this.pages.values()]
          .filter((p) => p.sessionId === sourceId)
          .map(async (p) =>
            p.enginePage.getUrl ? p.enginePage.getUrl() : (await p.enginePage.observe({})).url
          )
      );
      selected = [
        ...new Set(
          urls.flatMap((url) => {
            try {
              const origin = new URL(url).origin;
              evidenceOrigins([origin], request.scope);
              return [origin];
            } catch {
              return [];
            }
          })
        ),
      ];
    }
    let origins: string[];
    try {
      origins = evidenceOrigins(selected, request.scope);
    } catch {
      throw new ServiceError(
        'INVALID_REQUEST',
        'Select exact scope-authorized program origins',
        false,
        { rule: 'floor.evidence.origins' }
      );
    }
    for (const origin of origins) {
      const decision = this.rulesOf(sourceId).decide({
        action: 'cookie.handoff',
        context: { domain: new URL(origin).hostname, tenantId: principal.tenant },
      });
      if (!decision.allowed)
        throw new ServiceError('POLICY_DENIED', 'Operator policy denies state transfer', false, {
          rule: 'floor.evidence.policy',
        });
    }
    const current = () => {
      if (source.signal.aborted || this.coordinator.inspect(sourceId)?.context !== source)
        throw new ServiceError('SESSION_NOT_FOUND', 'Source session ended during transfer');
    };
    current();
    const captureState = source.engineSession.captureEvidenceState?.bind(source.engineSession);
    if (!captureState)
      throw new ServiceError('ENGINE_UNSUPPORTED', 'Source engine cannot capture evidence state');
    return this.createSession(
      {
        mode: 'bounty',
        ...(request.trace !== undefined ? { trace: request.trace } : {}),
        tenantId: principal.tenant,
        scope: request.scope,
        credentialSource: 'operator',
        ...(request.headless !== undefined ? { headless: request.headless } : {}),
        ...(request.userAgent !== undefined ? { userAgent: request.userAgent } : {}),
        ...(request.ttlMs !== undefined ? { ttlMs: request.ttlMs } : {}),
        ...(request.idleTimeoutMs !== undefined ? { idleTimeoutMs: request.idleTimeoutMs } : {}),
      },
      async (id, target) => {
        const targetOwner = this.coordinator.inspect(id)?.context;
        if (!targetOwner)
          throw new ServiceError(
            'SESSION_NOT_FOUND',
            'Evidence target ended during initialization'
          );
        const lifetime = evidenceLifetime(source.signal, targetOwner.signal);
        const currentTransfer = () => {
          current();
          if (targetOwner.signal.aborted || this.coordinator.inspect(id)?.context !== targetOwner)
            throw new ServiceError(
              'SESSION_NOT_FOUND',
              'Evidence target ended during initialization'
            );
        };
        try {
          currentTransfer();
          if (!target.seedEvidenceState || !target.addInitScript)
            throw new ServiceError(
              'ENGINE_UNSUPPORTED',
              'Target engine cannot seed evidence state'
            );
          const seedState = target.seedEvidenceState.bind(target);
          const addScript = target.addInitScript.bind(target);
          let state: import('@agentbrowser/engine').EvidenceState;
          try {
            state = filterEvidenceState(
              await lifetime.run(() => captureState(origins)),
              request.scope,
              origins
            );
          } catch (error) {
            if (error instanceof Error && 'code' in error) throw this.mapError(error);
            throw new ServiceError(
              'FORBIDDEN',
              'Evidence state capture failed or exceeded bounds',
              false,
              { rule: 'floor.evidence.state' }
            );
          }
          currentTransfer();
          this.secretManager.registerSessionSecrets(id, [
            ...state.cookies.map((c) => c.value),
            ...state.origins.flatMap((o) => o.localStorage.map((e) => e.value)),
          ]);
          const ledger = this.sessionLedgers.get(id);
          if (!ledger) throw new ServiceError('POLICY_DENIED', 'Evidence ledger unavailable');
          const targetRules = this.rulesOf(id);
          // The browser took its time to start, and the rules may have changed.
          const stillAllowed = () => {
            if (
              targetRules.refuses('cookie.seed') ||
              origins
                .map((origin) => new URL(origin).hostname)
                .some(
                  (domain) =>
                    targetRules.refusesHandoff(domain) ||
                    this.rulesOf(sourceId).refusesHandoff(domain)
                )
            )
              throw new ServiceError(
                'POLICY_DENIED',
                'Operator policy denies state transfer',
                false,
                { rule: 'floor.evidence.policy' }
              );
          };
          stillAllowed();
          const metadata = {
            sourceSessionId: sourceId,
            origins,
            scopeSha256: createHash('sha256').update(JSON.stringify(request.scope)).digest('hex'),
            ...this.policyEvidence(id),
            ...evidenceStateDigest(state),
          };
          try {
            await lifetime.run(() => ledger.appendCritical('state.transfer.prepared', metadata));
            currentTransfer();
            await lifetime.run(() => addScript(HANDOFF_RTC_REMOVAL_INIT_SCRIPT));
            stillAllowed();
            targetRules.granted.add('cookie.seed');
            // Only the operator can make this request, so it is their approval as well.
            targetRules.approved.add('cookie.seed');
            targetRules.noteHandoff(origins.map((origin) => new URL(origin).hostname));
            await lifetime.run(() => seedState(state));
            currentTransfer();
            await lifetime.run(() => ledger.appendCritical('state.transfer.completed', metadata));
          } catch (error) {
            if (error instanceof ServiceError && error.details?.rule === 'floor.evidence.policy')
              throw error;
            throw new ServiceError(
              'POLICY_DENIED',
              'Evidence transfer could not be durably completed',
              false,
              { rule: 'scope.evidence.transfer' }
            );
          }
        } finally {
          lifetime.stop();
        }
      }
    );
  }

  getSession(sessionId: string): ServiceSessionView | undefined {
    if (this.initializingEvidence.has(sessionId)) return undefined;
    const inspection = this.coordinator.inspect(sessionId);
    return inspection ? this.sessionView(inspection.context, inspection.lease, true) : undefined;
  }

  /** Internal post-close lookup; transport code must authorize ownerTenant before projection. */
  inspectTerminalSession(sessionId: string) {
    return this.coordinator.inspectTerminal(sessionId);
  }

  /** Says when a session's own approval settings reach less than their names suggest. */
  private approvalSettingWarnings(sessionId: string): string[] {
    const { transactions, externalMessages } = this.sessionApprovalPolicies.get(sessionId) ?? {};
    const tightens = (mode: string | undefined) => mode === 'required' || mode === 'deny';
    const rules = this.rulesOf(sessionId);
    return [
      ...(tightens(transactions) && !rules.marks('transaction')
        ? [
            `approval.transactions covers only coordinate actions${this.sessionHandoffFacts.get(sessionId)?.cdpAttach ? '' : ' and fetches that change data'} here: the operator has no approval rule that marks other actions as transactions.`,
          ]
        : []),
      ...(tightens(externalMessages) && !rules.marks('external-message')
        ? [
            'approval.externalMessages does nothing here: the operator has no approval rule that marks an action as a message.',
          ]
        : []),
    ];
  }

  private sessionView(
    context: SessionContext,
    lease: import('@agentbrowser/protocol').SessionLease | undefined,
    includeTenant: boolean
  ): ServiceSessionView {
    const scope = this.sessionScopes.get(context.id)?.status();
    const userAgent = this.sessionUserAgents.get(context.id);
    const enforcement = this.egressEnforcement.get(context.id);
    const trace = this.scopeTraceModes.get(context.id);
    const traceDropped = this.scopeTraceDropped.get(context.id) ?? 0;
    const seedWarnings = this.sessionSeedWarnings.get(context.id);
    // ADR-034: the self-identifying attachment line. The kind comes from the
    // service's own admission record (request.cdpAttach) — engine diagnostics
    // alone never mint it — and a remote-CDP or unknown attachment refuses to
    // claim a host (that browser may live on another machine).
    const facts = this.sessionHandoffFacts.get(context.id);
    const attachmentKind = attachmentIdentityKind(
      context.diagnostics?.attachment,
      facts?.cdpAttach === true
    );
    const attachment =
      attachmentKind !== undefined && this.attachmentHints !== undefined
        ? captureAttachmentIdentity(
            attachmentKind,
            this.attachmentHints.hostHint,
            this.attachmentHints.profileHint
          )
        : undefined;
    const warnings = [
      ...(context.engineSession.warnings ?? []),
      ...(facts?.cdpAttach && facts.hostLists ? [ATTACHED_HOST_LISTS_WARNING] : []),
      ...(this.upstreamProxy?.names === 'proxy' && enforcement?.startsWith('gateway')
        ? [UNCHECKED_ADDRESSES_WARNING]
        : []),
      ...(seedWarnings?.owner === context ? seedWarnings.warnings : []),
      ...this.approvalSettingWarnings(context.id),
      ...(scope ? scopeIdentityHints(scope) : []),
      ...(() => {
        const hint = scope
          ? this.pageCostHistory.warning(
              context.metadata.tenantId ?? '',
              scope.allowedHosts,
              scope.budget?.limit
            )
          : undefined;
        return hint ? [hint] : [];
      })(),
    ];
    return {
      ...(trace !== undefined ? { trace } : {}),
      ...(traceDropped > 0 ? { traceDropped } : {}),
      ...(userAgent !== undefined ? { userAgent } : {}),
      ...(scope
        ? {
            scope: {
              ...(scope.budget ? { budget: scope.budget } : {}),
              ...(scope.rateLimit ? { rateLimit: scope.rateLimit } : {}),
            },
          }
        : {}),
      sessionId: context.id,
      status: context.state.toLowerCase(),
      engine: { ...context.engineIdentity },
      createdAt: new Date(context.metadata.createdAt).toISOString(),
      ttlMs: context.metadata.ttlMs,
      idleTimeoutMs: context.metadata.idleTimeoutMs,
      ...(lease ? { lease } : {}),
      ...(lease
        ? {
            leaseRemainingMs: sessionLeaseRemainingMs(lease),
          }
        : context.terminal
          ? { leaseRemainingMs: 0 }
          : {}),
      ...(context.terminal ? { closeCause: context.terminal.closeCause } : {}),
      ...(this.sessionCredentialSources.get(context.id) !== undefined
        ? { credentialSource: 'operator' as const }
        : {}),
      ...(this.engagementIdOf(context.id) ?? {}),
      ...(this.projectActionLease(context.id) ?? {}),
      pages: this.countPages(context.id),
      ...(context.diagnostics !== undefined ? { diagnostics: context.diagnostics } : {}),
      ...(attachment !== undefined ? { attachment } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(includeTenant && context.metadata.tenantId !== undefined
        ? { tenantId: context.metadata.tenantId }
        : {}),
      ...this.rulesView(context.id),
      ...(enforcement !== undefined ? { egressEnforcement: enforcement } : {}),
    };
  }

  private rulesView(sessionId: string): Pick<ServiceSessionView, 'policyVersion' | 'policyChain'> {
    const rules = this.sessionRules.get(sessionId);
    return {
      ...(rules?.first.version !== undefined ? { policyVersion: rules.first.version } : {}),
      ...(rules && this.policyDecidesNetwork ? { policyChain: [...rules.chain] } : {}),
    };
  }

  /** Names every policy that took part in a decision. */
  private policyEvidence(sessionId: string): { policyVersion: string; policyChain?: string[] } {
    const { version, chain } = this.rulesOf(sessionId);
    return { policyVersion: version, ...(chain.length > 1 ? { policyChain: [...chain] } : {}) };
  }

  /** For work that waits after it was decided: throws when the rules have changed meanwhile. */
  private rulesUnchanged(sessionId: string): () => void {
    const { identity } = this.rulesOf(sessionId);
    return () => {
      if (this.rulesOf(sessionId).identity !== identity)
        throw new ServiceError(
          'POLICY_DENIED',
          "The operator's rules changed in the meantime, so nothing was done. Send it again.",
          true,
          { rule: 'policy.reloaded' }
        );
    };
  }

  /** What one session may do. Nothing else may decide for it: the rules may have changed. */
  private rulesOf(sessionId: string): SessionRules {
    return (
      this.sessionRules.get(sessionId) ??
      this.policies.preview(this.coordinator.inspect(sessionId)?.context.metadata.tenantId)
    );
  }

  /** The newest policy: what a new session gets. */
  get policy(): PolicyEdition {
    return this.policies.current;
  }

  get policyHealthy(): boolean {
    return this.policies.healthy;
  }

  /** ADR-026: new sessions get these rules, and open ones must satisfy them as well. */
  async replacePolicy(edition: PolicyEdition): Promise<PolicyChange> {
    // Sessions that have run out must not count, nor stand in the way.
    this.sweepExpiredSessions();
    const change = this.policies.replace(this.withProfile(edition));
    if (change.changed) await this.recheckConnections();
    return change;
  }

  private async openGateway(
    policy: FloorPolicy,
    sessionId: () => string | undefined
  ): Promise<SessionGateway> {
    const { checkDestination, checkResolvedAddresses } = policy;
    if (!checkDestination || !checkResolvedAddresses)
      throw new ServiceError('ENGINE_UNSUPPORTED', 'This network policy cannot decide connections');
    const destinationPolicy: DestinationPolicy = {
      checkDestination,
      checkResolvedAddresses: (addresses, destination) =>
        checkResolvedAddresses([...addresses], destination),
    };
    const gateway = await SessionGateway.start({
      // Also for requests that it could read: the browser lane has counted and paced them already.
      requestPolicy: {
        checkRequest: ({ hostname, url }) =>
          checkDestination({ hostname, port: (url && effectivePort(url)) || 80 }),
        checkResolvedAddresses,
      },
      destinationPolicy,
      budget: this.gatewayConnections,
      ...(this.upstreamProxy ? { upstream: this.upstreamProxy } : {}),
      // Nothing takes its place: the session has no network from then on.
      onFailure: (error) =>
        this.logger?.warn('egress.gateway-failed', {
          sessionId: sessionId(),
          error: error.message,
        }),
    });
    this.gateways.add(gateway);
    // Approvals also run out without anybody withdrawing them.
    const timer = setInterval(() => void gateway.recheck(), RECHECK_MS).unref();
    void gateway.closed.then(() => {
      clearInterval(timer);
      this.gateways.delete(gateway);
    });
    return gateway;
  }

  /** Cuts the connections that approvals or rules no longer cover. */
  async recheckConnections(): Promise<void> {
    await Promise.all([...this.gateways].map((gateway) => gateway.recheck()));
  }

  listSessions(tenantId?: string): ServiceSessionView[] {
    return this.coordinator
      .inspectAll(tenantId)
      .filter(({ context }) => !this.initializingEvidence.has(context.id))
      .map(({ context, lease }) => this.sessionView(context, lease, false));
  }

  async closeSession(sessionId: string): Promise<void> {
    const owner = this.coordinator.captureForCleanup(sessionId);
    const disposeSecrets = this.sessionSecretDisposers.get(sessionId);
    this.authority.remove(sessionId);
    // T10 M2: a ledgered scope takes no new traffic while the session closes;
    // outcomes of requests already in flight still reach the ledger.
    if (this.sessionLedgers.has(sessionId))
      this.sessionScopes.get(sessionId)?.stop('session closing');
    try {
      await this.coordinator.close(sessionId);
    } catch (error) {
      throw this.mapError(error);
    } finally {
      const current = this.coordinator.captureForCleanup(sessionId);
      if (owner && (current === owner || current === undefined)) {
        this.deleteSessionState(sessionId, disposeSecrets);
        await this.ledgerClosings.get(sessionId);
      }
    }
    this.metrics?.incrementCounter('sessions_closed_total');
    this.metrics?.setGauge('sessions_active', this.coordinator.getSessionCount());
  }

  /**
   * TD-BROWSER-15 phase 5: answers a policy check by enumeration, never by
   * resolution, against the service's own authorizer.
   */
  async policyCheck(
    request: import('@agentbrowser/policy-engine').PolicyCheckRequest
  ): Promise<import('@agentbrowser/policy-engine').PolicyCheckAnswer> {
    // The floor stands above policy, so it answers first here too.
    if (request.action === 'request' && request.target !== undefined) {
      const refusal = await ownPortRefusal(
        this.ownPorts,
        request.target,
        request.port,
        this.upstreamProxy?.names === 'proxy'
      );
      if (refusal !== undefined)
        return [{ classSet: 'floor', answer: { kind: 'decision', decision: refusal } }];
    }
    const { risk, authorizer } = this.policies.current;
    const ruleDecision = risk.decisionOf(request.context?.matchedRule);
    const context = { ...request.context, ...(ruleDecision ? { ruleDecision } : {}) };
    return operatorCheck(authorizer, { ...request, context }, this.operatorAnswers());
  }

  private operatorAnswers(): OperatorAnswers {
    return {
      approvals: this.grants !== undefined,
      onRisk: this.onRisk,
      handoff: this.loginBrowser?.isEnabled === true,
    };
  }

  /**
   * TD-BROWSER-16 phase 1 (ADR-025): the separate resolve-and-decide path for
   * the non-act approval kinds. It deliberately does NOT reuse the delegated-
   * review machinery (reviewContext, authority epochs): a human operator
   * decides on their own credential. Returns undefined for act-kind tokens,
   * which keep their existing path.
   */
  async getApprovalKind(
    sessionId: string,
    tokenId: string
  ): Promise<{ kind: 'cookie.handoff'; status: string } | undefined> {
    // Act-family kinds keep the delegated reviewed path: decideReviewedApproval
    // sets approved without burning, and the act retry burns it. The simple
    // decide-and-burn path is for the truly non-act kinds only — burning an
    // act.reviewed token on decide would make it unconsumable. getToken
    // (unlike the session list) still returns expired tokens, so an expired
    // non-act token reports its kind instead of the act path's misleading error.
    const token = await this.approvalGate.getToken(tokenId);
    if (
      token === undefined ||
      token.sessionId !== sessionId ||
      token.kind === undefined ||
      token.kind === 'act' ||
      token.kind === 'act.reviewed'
    )
      return undefined;
    return { kind: token.kind, status: token.status };
  }

  /** The view for a non-act approval: the kind and the bound evidence, verbatim. */
  async viewNonActApproval(
    sessionId: string,
    tokenId: string
  ): Promise<{
    kind: string;
    sessionId: string;
    domains?: string[];
    counts?: Record<string, number>;
    status: string;
  }> {
    const token = await this.findNonActToken(sessionId, tokenId);
    return {
      kind: token.kind as string,
      sessionId,
      ...(token.domains !== undefined ? { domains: [...token.domains] } : {}),
      ...(token.counts !== undefined ? { counts: { ...token.counts } } : {}),
      ...(token.decidedOutcome !== undefined ? { decidedOutcome: token.decidedOutcome } : {}),
      status: token.status,
    };
  }

  /**
   * The decide for a non-act approval: single-use, human-operator decided.
   * A cookie.handoff approval may carry an action lease (ADR-025 section 5),
   * recorded with the decision and applied by the handoff itself once the
   * session is marked — the session's allowlist bounds it then.
   */
  async decideNonActApproval(
    sessionId: string,
    tokenId: string,
    decision: 'approve' | 'deny',
    lease?: { hosts: string[]; expiresInMs: number; maxActions: number }
  ): Promise<{ kind: string; status: string }> {
    const token = await this.findNonActToken(sessionId, tokenId);
    if (token.status !== 'pending')
      throw new ServiceError('INVALID_REQUEST', 'Approval token is not pending');
    if (lease !== undefined && (token.kind !== 'cookie.handoff' || decision !== 'approve'))
      throw new ServiceError('INVALID_REQUEST', 'Only a cookie.handoff approval carries a lease');
    await this.approvalGate.useApprovalTokenWithOutcome(tokenId, decision, lease);
    return { kind: token.kind as string, status: decision === 'approve' ? 'approved' : 'denied' };
  }

  private async findNonActToken(sessionId: string, tokenId: string): Promise<ApprovalToken> {
    // getToken (unlike the session list) still returns expired tokens, so an
    // expired non-act token reports its kind instead of falling through to
    // the act path's misleading error. act.reviewed is act-family (decided
    // on the delegated path) and is refused here too.
    const token = await this.approvalGate.getToken(tokenId);
    if (
      token === undefined ||
      token.sessionId !== sessionId ||
      token.kind === undefined ||
      token.kind === 'act' ||
      token.kind === 'act.reviewed'
    )
      throw new ServiceError('NOT_FOUND', 'Approval does not exist');
    return token;
  }

  /**
   * TD-BROWSER-15 phase 5: the capability decisions for a default session of
   * one tenant — the GET /v1/policy summary.
   */
  policyCapabilitySummary(tenantId: string | undefined): Record<string, PolicyDecision> {
    const summary: Record<string, PolicyDecision> = {};
    const { authorizer } = this.policies.current;
    for (const action of [
      'cdp.attach',
      'downloads',
      'serviceWorkers',
      'cookie.seed',
      'cookie.export',
      'session.headed',
    ] as const) {
      const [entry] = operatorCheck(
        authorizer,
        { action, ...(tenantId === undefined ? {} : { tenantId }) },
        this.operatorAnswers()
      );
      if (entry?.answer.kind === 'decision') summary[action] = entry.answer.decision;
    }
    // TD-BROWSER-16 phase 7: the handoff entry answers the DEFAULT decision
    // (no per-domain rule engaged — the ask uses the sentinel domain '*').
    // Per-domain answers are conditional questions: policy check carries the
    // real domain, and the handoff itself decides per domain at transfer
    // time. A policy file's per-domain rules are raw Cedar text; enumerating
    // grants from arbitrary text is not sound, so the default + check pair
    // IS the per-domain surface.
    const handoff = authorizer.decide({
      action: 'cookie.handoff',
      context: { domain: '*', ...(tenantId !== undefined ? { tenantId } : {}) },
    });
    summary['cookie.handoff'] =
      handoff.allowed && this.operatorAnswers().handoff
        ? { ...handoff, approval: 'operator' }
        : handoff;
    return summary;
  }

  private withProfile(edition: PolicyEdition): PolicyEdition {
    return this.onRisk === 'refuse'
      ? { ...edition, authorizer: new UnruledRefusedAuthorizer(edition.authorizer) }
      : edition;
  }

  /** Whether a rule wants the operator asked, or the `local` profile does where no rule speaks. */
  private isAsked(action: CapabilityAction, rules: SessionRules): boolean {
    const decision = rules.decide({ action, context: {} });
    return asksOperator(decision) || (this.onRisk === 'ask' && asksOnRisk(action, decision));
  }

  /**
   * The session's questions about downloads, unless the operator's rules already answer them.
   * Throws when the rules no longer allow any.
   */
  private downloadQuestions(sessionId: string): SiteAccess | undefined {
    const rules = this.rulesOf(sessionId);
    this.requireCapability('downloads', rules);
    return this.isAsked('downloads', rules) ? this.questionsOf(sessionId) : undefined;
  }

  /** What takes the session's questions to the operator. Without it, nothing that is asked may run. */
  private questionsOf(sessionId: string): SiteAccess {
    const sites = this.siteAccess.get(sessionId);
    if (!sites) throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
    return sites;
  }

  /** The operator's question about an address that the agent wanted, when a yes would open it. */
  private async askForAddress(sessionId: string, url: string): Promise<void> {
    const access = this.destinationAccess.get(sessionId);
    const policy = this.sessionPolicies.get(sessionId);
    const hostname = this.hostnameOf(url);
    if (!access || !policy || !hostname) return;
    const check = async () => policy.checkRequest({ hostname, url });
    try {
      await check();
    } catch (error) {
      await access.ask(error, url, check, refuseForOperator);
    }
  }

  /**
   * Refuse, naming the deciding rule, unless the authorizer grants the capability. Where the
   * operator is to be asked, the caller does that next: see `isAsked`.
   */
  private requireCapability(action: CapabilityAction, rules: SessionRules): void {
    const decision = rules.decide({ action, context: {} });
    if (decision.allowed === true) return;
    const asked = asksOperator(decision);
    if (asked && this.grants) return;
    throw new ServiceError(
      'POLICY_DENIED',
      `Capability ${action} is not granted: ${asked ? NOBODY_TO_ASK : decision.reason}`,
      false,
      {
        ...(decision.ruleMatched !== undefined ? { rule: decision.ruleMatched } : {}),
        policyDecision: decision,
      }
    );
  }

  /** TD-BROWSER-6: scoped cookie export (ADR-005) for the credential handoff loop. */
  async getSessionCookies(
    sessionId: string
  ): Promise<import('@agentbrowser/engine').NormalizedCookie[]> {
    // An unknown session keeps its existing refusal (from the export below,
    // unchanged); only a session that exists is asked about.
    const rules = this.getSession(sessionId) ? this.rulesOf(sessionId) : undefined;
    if (rules) this.requireCapability('cookie.export', rules);
    this.refuseExportIfMarked(sessionId);
    const cookies = await this.coordinator.cookies(sessionId).catch((error) => {
      throw this.mapError(error);
    });
    // All of it again: meanwhile the session can have ended, or its rules changed.
    this.requireSession(sessionId);
    if (!rules) throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
    this.requireCapability('cookie.export', rules);
    this.refuseExportIfMarked(sessionId);
    if (this.isAsked('cookie.export', rules))
      this.questionsOf(sessionId).exportCookies(cookies.map(({ domain }) => domain));
    return cookies;
  }

  /**
   * A3 evidence: export the session's completed spans as a JSON artifact.
   * Spans are already secret-scrubbed by the tracer; the artifact rides
   * the standard store (TTL, size bounds, token-gated serving).
   */
  async exportTrace(sessionId: string): Promise<ArtifactMetadata> {
    this.requireSession(sessionId);
    const spans = (this.tracer?.completedSpans() ?? []).filter(
      (span) => span.attributes.sessionId === sessionId
    );
    const payload = JSON.stringify(
      this.secretManager.redact({ sessionId, exportedAt: new Date().toISOString(), spans }),
      null,
      2
    );
    return this.traced('trace.export', { sessionId }, async () =>
      this.putArtifact(sessionId, 'trace', 'application/json', new TextEncoder().encode(payload), {
        filename: `trace-${sessionId}.json`,
        sessionId,
      })
    );
  }

  /** Shared document source selection and crash recovery for extraction/export. */
  private async readPageSource(
    sessionId: string,
    pageId: string,
    operation: 'extract' | 'exportHtml',
    needsElements = false
  ): Promise<RawPageState> {
    const page = this.requirePage(sessionId, pageId);
    this.coordinator.updateActivity(sessionId);
    try {
      const readDocument = needsElements ? undefined : page.enginePage.readDocument;
      if (readDocument) {
        const document = await readDocument.call(page.enginePage);
        return { ...document, status: 'interactive', elements: [] };
      }
      return await page.enginePage.observe({});
    } catch (error) {
      if (this.isCrash(error)) {
        const errorDetail = this.secretManager.redact(
          error instanceof Error ? error.message : String(error)
        );
        await this.recoverFromCrash(sessionId, `${operation}: engine crashed`, errorDetail);
        throw new ServiceError(
          'ENGINE_CRASHED',
          'The browser engine crashed; the session has been terminated.',
          false,
          { sessionId, errorDetail }
        );
      }
      throw error;
    }
  }

  /**
   * A3 evidence: capture the page's current HTML as an artifact. Raw HTML
   * is NOT secret-scrubbed - typed-in form values ride it verbatim - so
   * the metadata carries an explicit warning, mirroring maskSensitive's
   * honest-refusal precedent.
   */
  async exportHtml(sessionId: string, pageId: string): Promise<ArtifactMetadata> {
    return this.traced('html.export', { sessionId, pageId }, async () => {
      this.refuseExportIfMarked(sessionId);
      const raw = await this.readPageSource(sessionId, pageId, 'exportHtml');
      const html = raw.content ?? '';
      const metadata = this.putArtifact(
        sessionId,
        'html',
        'text/html; charset=utf-8',
        new TextEncoder().encode(html),
        {
          filename: `page-${pageId}.html`,
          sessionId,
        }
      );
      // byteSize must be the UTF-8 byte length (what contentBase64
      // encodes), not the UTF-16 code-unit count of the JS string - the
      // two diverge on every non-ASCII page.
      const htmlBytes = Buffer.byteLength(html, 'utf8');
      const inline = this.inlineFor(Buffer.from(html, 'utf8').toString('base64'), htmlBytes);
      return {
        ...metadata,
        description:
          'Raw page HTML; NOT secret-redacted - values typed into forms are captured verbatim.',
        ...(inline !== undefined ? { inline } : {}),
      };
    });
  }

  /**
   * TD-BROWSER-7 Phase 1: route sessions by engine name. Default/absent/"auto"
   * resolves to the primary engine; unknown names fail loudly - a session must
   * never silently run on a different engine than the one requested.
   */
  private resolveEngine(name?: string): BrowserEngine {
    if (name === undefined || name === 'auto' || name === this.engine.name) {
      return this.engine;
    }
    const engine = this.engines.get(name);
    if (engine === undefined) {
      const registered = ['auto', this.engine.name, ...this.engines.keys()].join(', ');
      // Service-authored diagnostics: thrown as a protocol error so the
      // deliberate message survives (a plain Error would be normalized to
      // withheld INTERNAL prose).
      throw new ServiceError(
        'TARGET_NOT_FOUND',
        `ENGINE_NOT_FOUND: no engine registered as "${name}". Registered: ${registered}`,
        false
      );
    }
    return engine;
  }

  /** Structured, scoped native form filling under the caller’s existing admission. */
  async autofill(sessionId: string, pageId: string, input: unknown) {
    this.assertInputAdmitted(sessionId);
    this.requirePage(sessionId, pageId);
    // ADR-025 §5: autofill in a marked session runs only within an active
    // lease covering the page's host — refused up front, before any field
    // write; each write then spends one leased unknown action in the act path.
    if (this.sessionCredentialSources.get(sessionId) === 'operator') {
      const page = this.requirePage(sessionId, pageId);
      const currentUrl = page.enginePage.getUrl
        ? await page.enginePage.getUrl()
        : (await page.enginePage.observe({})).url;
      const leased = this.leaseCoversHost(sessionId, hostOf(currentUrl));
      const answered = leased ? undefined : this.asOperator(sessionId, currentUrl);
      const usual = this.rulesOf(sessionId).actionDecision(
        { action: 'fill', url: currentUrl },
        this.sessionApprovalPolicies.get(sessionId)
      );
      // Ask before any field is written, unless the policy would ask for each field anyway.
      if (usual.risk === 'unknown' && usual.decision === 'allow') answered?.check();
      if (!leased && !answered)
        throw new ServiceError(
          'POLICY_DENIED',
          'autofill in a session holding operator credentials requires an active lease covering the page host',
          false,
          { credentialSource: 'operator' }
        );
    }
    try {
      const report = await runAutofill(input, {
        // T5 B-dur (B6): a durable autofill's guard is its own read-only stage recheck, run once
        // after the marker's storage wait, before the first field's effect. (Its first field's
        // approval or lease action is decided and spent before that dispatch, as for every field:
        // a refused marker then has spent that one approval without any effect — fail-closed.)
        ...(this.authority.browserGuardPendingInScope(sessionId)
          ? {
              onRecheck: (recheck: () => Promise<void>) =>
                this.authority.captureBrowserDispatchInScope(sessionId, recheck),
            }
          : {}),
        resolveValue: async (value) => {
          try {
            return this.secretManager.isReference(value)
              ? await this.secretManager.resolve(value)
              : value;
          } catch {
            throw new ServiceError(
              'INVALID_REQUEST',
              'Unable to resolve an autofill value reference'
            );
          }
        },
        redact: (value) => this.secretManager.redact(value),
        assert: () => {
          this.requirePage(sessionId, pageId);
        },
        observe: async () => {
          const view = await this.observe(sessionId, pageId, {
            mode: 'interactive',
            include: ['formControls'],
            maxElements: 2000,
            maxBytes: 1024 * 1024,
          });
          // Compare private normalized values, never non-injective redacted display text.
          const full = this.requirePage(sessionId, pageId).lastObservation;
          return { ...view, elements: full ? [...full.byRef.values()] : [] };
        },
        act: (request, onDispatch) =>
          this.actWithDispatchObserver(sessionId, pageId, request, onDispatch),
        snapshot: async () => {
          const artifact = await this.exportHtml(sessionId, pageId);
          return {
            artifactId: artifact.artifactId,
            contentType: artifact.contentType,
            sizeBytes: artifact.sizeBytes,
            warnings: [
              'Raw HTML is not secret-redacted; receipts carry live field-state evidence.',
            ],
          };
        },
      });
      return this.secretManager.redact(report);
    } catch (error) {
      if (error instanceof Error && !('code' in error))
        throw new ServiceError('INVALID_REQUEST', error.message);
      throw error;
    }
  }

  /**
   * TD-BROWSER-8: execute a batched action plan in one call. Steps run
   * sequentially; a STALE_TARGET failure self-heals once by re-observing and
   * remapping the ref by ordinal (deterministic on stable forms). Once churn
   * crosses into `verified` mode, a remap candidate must also match the
   * pre-failure element's role+label - on a reordering/dynamic page, ordinal
   * position alone can silently land on the wrong element, so under
   * detected churn the executor requires the stronger match or refuses to
   * guess (AMBIGUOUS_REMAP) rather than risk acting on the wrong target. The
   * first hard failure aborts the plan with the completed prefix reported.
   */
  async executePlan(
    sessionId: string,
    pageId: string,
    steps: ServiceActRequest[]
  ): Promise<PlanReport & { mode: 'stable' | 'verified'; newRevision: number }> {
    this.assertInputAdmitted(sessionId);
    // T0 aggregate input limit, enforced here as well as on every surface so that outcome runs
    // and embedders cannot bypass it. Nothing executes for an over-limit plan.
    if (steps.length > MAX_PLAN_STEPS)
      throw new ServiceError(
        'INVALID_REQUEST',
        `A plan accepts at most ${MAX_PLAN_STEPS} steps; got ${steps.length}. Split it into several plans.`
      );
    const results: PlanReport['results'] = [];
    const churnKey = this.churnKey(sessionId, pageId);
    const finalRevision = (): number => this.pages.get(pageId)?.revision ?? 0;
    /** Record one step's failure and build the loop's shared stop-the-plan report
     * (every refusal path below returns this, some wrapped by markOutcomeUnknown). */
    const failStepReport = (
      index: number,
      code: string,
      message: string,
      mode: 'stable' | 'verified' = this.churnMode(churnKey)
    ) => {
      results.push({ step: index, ok: false, error: message });
      return {
        ok: false as const,
        completed: index,
        results,
        mode,
        newRevision: finalRevision(),
        error: { code, message },
      };
    };
    const recordEffect = (index: number, effect: ServiceActResult) => {
      this.decayChurn(churnKey);
      const navigationObservation = parseActionNavigationObservation(effect.navigationObservation);
      results.push({
        step: index,
        ok: true,
        actionId: effect.actionId,
        ...(effect.remap !== undefined ? { remap: effect.remap } : {}),
        ...(effect.result !== undefined ? { result: effect.result } : {}),
        ...(navigationObservation !== undefined ? { navigationObservation } : {}),
      });
      if (navigationObservation !== undefined) {
        // The effect completed. Keep its receipt and stop before dispatching another
        // step; this is not a failed binding to heal or an action to replay.
        return {
          ok: false,
          completed: index + 1,
          results,
          mode: this.churnMode(churnKey),
          newRevision: finalRevision(),
          error: {
            code: 'PLAN_NAVIGATION_BLOCKED',
            message: `Action completed; a navigation was blocked during the action (${navigationObservation.scope}). Remaining steps were not attempted.`,
          },
        };
      }
      return undefined;
    };
    for (const [index, step] of steps.entries()) {
      // ADR-033 review F2: re-admit at every step boundary, not just at plan
      // entry — a reseed that starts mid-plan must not let later steps write
      // browser input across the cookie replacement.
      try {
        this.assertInputAdmitted(sessionId);
      } catch {
        results.push({
          step: index,
          ok: false,
          error: 'A live reseed excluded new browser input; the plan stopped at this step.',
        });
        return {
          ok: false as const,
          completed: index,
          results,
          mode: this.churnMode(churnKey),
          newRevision: finalRevision(),
          error: {
            code: 'SESSION_BUSY',
            message:
              'A live reseed excluded new browser input; remaining steps were not attempted.',
          },
        };
      }
      // TD-BROWSER-8 Phase 2: pre-step label wait for fields revealed by a
      // prior step. A caller cannot know the ref of an element that does
      // not exist yet at plan-authoring time, so waitForLabel resolves the
      // ref itself - the step's own target is filled in from the wait
      // unless the step already pinned one. A miss surfaces as a typed
      // step failure - never a hang.
      let effectiveStep = step;
      if (step.waitForLabel !== undefined) {
        try {
          const resolvedRef = await this.waitForLabel(
            sessionId,
            pageId,
            step.waitForLabel,
            step.waitMs
          );
          effectiveStep =
            step.target !== undefined ? step : { ...step, target: { ref: resolvedRef } };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return failStepReport(index, 'PLAN_WAIT_TIMEOUT', message);
        }
      }
      if (step.steps !== undefined) {
        // F3: batch envelopes are the /act surface's own shortcut - nesting
        // one inside a plan (or a batch) would double-apply orchestration.
        const message = "'steps' cannot be nested inside a plan step.";
        return failStepReport(index, 'PLAN_STEP_FAILED', message);
      }
      try {
        const effect = (await this.act(sessionId, pageId, effectiveStep)) as ServiceActResult;
        const stopped = recordEffect(index, effect);
        if (stopped) return stopped;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const ordinal = /(?:^|e\d+)_(\d+)$/.exec(effectiveStep.target?.ref ?? '')?.[1];
        if (
          ordinal !== undefined &&
          /STALE_TARGET|revision|fingerprint/i.test(message) &&
          // T5 B-dur: a refused durable operation never self-heals; the refusal is the answer.
          !this.authority.browserOperationRefusedInScope(sessionId) &&
          // A failure AFTER the step's effect (its follow-up read) is never retried: healing
          // would run the effect a second time.
          !isPostEffectFailure(error)
        ) {
          this.bumpChurn(churnKey);
          const mode = this.churnMode(churnKey);
          // The observation the failing ref was minted from, looked up by the
          // ref's own revision prefix: executePlan's self-heal (and any
          // observe-after step) replaces lastObservation mid-plan, so the
          // CURRENT observation no longer holds a ref minted earlier. The
          // per-revision history is where the mint-time element lives; fall
          // back to lastObservation only if that revision was evicted.
          let baseline: PageElement | undefined;
          const page = this.pages.get(pageId);
          if (effectiveStep.target?.ref !== undefined && page) {
            const refRevision = /(?:^|e)(\d+)_/.exec(effectiveStep.target.ref)?.[1];
            baseline =
              (refRevision !== undefined
                ? page.history
                    .get(Number.parseInt(refRevision, 10))
                    ?.byRef.get(effectiveStep.target.ref)
                : undefined) ?? page.lastObservation?.byRef.get(effectiveStep.target.ref);
          }

          const observed = await this.observe(sessionId, pageId, { mode: 'interactive' });
          const elements =
            (
              observed as unknown as {
                elements?: Array<{ ref: string; role?: string; name?: string }>;
              }
            ).elements ?? [];
          this.logger?.debug('plan.remap', {
            ordinal,
            stepRef: effectiveStep.target?.ref,
            count: elements.length,
            mode,
          });

          const candidates = elements.filter(
            (e) => typeof e.ref === 'string' && e.ref.endsWith(`_${ordinal}`)
          );
          let remapped: string | undefined;
          let ambiguous = false;
          if (mode === 'verified') {
            // Candidates arrive redacted (observe() output); the history
            // baseline is not redacted, so compare on the redacted form or
            // an element whose label embeds a secret can never match itself.
            const redactedBaseline = baseline
              ? {
                  role: baseline.role,
                  name: this.secretManager.redact(baseline.name ?? ''),
                }
              : undefined;
            const matches = redactedBaseline
              ? candidates.filter(
                  (e) => e.role === redactedBaseline.role && e.name === redactedBaseline.name
                )
              : [];
            if (matches.length === 1) {
              remapped = matches[0]?.ref;
            } else if (candidates.length > 0) {
              // Candidates exist but none (or several) match: refuse to
              // guess. An empty candidate list is not ambiguity - the
              // element is gone - so that falls through to the honest
              // STALE_TARGET failure below.
              ambiguous = true;
            }
          } else {
            remapped = candidates[0]?.ref;
          }

          if (remapped !== undefined) {
            // The retry can still fail (e.g. a single-use approval token was
            // already burned by the failed attempt, or the step pinned
            // expectedRevision). A failure must surface as the plan
            // envelope, not as a thrown error escaping the catch.
            try {
              const retry = (await this.act(sessionId, pageId, {
                ...effectiveStep,
                target: { ref: remapped },
              })) as ServiceActResult;
              const stopped = recordEffect(index, retry);
              if (stopped) return stopped;
              continue;
            } catch (retryError) {
              const retryMessage =
                retryError instanceof Error ? retryError.message : String(retryError);
              return markOutcomeUnknown(
                failStepReport(index, 'PLAN_STEP_FAILED', retryMessage),
                outcomeUnknownFailure(retryError)
              );
            }
          }
          if (ambiguous) {
            const ambiguousMessage = `AMBIGUOUS_REMAP: ${candidates.length} candidate(s) at ordinal ${ordinal} but none matched the pre-failure role/label; refusing to guess under high churn.`;
            return failStepReport(index, 'AMBIGUOUS_REMAP', ambiguousMessage, mode);
          }
        }
        return markOutcomeUnknown(
          failStepReport(index, 'PLAN_STEP_FAILED', message),
          outcomeUnknownFailure(error)
        );
      }
    }
    return {
      ok: true,
      completed: steps.length,
      results,
      mode: this.churnMode(churnKey),
      newRevision: finalRevision(),
    };
  }

  /** Execute one plan and verify its outcome from a trusted read-only evidence source. */
  async executeOutcome(
    sessionId: string,
    pageId: string,
    input: unknown
  ): Promise<OutcomeRunReport> {
    let request: OutcomeRunRequest;
    try {
      request = parseOutcomeRunRequest(input);
    } catch {
      throw new ServiceError('INVALID_REQUEST', 'Invalid outcome run request.');
    }
    const parseReport = createOutcomeRunReportParser(request);
    const session = this.requireSession(sessionId);
    this.requirePage(sessionId, pageId);
    if (!this.verifierRegistry || !this.evidenceSourceRegistry) {
      throw new ServiceError('INVALID_REQUEST', 'Outcome verification is not configured.');
    }
    try {
      // Resolve the verifier before any action can be dispatched so unsupported
      // verifier identities are request failures, not ambiguous execution failures.
      this.verifierRegistry.describe(
        request.verification.verifier.id,
        request.verification.verifier.version
      );
    } catch {
      throw new ServiceError('INVALID_REQUEST', 'Unknown outcome verifier.');
    }

    const controlled = this.controlledContexts.has(session);
    const run = await runVerifiedOutcome({
      verifierRegistry: this.verifierRegistry,
      evidenceSources: this.evidenceSourceRegistry,
      verifier: { ...request.verification.verifier, input: request.verification.input },
      ...(request.verification.evidenceCorrelationId !== undefined
        ? { evidenceCorrelationId: request.verification.evidenceCorrelationId }
        : {}),
      context: {
        sessionId,
        pageId,
        ...(session.metadata.tenantId !== undefined ? { tenantId: session.metadata.tenantId } : {}),
        signal: session.signal,
      },
      execute: () =>
        this.executePlan(sessionId, pageId, request.actions as unknown as ServiceActRequest[]),
      executionFailed: (plan) => !plan.ok,
      assertAuthority: () => {
        this.requirePage(sessionId, pageId);
      },
      didDispatch: controlled
        ? () => this.authority.didDispatchInScope(sessionId)
        : () => request.actions.length > 0,
      testedSeam: 'ui',
      signal: session.signal,
    });

    const plan: PlanReport = run.result ?? {
      ok: false,
      completed: 0,
      results: [],
      error:
        run.outcome.execution === 'not_started'
          ? { code: 'OUTCOME_NOT_EXECUTED', message: 'The outcome plan was not executed.' }
          : {
              code: 'OUTCOME_REPORT_UNAVAILABLE',
              message: 'The plan result is unavailable; dispatched effects may be unknown.',
            },
    };
    try {
      const report = parseReport({ plan, outcome: run.outcome });
      return parseReport(this.secretManager.redact(report));
    } catch {
      throw new ServiceError('INTERNAL', 'Invalid internal outcome report.');
    }
  }

  /**
   * Capture one physical page owner with separate execution and publication checks.
   * Internal only: publication conveys no engine read or dispatch authority.
   */
  private capturePageOwnerInScope(sessionId: string, pageId: string) {
    const session = this.requireSession(sessionId);
    const page = this.requirePage(sessionId, pageId);
    const enginePage = page.enginePage;
    const guard = this.authority.outputGuard(sessionId);
    const admission = this.authority.admissionInScope(sessionId);
    const sessionIncarnation = this.authority.sessionIncarnation(sessionId);
    const ownerSignal = this.authority.signal(sessionId);
    const publicationGuard = this.authority.publicationGuardInScope(sessionId);
    let revoked: unknown;
    let ownerRevoked: unknown;
    const assertPinned = () => {
      if (ownerRevoked !== undefined) throw ownerRevoked;
      try {
        if (
          this.authority.sessionIncarnation(sessionId) !== sessionIncarnation ||
          this.coordinator.get(sessionId) !== session ||
          this.pages.get(pageId) !== page ||
          page.sessionId !== sessionId ||
          page.enginePage !== enginePage ||
          ownerSignal.aborted
        )
          throw new ServiceError('CONTROL_REVOKED', 'Native form read owner changed.');
      } catch (error) {
        ownerRevoked = error;
        throw error;
      }
    };
    const assertOwner = () => {
      if (revoked !== undefined) throw revoked;
      try {
        guard();
        if (this.authority.admissionInScope(sessionId) !== admission)
          throw new ServiceError('CONTROL_REVOKED', 'Native form read admission changed.');
        assertPinned();
      } catch (error) {
        revoked = error;
        throw error;
      }
    };
    let publicationRevoked = false;
    const publication = Object.freeze({
      assertCurrent: () => {
        if (publicationRevoked)
          throw new ServiceError('CONTROL_REVOKED', 'Page publication revoked.');
        try {
          publicationGuard();
          assertPinned();
        } catch (error) {
          publicationRevoked = true;
          throw error;
        }
      },
    });
    assertOwner();
    return Object.freeze({
      identity: Object.freeze({ sessionId, pageId, sessionIncarnation }),
      enginePage,
      ownerSignal,
      assertAuthority: assertOwner,
      publication,
    });
  }

  prepareNativeFormReadInScope(sessionId: string, pageId: string): PreparedNativeFormRead {
    const owner = this.capturePageOwnerInScope(sessionId, pageId);
    const { enginePage, ownerSignal, assertAuthority: assertOwner } = owner;
    const assertRead = (signal?: AbortSignal) => {
      assertOwner();
      if (signal?.aborted)
        throw new ServiceError('CONTROL_REVOKED', 'Native form read was cancelled.');
    };

    let capture: EnginePage['captureNativeForm'];
    try {
      capture = enginePage.captureNativeForm;
    } catch {
      assertOwner();
      throw new ServiceError('ENGINE_UNSUPPORTED', 'Native form evidence capture is unavailable.');
    }
    assertOwner();
    if (typeof capture !== 'function')
      throw new ServiceError('ENGINE_UNSUPPORTED', 'Native form evidence capture is unavailable.');
    const captureNativeForm = capture;
    return Object.freeze({
      identity: owner.identity,
      assertAuthority: () => assertOwner(),
      publication: owner.publication,
      read: async (signal?: AbortSignal) => {
        assertRead(signal);
        const combinedSignal = signal ? AbortSignal.any([ownerSignal, signal]) : ownerSignal;
        return await this.authority.trackReadInScope(sessionId, async () => {
          assertRead(signal);
          let captured: unknown;
          try {
            captured = await Reflect.apply(captureNativeForm, enginePage, [
              { signal: combinedSignal },
            ]);
          } catch {
            assertOwner();
            if (signal?.aborted)
              throw new ServiceError('CONTROL_REVOKED', 'Native form read was cancelled.');
            throw new ServiceError('ENGINE_UNSUPPORTED', 'Native form evidence capture failed.');
          }
          assertRead(signal);
          let detached: NativeFormEvidence;
          try {
            detached = parseNativeFormEvidence(captured);
          } catch {
            assertOwner();
            if (signal?.aborted)
              throw new ServiceError('CONTROL_REVOKED', 'Native form read was cancelled.');
            throw new ServiceError(
              'ENGINE_UNSUPPORTED',
              'Native form evidence capture returned invalid data.'
            );
          }
          assertRead(signal);
          return detached;
        });
      },
    });
  }

  /** Internal native-form qualification; consuming this review never dispatches an action. */
  prepareEvidenceReviewInScope(
    sessionId: string,
    pageId: string,
    options: { action: Record<string, unknown>; source: EvidenceReviewSource }
  ): PreparedEvidenceReview {
    return this.prepareBoundEvidenceReview(sessionId, pageId, options);
  }

  /** Internal C3b composition only; public review creation remains a separate gate. */
  prepareApplicationSubmissionReviewInScope(
    sessionId: string,
    pageId: string,
    request: ApplicationRequest,
    source: EvidenceReviewSource
  ): PreparedEvidenceReview {
    // Same refusal as the public review and execute paths: a durable review is created only
    // while it could be executed (closes the J-b residual of an unapprovable pending review).
    if (
      (request as { executionRequirement?: unknown }).executionRequirement === 'durable' &&
      !this.durableAvailable()
    )
      throw new ServiceError(
        'CONTROL_REQUIRED',
        'durable execution requires a durable journal wired to this runtime; this runtime supports ephemeral only',
        false
      );
    const review = this.applicationAuthority.prepareOperationReviewInScope(sessionId, request);
    return this.prepareBoundEvidenceReview(
      sessionId,
      pageId,
      { action: review.action, source },
      review
    );
  }

  private prepareBoundEvidenceReview(
    sessionId: string,
    pageId: string,
    options: { action: Readonly<Record<string, unknown>>; source: EvidenceReviewSource },
    application?: PreparedApplicationOperationReview,
    capturedPage?: PreparedNativeFormRead
  ): PreparedEvidenceReview {
    try {
      const context = this.reviewContext(sessionId);
      const contextKey = canonicalJson(context);
      const action = JSON.parse(
        canonicalJson(snapshotJsonData(options.action, VERIFICATION_SNAPSHOT_LIMITS))
      ) as Record<string, unknown>;
      // Reuse the existing page/admission owner, without performing another native read.
      const page = capturedPage ?? this.prepareNativeFormReadInScope(sessionId, pageId);
      const publication = this.authority.captureReviewPublicationInScope(sessionId);
      const assertAuthority = () => {
        application?.assertCurrent();
        page.assertAuthority();
        if (canonicalJson(this.reviewContext(sessionId)) !== contextKey)
          throw new ServiceError('CONTROL_REVOKED', 'Review authority changed.');
      };
      return prepareEvidenceReview({
        gate: this.approvalGate,
        context,
        pageId,
        action,
        source: options.source,
        assertAuthority,
        publication: {
          assertCurrent: () => {
            application?.publication.assertCurrent();
            page.publication.assertCurrent();
            publication.assertCurrent();
          },
          assertPinned: () => {
            application?.publication.assertPinned();
            page.publication.assertCurrent();
            publication.assertCurrent();
          },
        },
        assertDisclosureSafe: (value) => this.assertReviewDisclosureSafe(value),
        trackRead: (read) => this.authority.trackReadInScope(sessionId, read),
        lifecycleSignal: this.authority.signal(sessionId),
      });
    } catch {
      throw new ServiceError('INVALID_REQUEST', 'Evidence review unavailable');
    }
  }

  private prepareApplicationConsent(
    review: PreparedApplicationOperationReview,
    tokenId: string
  ): PreparedApplicationConsent {
    const sessionId = review.sessionId;
    const context = this.reviewContext(sessionId);
    const signal = this.authority.signal(sessionId);
    let prepared: PreparedEvidenceReview | undefined;
    let assertPinned: (() => void) | undefined;
    let attempted = false;
    let consumed = false;
    return Object.freeze({
      consume: async () => {
        if (attempted) throw new ServiceError('CONTROL_REQUIRED', 'Submission consent unavailable');
        attempted = true;
        review.assertCurrent();
        const resolved = await this.resolveApproval(sessionId, tokenId, review);
        this.assertReviewContext(sessionId, context);
        review.assertCurrent();
        if (!resolved.prepared || !resolved.assertPinned)
          throw new ServiceError('CONTROL_REQUIRED', 'Submission consent unavailable');
        prepared = resolved.prepared;
        assertPinned = resolved.assertPinned;
        const result = await prepared.consume(tokenId, signal);
        this.assertReviewContext(sessionId, context);
        review.assertCurrent();
        consumed = result === true;
        return consumed;
      },
      assertCurrent: () => {
        if (!consumed || !prepared || !assertPinned)
          throw new ServiceError('CONTROL_REQUIRED', 'Submission consent unavailable');
        this.assertReviewContext(sessionId, context);
        review.assertCurrent();
        prepared.assertCurrent(signal);
        assertPinned();
        this.assertReviewContext(sessionId, context);
      },
    });
  }

  // ------------------------------------------------------------------
  // Application surface (shared-infra slice 2): thin wrappers around the
  // composed ApplicationAuthority. Every method demands a principal from
  // the surface; the authority itself enforces tenant match, binding
  // state and (for writes) operation identity + business version.
  // ------------------------------------------------------------------

  /** Operator-only: bind an application adapter to a resource while the human owns the session. */
  applicationBind(
    sessionId: string,
    principal: SessionPrincipal,
    input: unknown
  ): { adapter: string; resource: string } {
    const validated = validateApplicationBinding(input);
    if (!validated.ok) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `Invalid application bind request: ${validated.issues
          .map((issue) => `${issue.path || '(root)'}: ${issue.message}`)
          .join('; ')}`
      );
    }
    this.applicationAuthority.bind(sessionId, principal, validated.value);
    return { adapter: validated.value.adapter, resource: validated.value.resource };
  }

  /**
   * Operator-only: drop the binding. Like bind, this requires the human to
   * own the session and takes control as a side effect (epoch bump, any
   * prepared review invalidated) even when nothing is bound.
   */
  applicationUnbind(sessionId: string, principal: SessionPrincipal): { unbound: true } {
    this.applicationAuthority.unbind(sessionId, principal);
    return { unbound: true };
  }

  /**
   * The supersession marker (evidence-ref id format, <=128 chars): the operation ID when it
   * fits, else its SHA-256 prefix — deterministic, so the marker is stable per operation.
   */
  private supersessionMarker(operationId: string): string {
    const literal = `superseded.${operationId}`;
    if (literal.length <= 128) return literal;
    return `superseded.${createHash('sha256').update(operationId).digest('hex').slice(0, 32)}`;
  }

  /**
   * T5 J3c (D2, first half): close every actionable UNDISPATCHED record of one operation ID as a
   * marked pre-dispatch failure. Operator-only (ADR-025 human-operator principal): a tenant API
   * key authenticates as `operator` and is refused — writes change recorded outcomes. Legal only
   * on rev-1 records; dispatched work is settled or reconciled, never closed. The terminal
   * carries a supersession marker in the evidence-ref id format; it resolves to nothing.
   */
  async journalCloseOperation(
    operationId: string,
    principal: { actor: string; tenant: string }
  ): Promise<{ closed: number; truncated: boolean; unreadNamespaces?: string[] }> {
    const { records, truncated, unreadNamespaces } = await this.recoveryTargets(
      operationId,
      principal
    );
    // Actionability is PER RECORD (accepted design): close touches only the never-dispatched
    // records of the ID; dispatched or terminal siblings are other actions' business, never a
    // refusal here — a blanket refusal would deadlock mixed-state operations forever. Zero
    // eligible records is the conflict.
    const eligible = records.filter((record) => record.revision === 1 && !record.dispatched);
    if (eligible.length === 0)
      throw new ServiceError(
        'OPERATION_CONFLICT',
        'No undispatched record to close; dispatched work is settled or reconciled, terminal work is final'
      );
    let closed = 0;
    for (const record of eligible) {
      const commit = await this.recordJournals.get(record)?.commitTerminal({
        identity: record.identity,
        expectedRevision: 1,
        dispatched: false,
        terminal: { status: 'failed', evidenceRefIds: [this.supersessionMarker(operationId)] },
      });
      if (commit?.kind !== 'acknowledged')
        throw new ServiceError(
          'OPERATION_CONFLICT',
          `The journal did not apply the write (${commit?.kind ?? 'unavailable'}${commit && 'reason' in commit ? `: ${commit.reason}` : ''}) after ${closed} record(s) were closed; re-read before acting again`
        );
      closed += 1;
    }
    return { closed, truncated, ...(unreadNamespaces ? { unreadNamespaces } : {}) };
  }

  /** The recovery writes' shared opening (T5 J3c): the operation's in-doubt records
   * (dispatched, revision 2, not yet terminal), refusing when there is nothing to
   * recover. `action` names the verb in the refusal message. */
  private async inDoubtRecords(
    operationId: string,
    principal: { actor: string; tenant: string },
    action: string
  ) {
    const { records, truncated, unreadNamespaces } = await this.recoveryTargets(
      operationId,
      principal
    );
    const eligible = records.filter(
      (record) => record.revision === 2 && record.dispatched && record.terminal === undefined
    );
    if (eligible.length === 0)
      throw new ServiceError(
        'OPERATION_CONFLICT',
        `No in-doubt record to ${action}; undispatched work is closed, terminal work is final`
      );
    return { records: eligible, truncated, ...(unreadNamespaces ? { unreadNamespaces } : {}) };
  }

  /**
   * T5 J3c (D3, operator fallback): settle every in-doubt (dispatched, rev-2) record of one
   * operation ID as terminal `outcome_unknown`. Operator-only. IRREVERSIBLE: a settled record
   * can never be reconciled; try reconcile first. Claims nothing about the effect.
   */
  async journalSettleOperation(
    operationId: string,
    principal: { actor: string; tenant: string }
  ): Promise<{ settled: number; truncated: boolean; unreadNamespaces?: string[] }> {
    const {
      records: eligible,
      truncated,
      unreadNamespaces,
    } = await this.inDoubtRecords(operationId, principal, 'settle');
    let settled = 0;
    for (const record of eligible) {
      const commit = await this.recordJournals.get(record)?.commitTerminal({
        identity: record.identity,
        expectedRevision: 2,
        dispatched: true,
        terminal: { status: 'outcome_unknown', evidenceRefIds: [] },
      });
      if (commit?.kind !== 'acknowledged')
        throw new ServiceError(
          'OPERATION_CONFLICT',
          `The journal did not apply the write (${commit?.kind ?? 'unavailable'}${commit && 'reason' in commit ? `: ${commit.reason}` : ''}) after ${settled} record(s) were settled; re-read before acting again`
        );
      settled += 1;
    }
    return { settled, truncated, ...(unreadNamespaces ? { unreadNamespaces } : {}) };
  }

  /**
   * T5 J3c part 2 (D3, accepted design): reconcile every in-doubt record of one operation ID by
   * asking the bound adapter what truly happened. Operator-only (ADR-025 human-operator). An
   * adapter without `reconcile` refuses typed (settle instead); an answer of 'unknown' (or a
   * throwing adapter) resolves nothing and the record stays in doubt. 'committed'/'rejected'
   * commit the matching terminal with no evidence refs. Never replays the effect.
   */
  async journalReconcileOperation(
    operationId: string,
    principal: { actor: string; tenant: string }
  ): Promise<{
    reconciled: number;
    unresolved: number;
    truncated: boolean;
    unreadNamespaces?: string[];
  }> {
    const {
      records: eligible,
      truncated,
      unreadNamespaces,
    } = await this.inDoubtRecords(operationId, principal, 'reconcile');
    // Resolve every adapter BEFORE any write, so a missing reconcile refuses without a partial
    // result.
    const plans = eligible.map((record) => {
      const adapterId = record.identity.application?.adapterId;
      const reconcile = adapterId === undefined ? undefined : this.reconcilers.get(adapterId);
      if (!reconcile)
        throw new ServiceError(
          'CONTROL_REQUIRED',
          'The bound adapter cannot reconcile this operation; settle the record instead'
        );
      return { record, reconcile };
    });
    let reconciled = 0;
    let unresolved = 0;
    for (const { record, reconcile } of plans) {
      // No fingerprint crosses: binding is by tenant, application identity, incarnation and ID.
      let answer: unknown;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const bounded = new Promise<undefined>((settle) => {
          timer = setTimeout(() => settle(undefined), this.reconcileTimeoutMs);
        });
        answer = await Promise.race([
          bounded,
          reconcile({
            tenant: record.identity.key.tenantId,
            adapter: record.identity.application?.adapterId ?? '',
            resource: record.identity.application?.resourceId ?? '',
            bindingGeneration: record.identity.application?.bindingGeneration ?? '',
            sessionIncarnation: record.identity.key.sessionIncarnation,
            operationId: record.identity.key.operationId,
          }),
        ]);
      } catch {
        answer = undefined;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      // Read strictly: a plain object whose only own key is a data property `status`.
      let status: unknown;
      if (
        answer &&
        typeof answer === 'object' &&
        Object.getPrototypeOf(answer) === Object.prototype
      ) {
        const own = Object.getOwnPropertyDescriptors(answer);
        const keys = Reflect.ownKeys(own);
        if (keys.length === 1 && own.status && Object.hasOwn(own.status, 'value'))
          status = own.status.value;
      }
      if (status !== 'committed' && status !== 'rejected') {
        unresolved += 1;
        continue;
      }
      // J3d: commit in the namespace that OWNS the record (current or history).
      const commit = await this.recordJournals.get(record)?.commitTerminal({
        identity: record.identity,
        expectedRevision: 2,
        dispatched: true,
        terminal: { status: status === 'committed' ? 'completed' : 'failed', evidenceRefIds: [] },
      });
      if (commit?.kind !== 'acknowledged')
        throw new ServiceError(
          'OPERATION_CONFLICT',
          `The journal did not apply the write (${commit?.kind ?? 'unavailable'}${commit && 'reason' in commit ? `: ${commit.reason}` : ''}) after ${reconciled} record(s) were reconciled; re-read before acting again`
        );
      reconciled += 1;
    }
    return { reconciled, unresolved, truncated, ...(unreadNamespaces ? { unreadNamespaces } : {}) };
  }

  /** Shared recovery-write preconditions: journal open, human-operator principal, tenant-scoped. */
  private async recoveryTargets(operationId: string, principal: { actor: string; tenant: string }) {
    if (principal.actor !== 'human-operator')
      throw new ServiceError(
        'FORBIDDEN',
        'Journal recovery writes require the operator key; a tenant API key may only read'
      );
    // The recovery gate is an OPEN journal, not the accept horizon: the design's deadline for
    // these writes is retainUntil (30 days past ACCEPT_UNTIL), which the store enforces itself.
    // Reusing durableAvailable() would kill the fallback exactly when its deadline begins. J3d:
    // the current namespace and every open history namespace are searched; each record keeps the
    // journal it came from, and absence is claimed only when every namespace answered.
    const configured = [
      ...(this.operationJournal ? [this.operationJournal] : []),
      ...this.historyJournals,
    ];
    if (!configured.some((journal) => journal.health === 'open'))
      throw new ServiceError('JOURNAL_UNAVAILABLE', 'No open durable journal');
    const { entries, truncated, unreadNamespaces, lastReason } = await searchJournalNamespaces(
      configured,
      { tenantId: principal.tenant, operationId, actionableOnly: true }
    );
    if (entries.length === 0 && unreadNamespaces.length + this.refusedHistoryNamespaces.length > 0)
      throw new ServiceError(
        'JOURNAL_UNAVAILABLE',
        `The journal refused this write (${lastReason}); history is unread, not absent`
      );
    if (entries.length === 0)
      throw new ServiceError(
        'NOT_FOUND',
        'No actionable record of this operation in the searched namespaces'
      );
    for (const entry of entries) this.recordJournals.set(entry.record, entry.journal);
    // Partial recovery is allowed (records found act), but never silent about what it could not
    // read: the response names those namespaces.
    const unread = [...unreadNamespaces, ...this.refusedHistoryNamespaces];
    return {
      records: entries.map((entry) => entry.record),
      truncated,
      ...(unread.length > 0 ? { unreadNamespaces: unread } : {}),
    };
  }

  /**
   * C4b (J-d): durable application writes are available only while an attached journal is open
   * and its namespace still accepts new intents. Never a configuration claim.
   */
  private durableAvailable(): boolean {
    const journal = this.operationJournal;
    return (
      journal !== undefined &&
      this.authority.journalOpen() &&
      Date.now() < journal.namespace.acceptUntil
    );
  }

  /** Discovery: the bound adapter's operations, or null when nothing is bound. */
  async applicationDiscover(
    sessionId: string,
    principal: SessionPrincipal,
    publication?: Parameters<ApplicationAuthority['discover']>[2]
  ): Promise<Awaited<ReturnType<ApplicationAuthority['discover']>>> {
    // C4b: surface the execution-requirement capability so callers can discover what the
    // runtime supports before dispatching. It is added on the PUBLISHED value too (REST
    // publishes, it does not use the return value), and never to "nothing bound" (null).
    type Discovery = Awaited<ReturnType<ApplicationAuthority['discover']>>;
    const withWriteExecution = <T extends Discovery>(discovery: T): T =>
      discovery === null || 'replay' in discovery
        ? discovery
        : ({
            ...discovery,
            writeExecution: {
              defaultRequirement: 'ephemeral',
              // Durable is advertised only while it would be accepted (J-d).
              supportedRequirements: this.durableAvailable()
                ? ['ephemeral', 'durable']
                : ['ephemeral'],
            },
          } as unknown as T);
    // Snapshot first (validates and captures publish now, as every publication path does).
    const options = publication === undefined ? undefined : snapshotPublication(publication);
    const published =
      options === undefined
        ? undefined
        : {
            timeoutMs: options.timeoutMs,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            publish: (
              value: Parameters<typeof options.publish>[0],
              context: Parameters<typeof options.publish>[1]
            ) => options.publish(withWriteExecution(value), context),
          };
    return withWriteExecution(
      await this.applicationAuthority.discover(sessionId, principal, published)
    );
  }

  /** Allocate one pending review; no execution identity is reserved or dispatched. */
  async applicationReview(
    sessionId: string,
    principal: SessionPrincipal,
    input: unknown,
    publicationOptions?: SessionPublication<OperatorApprovalView>
  ): Promise<OperatorApprovalView> {
    const publication =
      publicationOptions === undefined ? undefined : snapshotPublication(publicationOptions);
    let disclosure: PreparedReviewDisclosure | undefined;
    if (principal.actor !== 'operator') throw new ServiceError(...FLOOR_OPERATOR_REQUIRED);
    const validated = validateApplicationReview(input);
    if (!validated.ok)
      throw new ServiceError('INVALID_REQUEST', 'Invalid application review request');
    // A durable review that could not be executed is refused here with the same typed reason
    // as execute, rather than reaching evidence selection.
    if (validated.value.request.executionRequirement === 'durable' && !this.durableAvailable())
      throw new ServiceError(
        'CONTROL_REQUIRED',
        'durable execution requires a durable journal wired to this runtime; this runtime supports ephemeral only',
        false
      );
    const result = await this.authority.run(
      sessionId,
      principal,
      {},
      async () => {
        disclosure = await this.prepareApplicationReviewInScope(sessionId, validated.value);
        return disclosure.view;
      },
      undefined,
      publication
        ? {
            ...publication,
            publish: async (value, context) => {
              if (!disclosure)
                throw new ServiceError('CONTROL_REVOKED', 'Review publication unavailable');
              const output = composePublicationContext(context, disclosure.assertCurrent);
              output.assertCurrent();
              await publication.publish(value, output);
              output.assertCurrent();
            },
          }
        : undefined
    );
    if ('replay' in result) throw new ServiceError('INTERNAL', 'Application review unavailable');
    return result;
  }

  /** Internal inert disclosure for an already admitted review; no transport or new ticket. */
  async prepareApplicationReviewInScope(
    sessionId: string,
    input: unknown
  ): Promise<PreparedReviewDisclosure> {
    const validated = validateApplicationReview(input);
    if (!validated.ok)
      throw new ServiceError('INVALID_REQUEST', 'Invalid application review request');
    // A durable review that could not be executed is refused here with the same typed reason
    // as execute, rather than reaching evidence selection.
    if (validated.value.request.executionRequirement === 'durable' && !this.durableAvailable())
      throw new ServiceError(
        'CONTROL_REQUIRED',
        'durable execution requires a durable journal wired to this runtime; this runtime supports ephemeral only',
        false
      );
    const body = validated.value;
    const context = this.reviewContext(sessionId);
    const originalPage = this.prepareNativeFormReadInScope(sessionId, body.pageId);
    const intent = this.applicationAuthority.prepareOperationReviewInScope(sessionId, body.request);
    intent.assertCurrent();
    originalPage.assertAuthority();
    this.assertReviewContext(sessionId, context);
    const application = selectApplicationReview(intent.action);
    if (!application) throw new ServiceError('INVALID_REQUEST', 'Application review unavailable');
    const { prepared, assertPinned, assertOwners } = this.prepareConfiguredEvidenceReview(
      sessionId,
      context,
      { pageId: body.pageId, source: body.source, application },
      intent,
      originalPage
    );
    const view = await prepared.generate(this.authority.signal(sessionId));
    assertPinned();
    const disclosure = prepared.capturePublication(view);
    // Finish with captured-owner comparisons after all source/application callbacks.
    assertOwners();
    this.assertReviewDisclosureSafe(disclosure.view);
    assertOwners();
    return disclosure;
  }

  /** Dispatch one application operation. Writes require operation ID + expected version. */
  async applicationExecute(
    sessionId: string,
    principal: SessionPrincipal,
    input: unknown,
    publication?: Parameters<ApplicationAuthority['execute']>[3],
    replay?: OperationPublication
  ): Promise<Awaited<ReturnType<ApplicationAuthority['execute']>>> {
    const validated = validateApplicationExecute(input);
    if (!validated.ok) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `Invalid application execute request: ${validated.issues
          .map((issue) => `${issue.path || '(root)'}: ${issue.message}`)
          .join('; ')}`
      );
    }
    // ADR-025 §5: application.execute is refused outright in a marked
    // session — operator credentials never reach an application operation.
    if (this.sessionCredentialSources.get(sessionId) === 'operator')
      throw new ServiceError(
        'POLICY_DENIED',
        'application.execute is not available in a session holding operator credentials',
        false,
        { credentialSource: 'operator' }
      );
    // C4b (J-d): 'durable' is accepted only while the attached journal is open and accepting;
    // otherwise it is refused before any identity is reserved. The application authority refuses
    // it again on its own (defence in depth) and journals it when accepted.
    const executionRequirement = (validated.value as { executionRequirement?: string })
      .executionRequirement;
    if (executionRequirement === 'durable' && !this.durableAvailable()) {
      throw new ServiceError(
        'CONTROL_REQUIRED',
        'durable execution requires a durable journal wired to this runtime; this runtime supports ephemeral only',
        false
      );
    }
    // 'ephemeral' (explicit or omitted) passes through: the authority's request normalizer drops
    // it behind its own caller-data checks, and refuses any other requirement.
    return this.applicationAuthority.execute(
      sessionId,
      principal,
      validated.value,
      publication,
      replay
    );
  }

  /** Read one application receipt by its operation ID. */
  async applicationReceipt(
    sessionId: string,
    principal: SessionPrincipal,
    operationId: string,
    publication?: SessionPublication<unknown>
  ): Promise<unknown> {
    return this.applicationAuthority.lookupReceipt(sessionId, principal, operationId, publication);
  }

  /**
   * TD-BROWSER-8 Phase 2: poll until an element whose name contains
   * `label` appears, then return ITS resolved (service-level) ref - a
   * caller cannot supply a ref for an element that does not exist yet at
   * plan-authoring time. Ticks use RAW engine observations, not
   * this.observe() - a full observe() per tick would replace
   * lastObservation and consume one of the bounded history slots, evicting
   * the mint-revision baseline verified-mode remap depends on. Only the
   * final hit runs a real observe(), which also mints the actionable ref.
   */
  private async waitForLabel(
    sessionId: string,
    pageId: string,
    label: string,
    waitMs?: number
  ): Promise<string> {
    const page = this.requirePage(sessionId, pageId);
    // waitMs arrives from the public plan route unvalidated (the plan body
    // is a loose array until PlanStepSchema lands). A non-number ("abc")
    // or non-finite (1e308 -> Infinity deadline) value used to poison the
    // deadline arithmetic - `Date.now() >= NaN` is always false, so the
    // poll loop below never exited (unbounded observe churn, forever).
    // Validate hard: reject garbage, bound the sane range, default 5000.
    if (
      waitMs !== undefined &&
      (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 100 || waitMs > 60_000)
    ) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `waitMs must be a finite number between 100 and 60000; got ${JSON.stringify(waitMs)}`,
        false
      );
    }
    const boundedWaitMs = waitMs ?? 5000;
    const deadline = Date.now() + boundedWaitMs;
    while (true) {
      const raw = await page.enginePage.observe({});
      const hit = raw.elements.some(
        (element) => typeof element.name === 'string' && element.name.includes(label)
      );
      if (hit) {
        const observed = (await this.observe(sessionId, pageId, {
          mode: 'interactive',
        })) as unknown as { elements: Array<{ ref: string; name?: string }> };
        const resolved = observed.elements.find(
          (element) => typeof element.name === 'string' && element.name.includes(label)
        );
        if (resolved === undefined) {
          // Present in the raw tick but not in the redacted/normalized
          // observation - it exists but under interactive-mode filtering
          // it doesn't qualify as actionable. Treat as a miss.
          if (Date.now() >= deadline) {
            throw new ServiceError(
              'ACTION_TIMEOUT',
              `waitForLabel: '${label}' matched a raw element but never became actionable within ${boundedWaitMs}ms`,
              true
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
          continue;
        }
        return resolved.ref;
      }
      if (Date.now() >= deadline) {
        throw new ServiceError(
          'ACTION_TIMEOUT',
          `waitForLabel: no element matching '${label}' appeared within ${boundedWaitMs}ms`,
          true
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private churn = new Map<string, number>();
  private churnKey(sessionId: string, pageId: string): string {
    return `${sessionId}:${pageId}`;
  }
  private bumpChurn(key: string): void {
    this.churn.set(key, (this.churn.get(key) ?? 0) + 1);
  }
  private decayChurn(key: string): void {
    this.churn.set(key, Math.max(0, (this.churn.get(key) ?? 0) - 1));
  }
  private churnMode(key: string): 'stable' | 'verified' {
    return (this.churn.get(key) ?? 0) >= 3 ? 'verified' : 'stable';
  }

  /** TD-BROWSER-8: self-contained snapshot payload for one-shot LLM reasoning. */
  async getSnapshot(
    sessionId: string,
    pageId: string,
    bounds?: { maxElements?: number; maxBytes?: number; controls?: boolean }
  ): Promise<{
    url: string;
    title: string;
    revision: number;
    mode: 'stable' | 'verified';
    fields: Array<{ ref: string; role: string; label: string }>;
    /**
     * Opt-in minted custom controls (rounds 3-6): PROJECTED from the single
     * shared engine observe (never a second observe — that bumped revisions
     * and invalidated the same response's refs), budgeted separately from
     * fields so neither can cut the other. controlsProjection discloses
     * matched/total for the controls list itself. Engines without the
     * formControls enrichment (Safari, Obscura) mint nothing — an empty
     * array means "none minted", not "page has none" (ADR-021 scope).
     */
    controls?: SnapshotControl[];
    /** matched = controls returned, total = controls minted in the shared
     * pass; matched < total discloses truncation of the controls list. */
    controlsProjection?: { matched: number; total: number };
    truncated?: boolean;
    degraded?: boolean;
    interactionHint?: string;
    degradedReason?:
      | 'aria-snapshot-timeout'
      | 'dom-semantic-subset'
      | 'empty-snapshot-nonempty-dom'
      | 'nested_content_unobservable';
  }> {
    // ONE engine observe for everything (adversarial review round-5/F1):
    // a second observe with a differing include set trips the engine's
    // changed-detection (element count N vs N+M), bumps the revision, and
    // invalidates every ref this same response just minted. The controls
    // view is therefore PROJECTED from the shared pass, not re-observed.
    const state = await this.observeInternal(sessionId, pageId, {
      mode: 'interactive',
      ...(bounds?.controls === true ? { include: ['formControls' as const] } : {}),
    });
    const redacted = this.secretManager.redact(state) as typeof state & {
      elements: Array<{ ref: string; role: string; name?: string; context?: string }>;
    };
    // Fields view: the caller's budget applied to the aria-snapshot
    // elements ONLY — minted controls sort last in the combined list, so
    // budgeting the combined list silently cut exactly the rows a
    // controls=true caller opted into (round-4/F1).
    // Round-7/F2: budget EngineErrors must surface as 400 INVALID_REQUEST,
    // not 500 INTERNAL — the same normalization paginateObservation applies.
    // Round-15/F3: ONE budget wrapper with an onTruncated policy — the
    // fields and controls views shared two drifted catch blocks.
    const budgetWithPolicy = (
      source: Parameters<typeof budgetObservation>[0],
      options: Parameters<typeof budgetObservation>[1],
      onTruncated?: () => ReturnType<typeof budgetObservation>
    ): ReturnType<typeof budgetObservation> => {
      try {
        return budgetObservation(source, options);
      } catch (error) {
        if (
          onTruncated !== undefined &&
          error instanceof Error &&
          (error as { code?: string }).code === 'OUTPUT_TRUNCATED'
        ) {
          return onTruncated();
        }
        const detail = normalizeEngineError(error);
        throw new ServiceError(detail.code, detail.message, detail.retryable, detail.details);
      }
    };
    // Round-10/F4: minted enrichment rows carry attributes.tag (the DOM tag
    // the scan discovered); a GENUINE aria role="control" element does not.
    // Filter on that marker — never the bare role string — so legal custom
    // roles stay in fields.
    // Round-15/F2: the DECLARED protocol marker — no more textual
    // role/attributes inference.
    const isMinted = (e: { minted?: boolean }): boolean => e.minted === true;
    const fieldsBudget = budgetWithPolicy(
      {
        ...redacted,
        elements: redacted.elements.filter((e) => !isMinted(e)),
      },
      {
        ...(bounds?.maxElements !== undefined ? { maxElements: bounds.maxElements } : {}),
        ...(bounds?.maxBytes !== undefined ? { maxBytes: bounds.maxBytes } : {}),
      }
    );
    // Controls view: same shared pass, projected to role "control" —
    // truncation disclosed via matched/total + continuation.
    let controlsBlock:
      | { controls: SnapshotControl[]; controlsProjection: { matched: number; total: number } }
      | undefined;
    if (bounds?.controls === true) {
      // Round-6/F2+F3: matched/total are ABOUT THE CONTROLS LIST — the
      // projection echo's total counts every shared-pass element (aria
      // fields included), which reads as truncation. The budget is a large
      // explicit cap with truncation disclosed by matched < total; no
      // resume cursor is exposed (snapshot has no continueFrom surface, so
      // a cursor would be permanently dead).
      // Round-12/F2: one predicate everywhere — the projection, the
      // mintedTotal, and the fields filter all use isMinted so matched can
      // never exceed total and no element lands in both lists. The minted
      // REF SET is computed on the redacted (pre-projection) elements —
      // the projection's element shaping strips attributes, so isMinted
      // cannot run on the shaped list.
      const mintedRefs = new Set(redacted.elements.filter((e) => isMinted(e)).map((e) => e.ref));
      const mintedTotal = mintedRefs.size;
      const projected = projectObservation(redacted, {
        roles: ['control'],
      });
      // Restrict to minted rows only (a genuine aria role="control" element
      // that matched the roles filter stays in fields).
      projected.elements = projected.elements.filter((e) => mintedRefs.has(e.ref));
      // (round-13/F6: the echo overwrite removed — controlsProjection is
      // computed independently from budgeted.elements.length/mintedTotal;
      // a dead second source invited drift.)
      // Round-8/F1: the caller's byte budget applies to the controls list
      // too — a separate element cap alone let controls[] ride unbounded
      // past maxBytes by orders of magnitude.
      // Round-13/F3: an ADDITIVE opt-in must never fail a snapshot that
      // succeeded without it — if the byte budget cannot fit the controls
      // view even at one element, degrade to the empty list with the
      // matched<total disclosure instead of throwing OUTPUT_TRUNCATED.
      // Round-14/F3: the caller's maxBytes caps the COMBINED response —
      // the controls budget gets the bytes remaining after the fields view,
      // never a second full allowance (which doubled the documented cap).
      // Round-15/F1: UTF-8 bytes (the budget's unit), not code units.
      const serializedFields = Buffer.byteLength(JSON.stringify(fieldsBudget), 'utf8');
      const controlBudgetOptions = {
        maxElements: MAX_FORM_CONTROLS_PER_ROOT * 10,
        ...(bounds?.maxBytes !== undefined
          ? { maxBytes: Math.max(1, bounds.maxBytes - serializedFields) }
          : {}),
      };
      const budgetedControls = budgetWithPolicy(projected, controlBudgetOptions, () => ({
        ...projected,
        elements: [],
        truncated: true,
      }));
      controlsBlock = {
        controls: budgetedControls.elements.map(
          (c): SnapshotControl => ({
            ref: c.ref,
            role: c.role,
            label: c.name ?? '',
            ...(c.context !== undefined ? { context: c.context } : {}),
          })
        ),
        controlsProjection: {
          matched: budgetedControls.elements.length,
          total: mintedTotal,
        },
      };
    }
    return {
      url: fieldsBudget.url,
      title: fieldsBudget.title,
      revision: fieldsBudget.revision,
      mode: this.churnMode(`${sessionId}:${pageId}`),
      fields: fieldsBudget.elements.map((e) => ({
        ref: e.ref,
        role: e.role,
        label: e.name ?? '',
      })),
      ...(controlsBlock?.controls !== undefined ? { controls: controlsBlock.controls } : {}),
      ...(controlsBlock?.controlsProjection !== undefined
        ? { controlsProjection: controlsBlock.controlsProjection }
        : {}),
      ...(fieldsBudget.truncated === true ? { truncated: true } : {}),
      // Whole-body ariaSnapshot fallback signal (see observe()): a
      // one-shot-plan caller must see this just as clearly as observe
      // does, since `fields` alone looks structurally identical either way.
      ...(fieldsBudget.interactionHint ? { interactionHint: fieldsBudget.interactionHint } : {}),
      ...(redacted.degraded === true ? { degraded: true } : {}),
      ...(redacted.degradedReason !== undefined ? { degradedReason: redacted.degradedReason } : {}),
    };
  }

  // ---- pages --------------------------------------------------------------

  async createPage(sessionId: string, request?: { url?: string }): Promise<ServicePageView> {
    this.assertInputAdmitted(sessionId);
    const session = this.requireSession(sessionId);
    this.coordinator.updateActivity(sessionId);

    // Validate a requested url before the page exists so a bad request
    // creates nothing; navigate() below remains the enforcing path for
    // egress policy once the page is live.
    if (request?.url !== undefined) {
      if (typeof request.url !== 'string') {
        throw new ServiceError('INVALID_REQUEST', 'url must be a string', false);
      }
      let parsed: URL;
      try {
        parsed = new URL(request.url);
      } catch {
        throw new ServiceError(
          'INVALID_REQUEST',
          `Invalid URL: ${request.url.slice(0, 100)}`,
          false
        );
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ServiceError(
          'POLICY_DENIED',
          `Navigation accepts http(s) URLs only; '${parsed.protocol}' is not permitted.`,
          false,
          { url: redactUrl(request.url) }
        );
      }
    }

    const create = () =>
      session.engineSession.newPage().catch((error: unknown) => {
        throw error instanceof EngineError ? this.mapError(error, 'createPage') : error;
      });
    const rawPage = await (this.controlledContexts.has(session)
      ? this.authority.dispatchInScope(sessionId, create)
      : create());
    if (session.signal.aborted) {
      await rawPage.close().catch(() => {});
      throw new ServiceError('SESSION_NOT_FOUND', 'Session ended during page creation');
    }
    const enginePage = this.guardPage(sessionId, rawPage);
    const pageId = `pg_${++this.pageCounter}_${enginePage.id}`;
    this.pages.set(pageId, { sessionId, enginePage, revision: 1, history: new Map() });

    // Stream engine events to session subscribers until the page closes.
    this.pumpEvents(sessionId, pageId, enginePage);

    // A page-less session contract is easy to miss (TD-BROWSER-11): when
    // the caller asks for a url at creation, land the page on it instead
    // of silently ignoring the field.
    if (request?.url !== undefined) {
      try {
        const navigation = await this.navigate(sessionId, pageId, { url: request.url });
        if (navigation.status === 'blocked' || navigation.status === 'timeout') {
          // Engines may return a failed outcome instead of throwing. Creation
          // must not turn that outcome into a ready page; use the same bounded
          // error and teardown path as a thrown navigation failure.
          const scopeValue = navigation.scope;
          const scope =
            navigation.status === 'blocked' && isScopeDenialCode(scopeValue)
              ? scopeValue
              : undefined;
          // navigate() is the single reason normalization point: every
          // non-success result it returns already carries a valid reason
          // (its own 'engine_error' fallback included), so no re-validation.
          const reason = (
            scope !== undefined ? 'egress_policy' : navigation.reason
          ) as NavigationFailureReason;
          const code =
            navigation.status === 'timeout'
              ? 'NAVIGATION_TIMEOUT'
              : reason === 'egress_policy'
                ? 'POLICY_DENIED'
                : 'INTERNAL';
          // One envelope (protocol) for the message and details; the wire
          // code stays the service-level ProtocolErrorCode above.
          const detail = navigationFailureDetailFromParts({
            reason,
            ...(reason === 'egress_policy' ? { refusal: refusalFacts(navigation) } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(navigation.scopeDenials ? { scopeDenials: navigation.scopeDenials } : {}),
          });
          throw new ServiceError(code, detail.message, detail.retryable, detail.details);
        }
      } catch (error) {
        if (this.authority.get(sessionId)?.view().state === 'PAUSE_REQUESTED') throw error;
        // Runtime navigate failures (DNS, refused, egress policy) happen
        // after registration; leaving the page in would surface a live
        // about:blank page the caller believes was never created. Mirror
        // closePage's teardown and rethrow the navigate error.
        try {
          await enginePage.close();
        } catch {
          // An engine that refuses the close must not mask the navigate error.
        }
        this.pages.delete(pageId);
        this.churn.delete(this.churnKey(sessionId, pageId));
        throw error;
      }
    }

    return { pageId, sessionId, status: 'ready' };
  }

  async getPage(sessionId: string, pageId: string): Promise<ServicePageView | undefined> {
    const page = this.pages.get(pageId);
    if (!page || page.sessionId !== sessionId) {
      return undefined;
    }
    const cachedUrl = page.enginePage.getCachedUrl?.();
    const url = typeof cachedUrl === 'string' ? this.secretManager.redact(cachedUrl) : undefined;
    const title = await page.enginePage.getTitle?.().catch(() => undefined);
    return {
      pageId,
      sessionId,
      status: 'active',
      ...(url !== undefined ? { url } : {}),
      ...(title !== undefined ? { title: this.secretManager.redact(title) } : {}),
      ...(page.openerPageId !== undefined ? { openerPageId: page.openerPageId } : {}),
    };
  }

  /**
   * Pages of a session in creation order. Pages exist only once created
   * through the create-page endpoint; this listing is the discovery path
   * when that response was lost and the answer to "which page ids are
   * live here". `url` uses only the engine's optional synchronous cache;
   * discovery never queues browser I/O or waits for a live URL lookup.
   */
  async listPages(sessionId: string): Promise<ServicePageView[]> {
    this.requireSession(sessionId);
    const result: ServicePageView[] = [];
    for (const [pageId, page] of this.pages) {
      if (page.sessionId !== sessionId) continue;
      let url: string | undefined;
      try {
        const cached = page.enginePage.getCachedUrl?.();
        url = typeof cached === 'string' ? cached : undefined;
      } catch {
        // Optional metadata must not prevent discovery of a live page ID.
      }
      result.push(
        this.secretManager.redact({
          pageId,
          sessionId,
          status: 'active',
          ...(url !== undefined ? { url } : {}),
          ...(page.openerPageId !== undefined ? { openerPageId: page.openerPageId } : {}),
        })
      );
    }
    return result;
  }

  async closePage(sessionId: string, pageId: string): Promise<void> {
    const page = this.requirePage(sessionId, pageId);
    this.coordinator.updateActivity(sessionId);

    await page.enginePage.close();
    this.pages.delete(pageId);
    this.churn.delete(this.churnKey(sessionId, pageId));
  }

  // ---- navigation ---------------------------------------------------------

  async navigate(
    sessionId: string,
    pageId: string,
    request: { url: string; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | undefined }
  ): Promise<import('@agentbrowser/engine').NavigationResult> {
    return this.inTurn(sessionId, pageId, () => this.navigateNow(sessionId, pageId, request));
  }

  private async navigateNow(
    sessionId: string,
    pageId: string,
    request: Parameters<AgentBrowserService['navigate']>[2]
  ): Promise<import('@agentbrowser/engine').NavigationResult> {
    return this.traced('navigate', { sessionId, pageId }, async (span) => {
      this.assertInputAdmitted(sessionId);
      const page = this.requirePage(sessionId, pageId);
      this.coordinator.updateActivity(sessionId);

      const url = request.url;
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new ServiceError('INVALID_REQUEST', `Invalid URL: ${url.slice(0, 100)}`, false);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ServiceError(
          'POLICY_DENIED',
          `Navigation accepts http(s) URLs only; '${parsed.protocol}' is not permitted.`,
          false,
          { url: redactUrl(url), reason: 'egress_policy' }
        );
      }

      const hostname = this.hostnameOf(url);
      const policySpan = this.tracer?.startSpan(
        'policy.check',
        this.secretManager.redact({ hostname }),
        span
      );
      const checkPolicy = async () => {
        const policy = this.sessionPolicies.get(sessionId);
        if (!policy) throw new ServiceError('SESSION_NOT_FOUND', 'Session policy is unavailable');
        // An engagement-scope policy offers a non-spending preflight: the
        // full denial checks without consuming budget, so the wire-level
        // choke point is the only spender (a navigation is not charged
        // twice). Other policies preflight through checkRequest as before.
        const scoped = policy as unknown as {
          preflightCheck?: (r: { hostname: string; url: string; method?: string }) => Promise<void>;
        };
        if (typeof scoped.preflightCheck === 'function') {
          // Document navigations are GETs; the preflight must say so or a
          // method-scoped engagement would false-deny every navigation
          // (the wire check carries the real method and allows it).
          await scoped.preflightCheck({ hostname, url, method: 'GET' });
        } else {
          await policy.checkRequest({ hostname, url });
        }
      };
      try {
        await checkPolicy();
        if (policySpan) {
          this.tracer?.endSpan(policySpan, { allowed: true });
        }
      } catch (error) {
        if (policySpan) {
          this.tracer?.failSpan(
            policySpan,
            'POLICY_DENIED',
            this.secretManager.redact(error instanceof Error ? error.message : String(error))
          );
          this.tracer?.endSpan(policySpan);
        }
        // T10 M2: a navigation the scope refused before the wire is part of the record.
        const scopeCode = (error as { details?: { scope?: unknown } }).details?.scope;
        if (isScopeDenialCode(scopeCode)) {
          const target = new URL(url);
          const summary = this.deniedHosts.get(sessionId);
          if (summary) {
            const row = summary.hosts.find((entry) => entry.hostname === hostname);
            if (row) {
              row.count += 1;
              row.codes[scopeCode] = (row.codes[scopeCode] ?? 0) + 1;
              row.resourceTypes.document = (row.resourceTypes.document ?? 0) + 1;
            } else if (summary.hosts.length < 256)
              summary.hosts.push({
                hostname,
                count: 1,
                codes: { [scopeCode]: 1 },
                resourceTypes: { document: 1 },
              });
            else summary.truncated = true;
          }
          this.traceScopeDenial(sessionId, { method: 'GET', url, scope: scopeCode }, pageId);
          this.sessionLedgers.get(sessionId)?.append('preflight.denied', {
            method: 'GET',
            url: `${target.origin}${target.pathname}`,
            hostname,
            scope: scopeCode,
            pageId,
          });
        }
        await this.destinationAccess
          .get(sessionId)
          ?.ask(error, url, checkPolicy, refuseForOperator);
        throw this.mapError(error);
      }

      // Dispatch invalidates public refs even if navigation commits an error
      // document or rejects. Preflight policy refusal above leaves refs intact.
      page.revision += 1;
      page.lastObservation = undefined;
      let result: Awaited<ReturnType<EnginePage['navigate']>>;
      // T10 M5: page attribution and a live subscription avoid session-wide
      // deltas, clock races and bounded-history eviction during long loads.
      const scopeDenials: Record<string, number> = {};
      let navigationRequests = 0;
      const navigationOwner = this.coordinator.get(sessionId);
      const unsubscribe = this.sessionScopes.has(sessionId)
        ? this.subscribe(sessionId, (event) => {
            if (event.pageId !== pageId) return;
            if (event.type === 'request.finished' || event.type === 'request.failed')
              navigationRequests++;
            if (event.type !== 'request.failed') return;
            const code = event.data?.scope;
            if (isScopeDenialCode(code)) scopeDenials[code] = (scopeDenials[code] ?? 0) + 1;
          })
        : undefined;
      const denialDetails = () =>
        Object.keys(scopeDenials).length > 0 ? { scopeDenials: { ...scopeDenials } } : {};
      try {
        result = await page.enginePage.navigate({
          url,
          ...(request.waitUntil !== undefined ? { waitUntil: request.waitUntil } : {}),
        });
      } catch (error) {
        const failure = normalizeNavigationFailure(error);
        if (failure.code === 'ENGINE_CRASHED') {
          const errorDetail = this.secretManager.redact(
            error instanceof Error ? error.message : String(error)
          );
          await this.recoverFromCrash(sessionId, 'navigate: engine crashed', errorDetail);
          throw new ServiceError(
            'ENGINE_CRASHED',
            'The browser engine closed; the session has been terminated.',
            false,
            { reason: 'engine_error', ...denialDetails() }
          );
        }
        throw new ServiceError(failure.code, failure.message, failure.retryable, {
          ...failure.details,
          ...denialDetails(),
        });
      } finally {
        unsubscribe?.();
      }

      if (
        result.status === 'success' &&
        navigationOwner &&
        !navigationOwner.signal.aborted &&
        this.coordinator.get(sessionId) === navigationOwner
      ) {
        for (const host of this.sessionScopes.get(sessionId)?.status().allowedHosts ?? [])
          if (hostMatchesPattern(this.hostnameOf(url), host))
            this.pageCostHistory.note(
              navigationOwner.metadata.tenantId ?? '',
              host,
              navigationRequests
            );
      }

      return this.secretManager.redact({
        status: result.status,
        url: result.url,
        redirectChain: result.redirectChain,
        ...(result.status !== 'success'
          ? {
              reason: isNavigationFailureReason(result.reason) ? result.reason : 'engine_error',
              ...denialDetails(),
            }
          : {}),
        ...(result.status === 'blocked' && isScopeDenialCode(result.scope)
          ? { scope: result.scope }
          : {}),
        ...(result.status === 'blocked' ? refusalFacts(result) : {}),
      });
    });
  }

  // ---- observation --------------------------------------------------------

  async observe(
    sessionId: string,
    pageId: string,
    request: PartialObservation
  ): Promise<PageState> {
    const publication = this.captureOwnerPublication(sessionId);
    try {
      // Preserve request-validation precedence before capturing read authority.
      if (!validateObservationRequest(request).ok)
        return await this.observeInternal(sessionId, pageId, request);
      const sessionOwner = this.requireSession(sessionId);
      const pageOwner = this.requirePage(sessionId, pageId);
      const control = this.controlledContexts.has(sessionOwner)
        ? this.capturePageOwnerInScope(sessionId, pageId)
        : undefined;
      const assertCurrent = () => {
        control?.assertAuthority();
        if (
          this.coordinator.get(sessionId) !== sessionOwner ||
          sessionOwner.signal.aborted ||
          this.pages.get(pageId) !== pageOwner ||
          pageOwner.sessionId !== sessionId
        )
          throw new ServiceError('CONTROL_REVOKED', 'Observation owner changed');
      };
      assertCurrent();
      const observation = await this.observeInternal(sessionId, pageId, request, {
        publication,
        assertCurrent,
      });
      assertCurrent();
      if (request.sinceRevision !== undefined)
        return this.paginateObservation(
          this.diffObservation(pageOwner, observation, request.sinceRevision),
          request,
          publication,
          observation
        );
      return this.paginateObservation(observation, request, publication);
    } catch (error) {
      throw this.publicationError(error, 'observe', publication);
    }
  }

  /**
   * The engine+history pass of observe WITHOUT pagination: one engine
   * observe, ref bridge, history. getSnapshot's controls path consumes this
   * so its SECOND view derivation never runs a second engine observe — a
   * differing element count trips the engine's changed-detection, bumps the
   * revision, and invalidates every ref the first view just minted
   * (adversarial review round-5/F1). Callers must redact before returning
   * any derived view.
   */
  private async observeInternal(
    sessionId: string,
    pageId: string,
    request: PartialObservation,
    owner?: { publication: OwnerPublication; assertCurrent(): void }
  ): Promise<PageState> {
    const checked = validateObservationRequest(request);
    if (!checked.ok)
      throw new ServiceError(
        'INVALID_REQUEST',
        checked.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '),
        false,
        { issues: checked.issues, validIncludes: [...DELIVERED_INCLUDES].sort() }
      );
    const page = this.requirePage(sessionId, pageId);
    owner?.assertCurrent();
    this.coordinator.updateActivity(sessionId);

    // Capture schemas validate delivered modes and enrichments before any browser work.
    // Normalize the full element list; pagination and diffing are service concerns.
    // Optional readiness wait (SPA hydration): run the same wait machinery as
    // act BEFORE snapshotting, so a slow-mounting page does not observe
    // as empty. Omitting `wait` keeps the fast default path unchanged.
    if (request.wait !== undefined) {
      await this.waitFor(page.enginePage, request.wait);
      owner?.assertCurrent();
    }
    const observationRequest: ObservationRequest = {
      ...(checked.value.mode !== undefined ? { mode: checked.value.mode } : {}),
      ...(checked.value.include !== undefined ? { include: checked.value.include } : {}),
    };
    let raw: Awaited<ReturnType<EnginePage['observe']>>;
    try {
      raw = await page.enginePage.observe(observationRequest);
      owner?.assertCurrent();
    } catch (error) {
      owner?.assertCurrent();
      if (this.isCrash(error)) {
        const message = error instanceof Error ? error.message : String(error);
        const errorDetail = owner
          ? owner.publication.values(message)
          : this.secretManager.redact(message);
        await this.recoverFromCrash(sessionId, 'observe: engine crashed', errorDetail);
        throw new ServiceError(
          'ENGINE_CRASHED',
          'The browser engine crashed; the session has been terminated.',
          false,
          { sessionId, errorDetail }
        );
      }
      // Same mapping hop `act` gets via traced(): without it a driver-side
      // timeout (e.g. a stalled first metadata read on a mid-navigation page)
      // surfaces as HTTP 500 INTERNAL instead of the typed timeout code.
      throw owner
        ? this.publicationError(error, 'observe', owner.publication)
        : this.mapError(error, 'observe');
    }

    if (
      raw.revision !== undefined &&
      page.lastObservation?.engineRevision !== undefined &&
      raw.revision !== page.lastObservation.engineRevision &&
      page.revision === page.lastObservation.revision
    ) {
      page.revision += 1;
    }
    const observation = this.normalizer.normalize(raw, {
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      retainAllElements: true,
      revision: page.revision,
      sessionId,
      pageId,
    });

    // Bridge normalized refs back to engine refs so actions can resolve them.
    const refMap = new Map<string, string>();
    const byRef = new Map<string, PageElement>();
    const byEngineRef = new Map<string, PageElement>();
    for (const element of observation.elements) {
      byRef.set(element.ref, element);
      const ordinal = parseRef(element.ref)?.ordinal;
      const engineRef = ordinal !== undefined ? raw.elements[ordinal]?.ref : undefined;
      if (engineRef !== undefined) {
        refMap.set(element.ref, engineRef);
        byEngineRef.set(engineRef, element);
      }
    }
    page.lastObservation = {
      revision: page.revision,
      url: raw.url,
      ...(raw.revision !== undefined ? { engineRevision: raw.revision } : {}),
      refMap,
      byRef,
    };

    // Retain the snapshot for sinceRevision diffs (bounded history).
    page.history.set(page.revision, { byRef, byEngineRef });
    while (page.history.size > HISTORY_LIMIT) {
      const oldest = page.history.keys().next().value;
      if (oldest !== undefined) {
        page.history.delete(oldest);
      }
    }

    return observation;
  }

  /**
   * Diff the current observation against a retained revision. Elements are
   * matched by engine ref, which is stable across non-navigating mutations;
   * navigation therefore surfaces as wholesale remove+add.
   */
  private diffObservation(page: PageContext, current: PageState, sinceRevision: number): PageState {
    if (!Number.isInteger(sinceRevision) || sinceRevision < 1) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `Invalid sinceRevision ${sinceRevision}: expected a positive integer.`
      );
    }

    const previous = page.history.get(sinceRevision);
    if (!previous) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `Unknown sinceRevision ${sinceRevision}: no retained observation at that revision. Observe without sinceRevision to get the full page.`
      );
    }

    const snapshot = page.history.get(current.revision);
    if (snapshot === undefined) {
      throw new ServiceError(
        'INTERNAL',
        `Missing retained observation at revision ${current.revision}.`
      );
    }
    const changes: import('@agentbrowser/protocol').ElementChange[] = [];

    // Removed: in previous, not in current.
    for (const [engineRef, element] of previous.byEngineRef) {
      if (!snapshot.byEngineRef.has(engineRef)) {
        changes.push({
          ref: element.ref,
          change: 'removed',
          properties: { element: { old: element, new: null } },
        });
      }
    }

    // Added or modified: in current, keyed against previous.
    for (const [engineRef, element] of snapshot.byEngineRef) {
      const before = previous.byEngineRef.get(engineRef);
      if (before === undefined) {
        changes.push({
          ref: element.ref,
          change: 'added',
          properties: { element: { old: null, new: element } },
        });
        continue;
      }

      const properties: Record<string, { old: unknown; new: unknown }> = {};
      for (const field of [
        'role',
        'name',
        'value',
        'visible',
        'enabled',
        'checked',
        'expanded',
        'context',
      ] as const) {
        const old = before[field];
        const now = element[field];
        if (old !== now) {
          properties[field] = { old: old ?? null, new: now ?? null };
        }
      }
      if (Object.keys(properties).length > 0) {
        changes.push({ ref: element.ref, change: 'modified', properties });
      }
    }

    // Token-efficient: the diff carries only what changed.
    const changedRefs = new Set(changes.map((c) => c.ref));
    return {
      ...current,
      elements: current.elements.filter((el) => changedRefs.has(el.ref)),
      changes,
      truncated: false,
    };
  }

  /**
   * Apply element pagination in stable document order, with a continuation
   * cursor when elements remain. Compact projection (roles/name/scopeRef/
   * limit/includeFields) runs here — AFTER redaction, BEFORE budgeting — so
   * the byte/element budget measures the projected envelope and the name
   * predicate only ever sees redacted names.
   */
  private paginateObservation(
    observation: PageState,
    request: PartialObservation,
    publication: OwnerPublication,
    full?: PageState
  ): PageState {
    try {
      const redacted = publication.pageState(observation);
      const projection = {
        ...(request.roles !== undefined ? { roles: request.roles } : {}),
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.text !== undefined ? { text: request.text } : {}),
        ...(request.scopeRef !== undefined ? { scopeRef: request.scopeRef } : {}),
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.includeFields !== undefined ? { includeFields: request.includeFields } : {}),
      };
      const projected = projectionActive(projection)
        ? projectObservation(redacted, projection, {
            ...(full !== undefined ? { full: publication.pageState(full) } : {}),
            ...(request.continueFrom !== undefined ? { continueFrom: request.continueFrom } : {}),
          })
        : redacted;
      const ordinals =
        projected !== redacted
          ? projected.elements.map((element) => parseRef(element.ref)?.ordinal ?? 0)
          : undefined;
      // Projection echoes contain caller strings too. Reapply owner redaction
      // before counting output bytes, retaining refs and fixed DTO metadata.
      const safeProjected = projected === redacted ? redacted : publication.pageState(projected);
      const budgeted = budgetObservation(safeProjected, {
        maxBytes: request.maxBytes,
        maxElements: request.maxElements,
        // Under projection the continueFrom floor already applied to the
        // matches; re-applying it to the projected list would misread an
        // exhausted cursor (every match below the floor) as "continueFrom
        // exceeds the element count" — the resume the CLI itself prints.
        ...(projected === redacted ? { continueFrom: request.continueFrom } : {}),
        ...(ordinals !== undefined ? { ordinals } : {}),
      });
      // budgetObservation strips an incoming cursor and only re-emits its own
      // when its window cuts. When the budget covered everything the projected
      // list had, the projection's own limit cursor is the live one.
      // Round-11/F3: when the budget cut into a limit-windowed projection,
      // the budget cursor's remaining counts only the in-window remainder —
      // matches beyond the limit window are also unreturned. Recompute the
      // true unreturned-match count from the projection's own echo.
      if (
        projected.continuation !== undefined &&
        budgeted.continuation === undefined &&
        budgeted.elements.length === projected.elements.length
      ) {
        return { ...budgeted, truncated: true, continuation: projected.continuation };
      }
      if (
        projected.continuation !== undefined &&
        budgeted.continuation !== undefined &&
        projected.projection !== undefined
      ) {
        const unreturned = projected.projection.matched - budgeted.elements.length;
        if (unreturned > budgeted.continuation.remaining) {
          return {
            ...budgeted,
            continuation: { ...budgeted.continuation, remaining: unreturned },
          };
        }
      }
      return budgeted;
    } catch (error) {
      const detail = normalizeEngineError(error);
      throw new ServiceError(detail.code, detail.message, detail.retryable, detail.details);
    }
  }

  // ---- actions ------------------------------------------------------------

  async act(
    sessionId: string,
    pageId: string,
    request: ServiceActRequest
  ): Promise<ServiceActResult | ServiceBatchActResult> {
    return this.actWithDispatchObserver(sessionId, pageId, request);
  }

  /**
   * An answer is about the page that is open now. In sessions that ask, one action or
   * navigation at a time keeps it that way while the action runs.
   */
  private async inTurn<T>(sessionId: string, pageId: string, run: () => Promise<T>): Promise<T> {
    if (!this.answersPerSite(sessionId)) return run();
    while (this.pageTurns.has(pageId)) await this.pageTurns.get(pageId);
    const turn = run();
    const over = turn.then(
      () => {},
      () => {}
    );
    this.pageTurns.set(pageId, over);
    try {
      return await turn;
    } finally {
      this.pageTurns.delete(pageId);
    }
  }

  /** Internal single-action seam used by orchestration to observe real dispatch. */
  private async actWithDispatchObserver(
    sessionId: string,
    pageId: string,
    input: ServiceActRequest,
    onDispatch?: () => void
  ): Promise<ServiceActResult | ServiceBatchActResult> {
    const run = () => this.actNow(sessionId, pageId, input, onDispatch);
    const { type } = input as unknown as { type?: string };
    // Each step of a batch takes its own turn. A dialog holds up the action that opened it.
    return input.steps !== undefined || !takesTurn(input.action ?? type)
      ? run()
      : this.inTurn(sessionId, pageId, run);
  }

  private async actNow(
    sessionId: string,
    pageId: string,
    input: ServiceActRequest,
    onDispatch?: () => void
  ): Promise<ServiceActResult | ServiceBatchActResult> {
    // Reviewed consent and dispatch must share one detached request across all
    // awaits, including nested target/values/paths. Legacy input semantics stay intact.
    let request = input;
    const legacy = input as unknown as Record<string, unknown>;
    if (!('action' in legacy) && typeof legacy.type === 'string') {
      // The deprecated `type` alias, which batch steps may still use. Every rule and question
      // below reads `action`, so an alias must never get past this point.
      const { type, ...fields } = legacy;
      request = { ...fields, action: type } as unknown as ServiceActRequest;
    }
    const coordinate = request.action === 'clickAt' || request.action === 'uploadAt';
    const probe = request.action === 'fetch';
    if (coordinate || probe || this.usesOperatorReview(sessionId)) {
      try {
        request = JSON.parse(canonicalJson(request)) as ServiceActRequest;
      } catch {
        throw new ServiceError(
          'INVALID_REQUEST',
          probe
            ? 'Reviewed actions require bounded JSON data: a probe body near the 64 KiB schema bound overflows the reviewed-action JSON envelope — keep it under ~65,300 UTF-8 bytes'
            : 'Reviewed actions require bounded JSON data'
        );
      }
    }
    return this.traced('act', { sessionId, pageId, action: request.action }, async (span) => {
      this.assertInputAdmitted(sessionId);
      const page = this.requirePage(sessionId, pageId);
      this.coordinator.updateActivity(sessionId);

      // F3: the batch envelope dispatches before any single-action work -
      // a batch body has no `action`, and the single-action gates below
      // would misread it.
      if (request.steps !== undefined) {
        return await this.executeActBatch(sessionId, pageId, request);
      }

      if (request.paths !== undefined) {
        const admitted = await this.uploadGuard.admit(request.paths);
        if ('refusal' in admitted)
          throw new ServiceError('POLICY_DENIED', admitted.refusal.message, false, {
            rule: admitted.refusal.rule,
          });
        request = { ...request, paths: admitted.paths };
      }

      const ref = request.target?.ref;
      if (ref !== undefined) {
        if (!REF_PATTERN.test(ref)) {
          throw new ServiceError(
            'INVALID_REQUEST',
            `Invalid element reference '${ref}'. Expected e<revision>_<ordinal> (frame-qualified: f<frame>_e<revision>_<ordinal>), such as e1_0 or f2_e1_3.`,
            false,
            { ref }
          );
        }
        if (!page.lastObservation) {
          throw new ServiceError(
            'INVALID_REQUEST',
            'Observe the page before acting: element refs are minted by observation.',
            false
          );
        }
      }

      // The adapter projects the engine into service revision space: refs are
      // translated before they reach the engine, and action effects come back
      // stamped with the service's revision rather than the engine's counter.
      // A fill value may be a vault reference: resolve it here, at the last
      // moment, so only the engine ever sees the raw secret.
      const actRequest: ServiceActRequest = { ...request };
      if (
        actRequest.action === 'fill' &&
        actRequest.value !== undefined &&
        this.secretManager.isReference(actRequest.value)
      ) {
        try {
          actRequest.value = await this.secretManager.resolve(actRequest.value);
        } catch (error) {
          const secretError = error as { name?: string; code?: string; message?: string };
          throw this.redactedError(
            secretError?.name === 'SecretError' && secretError.code
              ? new ServiceError('INVALID_REQUEST', secretError.message ?? 'secret error', false, {
                  reason: secretError.code,
                })
              : new ServiceError('INTERNAL', String(error))
          );
        }
      }

      // Wait validation (spec 11.1): unknown conditions are rejected before
      // anything runs; every wait carries a deadline. F6/F7: the new
      // conditions are checked for their required field pairing too.
      const DELIVERED_WAITS = new Set<string>(DELIVERED_WAIT_TYPES);
      if (request.wait !== undefined) {
        this.validateWaitCondition(request.wait, DELIVERED_WAITS);
      }
      // The wait ACTION shares the delivered condition set (schema checks
      // the shape; this checks the semantics).
      if (request.condition !== undefined) {
        this.validateWaitCondition(request.condition, DELIVERED_WAITS);
      }

      // ADR-015 B4b: construct-then-validate. The wire body is flat, so
      // validation happens on the constructed protocol action - one gate
      // for REST /act, /plan (which loops through this method), and direct
      // service callers. Structural failures (missing target, bad param
      // shape) are schema-driven for every delivered action.
      const actionValidation = decodeWireAction(actRequest);
      if (!actionValidation.ok) {
        const details = actionValidation.issues
          .map((issue) => `${issue.path || '(root)'}: ${issue.message}`)
          .join('; ');
        throw new ServiceError('INVALID_REQUEST', `Invalid action: ${details}`, false, {
          issues: actionValidation.issues,
        });
      }

      let coordinateBinding: ConstructorParameters<typeof RefTranslatingPage>[2];
      let coordinateApproval:
        | Awaited<ReturnType<AgentBrowserService['prepareApproval']>>
        | undefined;
      if (coordinate) {
        const sessionOwner = this.requireSession(sessionId);
        const controlledOwner = this.controlledContexts.has(sessionOwner)
          ? this.capturePageOwnerInScope(sessionId, pageId)
          : undefined;
        const owner = {
          assertAuthority: () => {
            if (controlledOwner) controlledOwner.assertAuthority();
            else {
              this.assertAuthority(sessionId);
              if (
                this.requireSession(sessionId) !== sessionOwner ||
                this.pages.get(pageId) !== page ||
                page.sessionId !== sessionId
              )
                throw new ServiceError('CONTROL_REVOKED', 'Coordinate page owner changed');
            }
          },
        };
        const capabilities = await this.requireSession(sessionId).engine.capabilities();
        owner.assertAuthority();
        if (capabilities.coordinateInput !== true || !page.enginePage.prepareCoordinate)
          throw new ServiceError(
            'ENGINE_UNSUPPORTED',
            'Coordinate input requires a qualified engine'
          );
        const prepared = await page.enginePage.prepareCoordinate(
          { ...actionValidation.value },
          {
            signal: controlledOwner?.ownerSignal ?? sessionOwner.signal,
            assertCurrent: owner.assertAuthority,
          }
        );
        try {
          owner.assertAuthority();
        } catch (error) {
          prepared.dispose();
          throw error;
        }
        coordinateBinding = {
          prepared,
          assertCurrent: owner.assertAuthority,
          beforeDispatch: async () => {
            owner.assertAuthority();
            if (!coordinateApproval)
              throw new ServiceError('POLICY_DENIED', 'Coordinate approval was not prepared');
            await coordinateApproval.revalidate();
            owner.assertAuthority();
            await coordinateApproval.commit();
            owner.assertAuthority();
          },
        };
      }
      // ADR-030 P0-2: the fetch probe binding. Same shape as coordinate
      // consent: prepare pins the document, the approval commits exactly once
      // at the engine's dispatch boundary, and the scope preflight denies
      // before any browser work (the wire-level checks still apply — this is
      // a clean failure mode, never a bypass).
      let fetchBinding: ConstructorParameters<typeof RefTranslatingPage>[2];
      let fetchApproval: Awaited<ReturnType<AgentBrowserService['prepareApproval']>> | undefined;
      if (probe) {
        const sessionOwner = this.requireSession(sessionId);
        const controlledOwner = this.controlledContexts.has(sessionOwner)
          ? this.capturePageOwnerInScope(sessionId, pageId)
          : undefined;
        const owner = {
          assertAuthority: () => {
            if (controlledOwner) controlledOwner.assertAuthority();
            else {
              this.assertAuthority(sessionId);
              if (
                this.requireSession(sessionId) !== sessionOwner ||
                this.pages.get(pageId) !== page ||
                page.sessionId !== sessionId
              )
                throw new ServiceError('CONTROL_REVOKED', 'Probe page owner changed');
            }
          },
        };
        const capabilities = await this.requireSession(sessionId).engine.capabilities();
        owner.assertAuthority();
        if (capabilities.pageFetch !== true || !page.enginePage.prepareFetch)
          throw new ServiceError(
            'ENGINE_UNSUPPORTED',
            'Origin-context probes require a qualified engine and a scoped session'
          );
        const probeAction = actionValidation.value as import('@agentbrowser/protocol').FetchAction;
        // Semantic refusal before any scope work: an unparseable-but-schema-
        // valid URL must surface as a typed INVALID_REQUEST with its issue
        // list, not as a phantom scope denial from the preflight's own
        // `new URL` (review finding). The engine revalidates at prepare.
        {
          const semantics = parseFetchAction({ ...probeAction, type: 'fetch' });
          if (!semantics.ok)
            throw new ServiceError(
              'INVALID_REQUEST',
              `Invalid probe: ${semantics.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`
            );
        }
        const scope = this.sessionScopes.get(sessionId);
        if (scope !== undefined) {
          try {
            const scoped = scope as unknown as {
              preflightCheck?: (request: {
                hostname: string;
                url: string;
                method?: string;
                headers?: Record<string, string>;
              }) => Promise<void>;
            };
            const headers = Object.fromEntries(
              (probeAction.headers ?? []).map((header) => [header.name, header.value])
            );
            if (typeof scoped.preflightCheck === 'function') {
              await scoped.preflightCheck({
                hostname: new URL(probeAction.url).hostname,
                url: probeAction.url,
                method: probeAction.method,
                headers,
              });
            } else {
              await scope.checkRequest({
                hostname: new URL(probeAction.url).hostname,
                url: probeAction.url,
                method: probeAction.method,
                headers,
              });
            }
          } catch (error) {
            const scopeCode = (error as { details?: { scope?: unknown } }).details?.scope;
            const detail = this.secretManager.redact(
              error instanceof Error ? error.message : String(error)
            );
            this.traceScopeDenial(sessionId, {
              method: probeAction.method,
              url: probeAction.url,
              probe: true,
              ...(isScopeDenialCode(scopeCode) ? { scope: scopeCode } : {}),
              detail,
            });
            throw this.redactedError(
              new ServiceError(
                'POLICY_DENIED',
                `The engagement scope denied this probe: ${detail}`,
                false,
                isScopeDenialCode(scopeCode) ? { scope: scopeCode } : undefined
              )
            );
          }
        }
        const prepared = await page.enginePage.prepareFetch(
          { ...actionValidation.value },
          {
            signal: controlledOwner?.ownerSignal ?? sessionOwner.signal,
            assertCurrent: owner.assertAuthority,
          }
        );
        try {
          owner.assertAuthority();
        } catch (error) {
          prepared.dispose();
          throw error;
        }
        fetchBinding = {
          prepared,
          assertCurrent: owner.assertAuthority,
          beforeDispatch: async () => {
            owner.assertAuthority();
            if (!fetchApproval)
              throw new ServiceError('POLICY_DENIED', 'Probe approval was not prepared');
            await fetchApproval.revalidate();
            owner.assertAuthority();
            await fetchApproval.commit();
            owner.assertAuthority();
          },
        };
      }
      // What the answer to this action allows. Filled in when it is settled, just before dispatch.
      const limits: DispatchLimits = {};
      let identity: string | undefined;
      const adapter = new RefTranslatingPage(
        page.enginePage,
        page,
        coordinateBinding,
        fetchBinding,
        limits
      );
      const result = await this.executor
        .execute(
          {
            pageId,
            expectedRevision: actRequest.expectedRevision ?? page.revision,
            action: actionValidation.value,
          },
          {
            enginePage: adapter,
            observation: this.lastObservationOf(page),
            currentRevision: page.revision,
            beforeAction: async (resolved) => {
              identity = resolved?.fingerprint;
              // ADR-033 review F2: re-admit right before dispatch — the entry
              // check can be seconds stale by the time approvals settle.
              this.assertInputAdmitted(sessionId);
              if (fetchBinding) {
                fetchBinding.assertCurrent();
                fetchApproval = await this.prepareApproval(
                  sessionId,
                  pageId,
                  page,
                  request,
                  fetchBinding.prepared.identity,
                  span,
                  limits
                );
                fetchBinding.assertCurrent();
                if (this.authority.browserGuardPendingInScope(sessionId))
                  this.authority.captureBrowserDispatchInScope(sessionId, async () => {
                    fetchBinding?.assertCurrent();
                    await fetchApproval?.revalidate();
                    fetchBinding?.assertCurrent();
                  });
              } else if (coordinateBinding) {
                coordinateBinding.assertCurrent();
                coordinateApproval = await this.prepareApproval(
                  sessionId,
                  pageId,
                  page,
                  request,
                  coordinateBinding.prepared.identity,
                  span,
                  limits
                );
                coordinateBinding.assertCurrent();
                if (this.authority.browserGuardPendingInScope(sessionId))
                  this.authority.captureBrowserDispatchInScope(sessionId, async () => {
                    coordinateBinding?.assertCurrent();
                    await coordinateApproval?.revalidate();
                    coordinateBinding?.assertCurrent();
                  });
              } else if (this.authority.browserGuardPendingInScope(sessionId)) {
                // T5 B-dur (B6): the FIRST dispatch of a durable browser operation. Decide now (an
                // approval round trip still throws here, before any marker); re-validate the
                // target and the approval after the marker's storage wait; consume only then.
                const approval = await this.prepareApproval(
                  sessionId,
                  pageId,
                  page,
                  request,
                  resolved?.fingerprint,
                  span,
                  limits
                );
                const recheckRequest = {
                  pageId,
                  expectedRevision: actRequest.expectedRevision ?? page.revision,
                  action: actionValidation.value,
                };
                this.authority.captureBrowserDispatchInScope(sessionId, async () => {
                  const failure = await this.executor.revalidateTarget(recheckRequest, {
                    enginePage: adapter,
                    observation: this.lastObservationOf(page),
                    currentRevision: page.revision,
                    ...(page.lastObservation !== undefined
                      ? { elementIndex: page.lastObservation.byRef }
                      : {}),
                  });
                  if (failure)
                    throw new ServiceError(
                      failure.code,
                      failure.message,
                      failure.retryable ?? false,
                      failure.details
                    );
                  await approval.revalidate();
                  await approval.commit();
                });
              } else {
                await this.checkApproval(
                  sessionId,
                  pageId,
                  page,
                  request,
                  resolved?.fingerprint,
                  span,
                  limits
                );
              }
              // T5 B-dur: in a durable operation the effect starts only after the recheck, so an
              // owner (autofill) must not record a refused dispatch as possibly written.
              if (onDispatch) this.authority.onBrowserEffectInScope(sessionId, onDispatch);
            },
            // TD-BROWSER-9, A7: reuse the map already built in observe() rather
            // than let the executor re-scan observation.elements per action.
            ...(page.lastObservation !== undefined
              ? { elementIndex: page.lastObservation.byRef }
              : {}),
          }
        )
        .finally(() => {
          coordinateBinding?.prepared.dispose();
          fetchBinding?.prepared.dispose();
        });

      if (result.error?.details?.reason === 'exact_target' && !result.error.details.started) {
        // The page has received nothing. One answer for the site does not fit this control, so ask
        // for this action alone.
        await this.prepareApproval(sessionId, pageId, page, request, identity, span, {
          askAlone: true,
          refusal: result.error.message,
        });
      }
      if (result.error) {
        // A crash inside the executor surfaces as an INTERNAL whose message
        // names the crash; recover before rethrowing the typed error.
        if (result.error.code === 'ENGINE_CRASHED') {
          const errorDetail = this.secretManager.redact(result.error.message);
          await this.recoverFromCrash(sessionId, 'act: engine crashed', errorDetail);
          throw this.redactedError(
            new ServiceError(
              'ENGINE_CRASHED',
              'The browser engine crashed; the session has been terminated.',
              false,
              { sessionId, errorDetail }
            )
          );
        }
        if (result.error.code === 'ACTION_TIMEOUT') {
          // One-round-trip diagnostics (F4): the page state at timeout is
          // evidence the client cannot recover later. Capture is best-effort
          // and must never mask or replace the underlying failure.
          const screenshotArtifactId = await this.diagnosticScreenshot(sessionId, pageId);
          if (screenshotArtifactId !== undefined) {
            result.error = {
              ...result.error,
              details: { ...result.error.details, screenshotArtifactId },
            };
          }
        }
        // F2: opt-in heal (raw-act parity with executePlan's self-heal). The
        // executor refuses a stale target BEFORE the engine acts, so the
        // engine-level remap inside act() is unreachable here - the heal has
        // to live at this layer, where the refusal is already a result.
        if (
          actRequest.remap === true &&
          ref !== undefined &&
          // T5 B-dur: a refused durable operation never self-heals; the refusal is the answer.
          !this.authority.browserOperationRefusedInScope(sessionId) &&
          (result.error.code === 'STALE_TARGET' || result.error.code === 'TARGET_NOT_FOUND') &&
          // Only binding staleness may be healed. A refusal without the
          // flag carries live contradicting evidence (fingerprint mismatch,
          // the caller's own expectedRevision assertion) - remapping it
          // would overwrite semantics the executor deliberately refused on.
          result.error.details?.remapEligible === true
        ) {
          return await this.remapAct(sessionId, pageId, actRequest, ref, result.error);
        }
        throw this.redactedError(
          new ServiceError(
            result.error.code,
            result.error.message,
            result.error.retryable,
            result.error.details
          )
        );
      }

      page.revision = result.newRevision;
      // T5 B-dur (B2): the effect is done; anything that fails from here on followed it.
      try {
        const navigationObservation = parseActionNavigationObservation(
          result.navigationObservation
        );
        // Navigation evidence does not satisfy a requested value verification.
        // Keep the existing post-effect failure and durable unknown classification.
        if (
          request.action === 'fill' &&
          request.expectValue !== undefined &&
          (result.result as { verified?: unknown } | undefined)?.verified !== true
        )
          throw new ServiceError(
            'ENGINE_UNSUPPORTED',
            'The adapter returned no fill verification evidence. The fill may have completed; inspect current state before another write.',
            false,
            navigationObservation !== undefined
              ? { navigationObservation, actionId: result.actionId }
              : undefined
          );
        const receipt: ServiceActResult = {
          status: 'success',
          actionId: result.actionId,
          newRevision: result.newRevision,
          ...(result.remap !== undefined ? { remap: result.remap } : {}),
          ...(navigationObservation !== undefined ? { navigationObservation } : {}),
          // Only publish the comparison boolean, never a field value.
          ...(request.action === 'fill' &&
          request.expectValue !== undefined &&
          (result.result as { verified?: unknown } | undefined)?.verified === true
            ? { result: { verified: true } }
            : {}),
          ...((request.action === 'upload' || coordinate) && result.result != null
            ? { result: result.result }
            : {}),
          ...(probe && result.result != null
            ? {
                // ADR-030: the probe response is untrusted page-adjacent
                // content; redact body and header values with the owning
                // session's secret registry (seeded-cookie secrets included —
                // global-only redaction is insufficient) before publication.
                result: this.redactFetchResult(result.result, sessionId),
              }
            : {}),
        };
        // Follow-up waits or reads could mask the completed action and its observed
        // refusal. Return that evidence first so the caller can inspect current state.
        if (navigationObservation !== undefined) return receipt;

        // Post-action wait (spec 11.1): an explicit wait runs to its deadline
        // (returns WHY it completed; a missed deadline is ACTION_TIMEOUT,
        // never a hang). Without one, a zero-cost settle yield keeps latency
        // off the deterministic path - engines that need real settling take
        // an explicit wait.
        const waitReason =
          request.wait !== undefined
            ? await this.waitFor(page.enginePage, request.wait)
            : request.action === 'wait' && request.condition !== undefined
              ? await this.waitFor(page.enginePage, request.condition)
              : 'settled';

        // A requested post-action observation goes through the service's own
        // observe(), so its refs are minted, mapped and immediately actionable.
        let observation: PageState | undefined;
        if (request.observe === 'after') {
          observation = await this.observe(sessionId, pageId, { mode: 'interactive' });
        }

        return {
          ...receipt,
          observation,
          waitReason,
        };
      } catch (error) {
        throw afterEffect(error);
      }
    });
  }

  /**
   * F3: the `steps` batch path. Deliberately a thin adapter over
   * executePlan - one implementation of sequencing, stop-on-first-error,
   * churn gating and the bounded self-heal - with the batch envelope's
   * own concerns (size limit, end-of-batch wait and observe) layered on
   * top. A failed step never throws: it is reported in-band.
   */
  private async executeActBatch(
    sessionId: string,
    pageId: string,
    request: ServiceActRequest
  ): Promise<ServiceBatchActResult> {
    const page = this.requirePage(sessionId, pageId);
    const steps = request.steps;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > 20) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `'steps' must be an array of 1..20 actions; got ${steps?.length ?? 'non-array'}.`,
        false,
        { count: Array.isArray(steps) ? steps.length : undefined }
      );
    }
    if (request.wait !== undefined) {
      this.validateWaitCondition(request.wait, new Set<string>(DELIVERED_WAIT_TYPES));
    }

    const oldRevision = page.revision;
    const plan = await this.executePlan(sessionId, pageId, steps);

    // The top-level wait and observe belong to the batch, not to any step:
    // they run only when every step applied, so a failed batch reports its
    // failure without post-action noise masking it.
    let waitReason: string | undefined;
    let observation: PageState | undefined;
    // T5 B-dur (B2): every step's effect is done; a failure here followed them.
    try {
      if (plan.ok && request.wait !== undefined) {
        waitReason = await this.waitFor(page.enginePage, request.wait);
      }
      if (plan.ok && request.observe === 'after') {
        observation = await this.observe(sessionId, pageId, { mode: 'interactive' });
      }
    } catch (error) {
      throw afterEffect(error);
    }

    return markOutcomeUnknown(
      {
        status: plan.ok ? 'success' : 'failed',
        completed: plan.completed,
        results: plan.results,
        oldRevision,
        newRevision: observation?.revision ?? plan.newRevision,
        mode: plan.mode,
        ...(waitReason !== undefined ? { waitReason } : {}),
        ...(observation !== undefined ? { observation } : {}),
        ...(plan.error !== undefined ? { error: plan.error } : {}),
      },
      browserReportOutcomeUnknown(plan)
    );
  }

  /**
   * F2: the opt-in heal behind `remap: true`. Re-observes, matches the
   * mint-time element by role + name (candidates arrive redacted from
   * observe(), the history baseline does not - compare on the redacted
   * form, or a label embedding a secret could never match itself), and
   * retries once when exactly one candidate survives. Zero or several
   * candidates refuse to guess with the candidate count in details; a
   * retry that itself fails propagates that failure honestly.
   */
  private async remapAct(
    sessionId: string,
    pageId: string,
    request: ServiceActRequest,
    staleRef: string,
    refusal: { code: ProtocolErrorCode; message: string }
  ): Promise<ServiceActResult> {
    const page = this.pages.get(pageId);
    if (page === undefined) {
      throw this.redactedError(new ServiceError(refusal.code, refusal.message));
    }
    // The observation the stale ref was minted from, via the ref's own
    // revision prefix - lastObservation may have been replaced by a heal or
    // observe-after since (same lookup executePlan's self-heal uses).
    const refRevision = /(?:^|e)(\d+)_/.exec(staleRef)?.[1];
    const baseline =
      (refRevision !== undefined
        ? page.history.get(Number.parseInt(refRevision, 10))?.byRef.get(staleRef)
        : undefined) ?? page.lastObservation?.byRef.get(staleRef);
    if (baseline === undefined) {
      throw this.redactedError(new ServiceError(refusal.code, refusal.message));
    }

    const observed = await this.observe(sessionId, pageId, { mode: 'interactive' });
    // An unnamed baseline must match unnamed candidates (undefined ===
    // undefined), not the redacted empty string - redact('') would compare
    // '' against every candidate's undefined name and never match.
    const baselineName =
      baseline.name === undefined ? undefined : this.secretManager.redact(baseline.name);
    const nameForMessages = baselineName ?? '<unnamed>';
    const matches = observed.elements.filter(
      (e) => e.role === baseline.role && e.name === baselineName
    );
    if (matches.length !== 1) {
      throw this.redactedError(
        new ServiceError(
          'STALE_TARGET',
          matches.length === 0
            ? `Remap found no element matching role '${baseline.role}' and name '${nameForMessages}'; the control is gone.`
            : `Remap found ${matches.length} candidates matching role '${baseline.role}' and name '${nameForMessages}'; refusing to guess.`,
          true,
          {
            ref: staleRef,
            revision: page.revision,
            role: baseline.role,
            ...(baselineName !== undefined ? { name: baselineName } : {}),
            candidates: matches.length,
          }
        )
      );
    }
    const fresh = matches[0];
    if (fresh === undefined) {
      throw this.redactedError(new ServiceError(refusal.code, refusal.message));
    }
    // remap is stripped from the retry: one heal per action, and a retry
    // failure surfaces instead of recursing. The retry is always the
    // single-action variant - remapAct is unreachable from the batch path.
    // It belongs to the turn that this action already has.
    const retry = (await this.actNow(sessionId, pageId, {
      ...request,
      target: { ref: fresh.ref },
      remap: undefined,
    })) as ServiceActResult;
    return { ...retry, remap: { from: staleRef, to: fresh.ref } };
  }

  /**
   * Shape-and-pairing check for a delivered wait condition. The wire schema
   * constrains field types; this catches semantic misses that the schema
   * cannot express (minElements without count, urlPattern without a
   * pattern) BEFORE any step runs - a mid-plan failure here would leave a
   * half-applied batch behind.
   */
  private validateWaitCondition(wait: ServiceWaitCondition, delivered: Set<string>): void {
    if (!delivered.has(wait.until)) {
      throw new ServiceError(
        'INVALID_REQUEST',
        `Unknown wait condition '${wait.until}'. Supported: ${[...delivered].join(', ')}.`
      );
    }
    if (wait.until === 'urlPattern' && typeof wait.pattern !== 'string') {
      throw new ServiceError('INVALID_REQUEST', "Wait 'urlPattern' requires a string 'pattern'.");
    }
    if (wait.until === 'urlPattern' && typeof wait.pattern === 'string') {
      // Pre-flight the pattern (size cap + compile) so a bad regex fails as
      // INVALID_REQUEST before any step runs instead of mid-wait.
      if (wait.pattern.length > 512) {
        throw new ServiceError(
          'INVALID_REQUEST',
          "Wait 'urlPattern' pattern exceeds the 512-character limit."
        );
      }
      this.compileUrlPattern(wait.pattern);
    }
    if (wait.until === 'selectorVisible' && typeof wait.selector !== 'string') {
      throw new ServiceError(
        'INVALID_REQUEST',
        "Wait 'selectorVisible' requires a string 'selector'."
      );
    }
    if (
      wait.until === 'minElements' &&
      (typeof wait.count !== 'number' || !Number.isInteger(wait.count) || wait.count < 1)
    ) {
      throw new ServiceError(
        'INVALID_REQUEST',
        "Wait 'minElements' requires an integer 'count' >= 1."
      );
    }
  }

  /**
   * Glob (`*` = within one path segment, `**` = anything) or `/regex/` —
   * delegated to the product's one shared compiler (scope-rotation) so the
   * wait and rotation spellings cannot drift apart.
   */
  private compileUrlPattern(pattern: string): RegExp {
    try {
      return compileSharedUrlPattern(pattern);
    } catch {
      // Caller-supplied regex bodies can be syntactically invalid; that is
      // a bad request, not a mid-wait engine failure.
      throw new ServiceError('INVALID_REQUEST', `Wait 'urlPattern' regex is invalid: ${pattern}`);
    }
  }

  /** Poll helper shared by the deadline-bounded F6/F7 conditions. */
  private async pollInterval(ms = 150): Promise<void> {
    await new Promise((wake) => setTimeout(wake, ms));
  }

  /**
   * Run one wait condition to its deadline (spec 11.1). Returns why it
   * completed. `settled` means a short quiet window on an engine that
   * supports load-state events; engines without the support settle
   * immediately (an explicit, bounded best-effort - recorded in the
   * reason, never a silent hang).
   */
  private async waitFor(enginePage: EnginePage, wait: ServiceWaitCondition): Promise<string> {
    const checked = validateDeliveredWaitCondition(wait);
    if (!checked.ok)
      throw new ServiceError(
        'INVALID_REQUEST',
        checked.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')
      );
    // A wire-supplied 0 would disable the underlying engine timeouts
    // (Playwright treats explicit 0 as "wait forever"); every condition is
    // deadline-bounded, so clamp to a positive floor.
    const deadlineMs = Math.max(1, wait.timeoutMs ?? 5000);

    if (wait.until === 'settled') {
      // Quiet-window approximation: wait for the network to go idle via
      // load state where supported, bounded by the deadline.
      const anyPage = enginePage as unknown as {
        waitForLoadState?: (state: string, options: { timeout?: number }) => Promise<void>;
      };
      if (typeof anyPage.waitForLoadState === 'function') {
        try {
          await anyPage.waitForLoadState('networkidle', { timeout: deadlineMs });
        } catch {
          // Deadline hit on a busy page: the action still succeeded; the
          // wait reports settled-at-deadline rather than failing the act.
        }
      }
      return 'settled';
    }

    if (
      wait.until === 'load' ||
      wait.until === 'domcontentloaded' ||
      wait.until === 'networkidle'
    ) {
      const anyPage = enginePage as unknown as {
        waitForLoadState?: (state: string, options: { timeout?: number }) => Promise<void>;
      };
      if (typeof anyPage.waitForLoadState === 'function') {
        try {
          await anyPage.waitForLoadState(wait.until, { timeout: deadlineMs });
        } catch {
          throw new ServiceError(
            'ACTION_TIMEOUT',
            `Wait '${wait.until}' did not complete within ${deadlineMs}ms.`,
            true,
            { until: wait.until, timeoutMs: deadlineMs }
          );
        }
      }
      return wait.until;
    }

    if (wait.until === 'urlPattern') {
      const regex = this.compileUrlPattern(wait.pattern ?? '');
      const start = Date.now();
      let url = '';
      while (true) {
        url = (await enginePage.getUrl?.()) ?? '';
        if (regex.test(url)) {
          return 'urlPattern';
        }
        if (Date.now() - start >= deadlineMs) {
          throw new ServiceError(
            'ACTION_TIMEOUT',
            `Wait 'urlPattern' did not match within ${deadlineMs}ms.`,
            true,
            { until: 'urlPattern', timeoutMs: deadlineMs, url }
          );
        }
        await this.pollInterval();
      }
    }

    if (wait.until === 'selectorVisible') {
      const selector = wait.selector ?? '';
      const anyPage = enginePage as unknown as {
        waitForSelector?: (selector: string, options: { timeoutMs?: number }) => Promise<void>;
      };
      if (typeof anyPage.waitForSelector !== 'function') {
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The active engine does not support selector waits.'
        );
      }
      try {
        await anyPage.waitForSelector(selector, { timeoutMs: deadlineMs });
        return 'selectorVisible';
      } catch {
        throw new ServiceError(
          'ACTION_TIMEOUT',
          `Wait 'selectorVisible' did not complete within ${deadlineMs}ms.`,
          true,
          { until: 'selectorVisible', timeoutMs: deadlineMs, selector }
        );
      }
    }

    if (wait.until === 'minElements') {
      const required = wait.count ?? 1;
      const start = Date.now();
      let observed = 0;
      while (true) {
        try {
          const raw = await enginePage.observe({ mode: 'interactive' });
          observed = raw.elements.length;
        } catch {
          observed = 0;
        }
        if (observed >= required) {
          return 'minElements';
        }
        if (Date.now() - start >= deadlineMs) {
          throw new ServiceError(
            'ACTION_TIMEOUT',
            `Wait 'minElements' did not reach ${required} elements within ${deadlineMs}ms.`,
            true,
            { until: 'minElements', timeoutMs: deadlineMs, count: required, observed }
          );
        }
        await this.pollInterval();
      }
    }

    // Unknown conditions are validated before execution; unreachable.
    return 'unknown';
  }

  // ---- pdf ----------------------------------------------------------------

  /**
   * Capture a PDF artifact. Like screenshots, PDFs are evidence: the bytes
   * land in the artifact store scoped to the session.
   */
  async pdf(sessionId: string, pageId: string, request: PdfRequest): Promise<ArtifactMetadata> {
    return this.traced('pdf', { sessionId, pageId }, async () => {
      const page = this.requirePage(sessionId, pageId);
      this.coordinator.updateActivity(sessionId);

      if (page.enginePage.pdf === undefined) {
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'The active engine does not support PDF capture.'
        );
      }

      let captured: Awaited<ReturnType<NonNullable<EnginePage['pdf']>>>;
      try {
        captured = await page.enginePage.pdf(request);
      } catch (error) {
        if (this.isCrash(error)) {
          const errorDetail = this.secretManager.redact(
            error instanceof Error ? error.message : String(error)
          );
          await this.recoverFromCrash(sessionId, 'pdf: engine crashed', errorDetail);
          throw new ServiceError(
            'ENGINE_CRASHED',
            'The browser engine crashed; the session has been terminated.',
            false,
            { sessionId, errorDetail }
          );
        }
        throw error;
      }

      // Boundary check (not redundant with the CapturedArtifact type): that
      // type is compile-time only, and BrowserEngine is a plugged-in
      // interface a non-TypeScript engine could implement without it.
      // Fail with a diagnosable error naming the contract violation instead
      // of an opaque Buffer.from(undefined, ...) TypeError.
      if (typeof captured.bytesBase64 !== 'string') {
        throw new ServiceError(
          'INTERNAL',
          'The active engine returned a PDF capture with no bytesBase64 payload (BrowserEngine contract violation).',
          false,
          { sessionId }
        );
      }
      const bytes = Buffer.from(captured.bytesBase64, 'base64');
      const metadata = this.putArtifact(
        sessionId,
        'pdf',
        'application/pdf',
        new Uint8Array(bytes),
        {
          sessionId,
        }
      );
      const inline = this.inlineFor(captured.bytesBase64, bytes.byteLength);
      return { ...metadata, ...(inline !== undefined ? { inline } : {}) };
    });
  }

  // ---- downloads ----------------------------------------------------------

  /**
   * Download a payload as a stored artifact. Downloads are denied unless the
   * session was created with allowDownloads, and every target passes the
   * network egress policy like navigation does.
   */
  async download(
    sessionId: string,
    pageId: string,
    request: { url: string; filename?: string; saveTo?: string }
  ): Promise<DownloadReceipt> {
    return this.traced('download.fetch', { sessionId, pageId }, async () => {
      this.requirePage(sessionId, pageId);
      this.coordinator.updateActivity(sessionId);

      const policy = this.sessionDownloadPolicy.get(sessionId);
      if (!policy?.allowDownloads) {
        throw new ServiceError(
          'DOWNLOAD_BLOCKED',
          'Downloads are disabled for this session. Create the session with allowDownloads to enable them.',
          false
        );
      }

      await this.admitSaving(request.saveTo);
      const owner = this.requireSession(sessionId);
      const transport = this.downloads.get(sessionId);
      if (!transport)
        throw new ServiceError('SESSION_NOT_FOUND', 'Session download owner is unavailable');
      const questions = this.downloadQuestions(sessionId);
      if (URL.canParse(request.url)) questions?.download(request.url);
      let question: unknown;
      const onRedirect = (url: string) => {
        try {
          questions?.download(url);
        } catch (error) {
          question = error;
          throw error;
        }
      };
      const extraMs = extraTimeFor(policy.maxDownloadBytes, request.saveTo);
      const timing = { extraMs, large: allowsLarge(policy.maxDownloadBytes) };
      return this.withInspection(sessionId, timing, async (slot) => {
        const {
          content,
          contentType: declared,
          url: source = request.url,
        } = await transport
          .download(request.url, {
            maxBytes: policy.maxDownloadBytes,
            timeoutMs: 30_000 + extraMs,
            onRedirect,
          })
          // The transport reports only that it failed.
          .catch(async (error) => {
            if (question === undefined) await this.askForAddress(sessionId, request.url);
            throw question ?? error;
          });
        try {
          owner.signal.throwIfAborted();
          this.requirePage(sessionId, pageId);
          if (content.size > policy.maxDownloadBytes) {
            throw new ServiceError(
              'DOWNLOAD_BLOCKED',
              `Payload is ${content.size} bytes; this session allows at most ${policy.maxDownloadBytes} bytes.`,
              false,
              { sizeBytes: content.size, maxDownloadBytes: policy.maxDownloadBytes }
            );
          }
          this.admitSize(content.size, request.saveTo);
          const assertAllowed = () => void this.requirePage(sessionId, pageId);
          const name = request.filename ?? nameInUrl(request.url);
          const alsoNamed = [nameInUrl(request.url), nameInUrl(source)];
          const examined = await examine(content);
          const type = fileTypeOf({ examined, filename: name, alsoNamed, declared });
          const scan = await this.inspectDownload(sessionId, slot, {
            content,
            sha256: examined.sha256,
            contentType: type.contentType,
            sourceOrigin: new URL(request.url).origin,
            ...(request.filename !== undefined ? { filename: request.filename } : {}),
          });
          this.requirePage(sessionId, pageId);
          if (type.program) questions?.program(examined, name);
          return await this.keepDownload(
            sessionId,
            { content, type, scan, filename: request.filename, saveAs: name, assertAllowed },
            request.saveTo
          );
        } finally {
          await content.dispose().catch(() => {});
        }
      });
    });
  }

  /**
   * Collect a page-initiated download (spec 10) that the engine
   * intercepted. The bytes land in the artifact store like any capture;
   * the egress choke point already vetted the request that fetched them.
   */
  async collectDownload(
    sessionId: string,
    pageId: string,
    filename: string,
    options: { saveTo?: string } = {}
  ): Promise<DownloadReceipt> {
    return this.traced('download.collect', { sessionId, pageId, filename }, async () => {
      this.refuseExportIfMarked(sessionId);
      const page = this.requirePage(sessionId, pageId);
      this.coordinator.updateActivity(sessionId);

      const policy = this.sessionDownloadPolicy.get(sessionId);
      if (!policy?.allowDownloads)
        throw new ServiceError('DOWNLOAD_BLOCKED', 'Downloads are disabled for this session');
      await this.admitSaving(options.saveTo);
      const questions = this.downloadQuestions(sessionId);
      const { engineSession } = this.requireSession(sessionId);
      const pageUrl = questions ? await currentUrlOf(page) : '';
      const timing = {
        extraMs: extraTimeFor(policy.maxDownloadBytes, options.saveTo),
        large: allowsLarge(policy.maxDownloadBytes),
      };
      // Reserved before the file is taken, because taking it consumes it.
      return this.withInspection(sessionId, timing, async (slot) => {
        const found = engineSession.findDownload?.(page.enginePage.id, filename);
        const source = found?.source;
        // An engine that cannot say where a file came from leaves only the page that is open.
        if (found || !engineSession.findDownload) questions?.download(source ?? pageUrl);
        this.admitSize(found?.size ?? 0, options.saveTo);
        const captured = await engineSession.takeDownload?.(
          page.enginePage.id,
          found?.downloadId ?? filename
        );

        if (captured === undefined) {
          throw new ServiceError(
            'NOT_FOUND',
            `No captured download '${filename}' on this page. Downloads appear as download.finished events; collect after the event fires.`
          );
        }
        const { content } = captured;
        try {
          if (content.size > policy.maxDownloadBytes)
            throw new ServiceError(
              'DOWNLOAD_BLOCKED',
              'Captured download exceeds the session byte limit'
            );
          this.admitSize(content.size, options.saveTo);
          // A cookie handoff or a close can land while the scanner works, or the disk.
          const assertAllowed = () => {
            this.refuseExportIfMarked(sessionId);
            this.requirePage(sessionId, pageId);
          };
          const capturedFilename = captured.filename ?? filename;
          const alsoNamed = source ? [nameInUrl(source)] : [];
          const examined = await examine(content);
          const type = fileTypeOf({ examined, filename: capturedFilename, alsoNamed });
          const scan = await this.inspectDownload(sessionId, slot, {
            content,
            sha256: examined.sha256,
            contentType: type.contentType,
            filename: capturedFilename,
          });
          assertAllowed();
          if (type.program) questions?.program(examined, capturedFilename);
          return await this.keepDownload(
            sessionId,
            {
              content,
              type,
              scan,
              filename: capturedFilename,
              saveAs: capturedFilename,
              assertAllowed,
            },
            options.saveTo
          );
        } finally {
          await content.dispose().catch(() => {});
        }
      });
    });
  }

  /** A file that is too large for an artifact needs a folder to go to. */
  private admitSize(size: number, directory: string | undefined): void {
    if (directory !== undefined || size <= this.artifacts.maxPayloadBytes) return;
    const rule = 'download.needs-folder';
    throw new ServiceError('DOWNLOAD_BLOCKED', DOWNLOAD_REFUSALS[rule], false, {
      rule,
      sizeBytes: size,
    });
  }

  private downloadLimitFor({ maxDownloadBytes }: ServiceSessionRequest): number {
    const { usual, most } = this.downloadLimits;
    return Math.min(maxDownloadBytes ?? usual, most);
  }

  /** Before anything is fetched or consumed. */
  private async admitSaving(directory: string | undefined): Promise<void> {
    if (directory === undefined || (await this.downloadFolder.admit(directory)) !== undefined)
      return;
    const rule = 'operator.download-roots';
    throw new ServiceError('POLICY_DENIED', DOWNLOAD_REFUSALS[rule], false, { rule });
  }

  /** Keeps a cleared file as an artifact, in the folder it should go to, or both. */
  private async keepDownload(
    sessionId: string,
    file: KeptFile,
    directory: string | undefined
  ): Promise<DownloadReceipt> {
    if (file.content.size > this.artifacts.maxPayloadBytes) {
      if (directory === undefined) throw new Error('admitSize was not asked');
      const saved = await this.downloadFolder
        .save(directory, file.saveAs, file.content, file.assertAllowed)
        .catch((error) => {
          if (error instanceof ServiceError) throw error;
          throw new ServiceError(
            'INTERNAL',
            'The file could not be saved to the folder and was too large to keep. Download it again.'
          );
        });
      try {
        const stored = this.storeDownload(sessionId, file, new Uint8Array(), file.content.size);
        return withSavedFile(stored, saved);
      } catch (error) {
        // The caller will not hear of it.
        await rm(saved.path, { force: true });
        throw error;
      }
    }
    const stored = this.storeDownload(sessionId, file, await bytesOf(file.content));
    if (directory === undefined) return stored;
    try {
      return withSavedFile(
        stored,
        await this.downloadFolder.save(directory, file.saveAs, file.content, file.assertAllowed)
      );
    } catch {
      // The artifact exists by now and may not be collectable again.
      return withWarning(
        stored,
        'The file was not saved to the folder. It is stored as this artifact.'
      );
    }
  }

  private storeDownload(
    sessionId: string,
    { type: { contentType, warnings }, filename, scan }: KeptFile,
    bytes: Uint8Array,
    savedBytes?: number
  ): ArtifactMetadata {
    try {
      return this.putArtifact(sessionId, 'download', contentType, bytes, {
        ...(filename !== undefined ? { filename } : {}),
        sessionId,
        scan,
        ...(savedBytes !== undefined ? { savedBytes } : {}),
        ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new ServiceError(
        code === 'ARTIFACT_TOO_LARGE' ? 'DOWNLOAD_BLOCKED' : 'INTERNAL',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  private async withInspection<Result>(
    sessionId: string,
    timing: { readonly extraMs: number; readonly large: boolean },
    work: (slot: InspectionSlot) => Promise<Result>
  ): Promise<Result> {
    const { tenantId } = this.requireSession(sessionId).metadata;
    const reserved = await this.downloadInspection.reserve({ sessionId, tenantId }, work, timing);
    if (reserved !== undefined) return reserved.result;
    const rule = 'download.scanner-busy';
    throw new ServiceError('QUOTA_EXCEEDED', DOWNLOAD_REFUSALS[rule], true, { rule });
  }

  /** Nothing may reference downloaded bytes until the operator's inspectors clear them. */
  private async inspectDownload(
    sessionId: string,
    slot: InspectionSlot,
    file: Omit<DownloadSubject, 'sessionId' | 'tenantId'>
  ): Promise<DownloadScan> {
    const owner = this.requireSession(sessionId);
    const { tenantId } = owner.metadata;
    const outcome = await this.downloadInspection.inspect(
      { ...file, sessionId, ...(tenantId !== undefined ? { tenantId } : {}) },
      owner.signal,
      slot
    );
    if ('scan' in outcome) return outcome.scan;
    const { refusal } = outcome;
    // Not retryable as is: the refused file is gone and must be downloaded again.
    throw new ServiceError('DOWNLOAD_BLOCKED', DOWNLOAD_REFUSALS[refusal.rule], false, {
      ...refusal,
    });
  }

  /** Retrieve a stored artifact, scoped to its session. */
  getArtifact(
    sessionId: string,
    artifactId: string,
    tenantId?: string
  ): { metadata: ArtifactMetadata; bytes: Uint8Array } | undefined {
    const entry = this.artifacts.get(artifactId);
    if (!entry || entry.metadata.sessionId !== sessionId) {
      return undefined;
    }
    if (entry.metadata.controlEpoch !== undefined) {
      this.requireSession(sessionId);
      this.assertAuthority(sessionId);
      if (
        this.authority.isAgent() &&
        entry.metadata.controlEpoch !== this.authority.currentEpoch(sessionId)
      )
        throw new ServiceError('FORBIDDEN', 'Artifact belongs to another control generation');
    }
    if (tenantId !== undefined && entry.metadata.tenantId !== tenantId) {
      throw new ServiceError('FORBIDDEN', 'Artifact belongs to another tenant.');
    }
    return entry;
  }

  /** A download needs its scan result: the types leave no way to store one without it. */
  private putArtifact<Type extends ArtifactMetadata['type']>(
    sessionId: string,
    type: Type,
    contentType: string,
    bytes: Uint8Array,
    ...[labels]: Type extends 'download'
      ? [labels: ArtifactLabels & { scan: DownloadScan }]
      : [labels?: ArtifactLabels]
  ): ArtifactMetadata {
    this.assertAuthority(sessionId);
    const controlEpoch = this.authority.currentEpoch(sessionId);
    const owner = this.requireSession(sessionId).metadata.tenantId;
    return this.artifacts.put(type, contentType, bytes, {
      ...labels,
      ...(controlEpoch !== undefined ? { controlEpoch } : {}),
      sessionId,
      ...(owner !== undefined ? { tenantId: owner } : {}),
    });
  }

  /**
   * Best-effort evidence capture for ACTION_TIMEOUT diagnostics (F4): a
   * screenshot artifact of the page as the action deadline hit. Every
   * failure path returns undefined so the underlying timeout is reported
   * untouched.
   */
  private async diagnosticScreenshot(
    sessionId: string,
    pageId: string
  ): Promise<string | undefined> {
    try {
      const page = this.requirePage(sessionId, pageId);
      // Diagnostics must never extend the failure they describe: bound the
      // capture the same way the engine bounds its blocker probe.
      const captured = await Promise.race([
        page.enginePage.screenshot({ format: 'png' }),
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 2_000);
          timer.unref();
        }),
      ]);
      if (captured === undefined || typeof captured.bytesBase64 !== 'string') {
        return undefined;
      }
      const metadata = this.putArtifact(
        sessionId,
        'screenshot',
        captured.contentType,
        new Uint8Array(Buffer.from(captured.bytesBase64, 'base64')),
        { sessionId }
      );
      return metadata.artifactId;
    } catch {
      return undefined;
    }
  }

  // ---- extraction ---------------------------------------------------------

  /**
   * Deterministic extraction over a fresh observation (spec 12): pure
   * functions over the raw page state, evidence hashed against the source
   * content at the service's revision.
   */
  async extract(
    sessionId: string,
    pageId: string,
    request: {
      format?: DeliveredExtractFormat;
      maxBytes?: number;
      schema?: Record<string, unknown>;
      records?: { container: string; fields: Record<string, string>; limit?: number };
    }
  ): Promise<import('@agentbrowser/engine').ExtractionResult> {
    return this.traced('extract', { sessionId, pageId, format: request.format }, async () => {
      const { extractMaxBytes } = this.rulesOf(sessionId);
      let maxBytes: number;
      try {
        maxBytes =
          request.maxBytes === undefined ? extractMaxBytes : parseExtractMaxBytes(request.maxBytes);
        if (maxBytes > extractMaxBytes) throw new Error();
      } catch {
        throw new ServiceError(
          'INVALID_REQUEST',
          'Extraction maxBytes must be a positive safe integer within the server ceiling.',
          false,
          { serverMaxBytes: extractMaxBytes }
        );
      }
      const raw = await this.readPageSource(
        sessionId,
        pageId,
        'extract',
        request.format === 'forms'
      );
      const page = this.requirePage(sessionId, pageId);

      // Evidence attests to the service's revision of the page.
      const sourced: RawPageState = {
        ...raw,
        metadata: { ...(raw.metadata ?? {}), revision: page.revision },
      };

      const result = await (async () => {
        switch (request.format) {
          case 'text':
            return this.secretManager.redact(extractVisibleText(sourced));
          case 'markdown':
            return this.secretManager.redact(extractMarkdown(sourced));
          case 'links':
            return this.secretManager.redact(extractLinks(sourced));
          case 'tables':
            return this.secretManager.redact(extractTables(sourced));
          case 'forms':
            return this.secretManager.redact(extractForms(sourced));
          case 'jsonld': {
            const result = this.secretManager.redact(extractJsonLd(sourced));
            return { ...result, data: this.secretManager.redactUntrusted(result.data) };
          }
          case 'schema': {
            this.validateExtractSchema(request.schema);
            const extractor = new SchemaExtractor({
              ...(this.secretManager !== undefined ? { secretManager: this.secretManager } : {}),
            });
            return await extractor.extract(sourced, request.schema as Record<string, unknown>);
          }
          case 'records': {
            const recordsRequest = this.validateRecordsRequest(request.records);
            try {
              return this.secretManager.redact(extractRecords(sourced, recordsRequest));
            } catch (error) {
              // Caller-supplied selectors that are not valid CSS are a
              // request-shape problem: 400, never the parser's raw 500.
              if (error instanceof RecordsSelectorError) {
                throw new ServiceError('INVALID_REQUEST', error.message, false);
              }
              throw error;
            }
          }
          default:
            throw new ServiceError(
              'INVALID_REQUEST',
              `Unknown extraction format: ${String(request.format)}. Supported: text, markdown, links, tables, forms, jsonld, schema, records.`
            );
        }
      })();
      // One budget owner across all formats, measured after redaction. Never slice JSON,
      // structured records or evidence independently of their source result.
      const actualBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      if (actualBytes > maxBytes)
        throw new ServiceError(
          'OUTPUT_TRUNCATED',
          'Extraction exceeds maxBytes; no partial result returned. Increase the limit within the server ceiling or narrow the extraction.',
          false,
          { maxBytes, serverMaxBytes: extractMaxBytes, actualBytes }
        );
      return result;
    });
  }

  /**
   * Shape-check the records argument for format:'records' (TD-BROWSER-12):
   * a non-empty container selector plus at least one field selector, with
   * an optional integer limit (1–1000). Field values are collapsed text,
   * so non-string selectors are rejected before any page work.
   */
  private validateRecordsRequest(
    records: { container: string; fields: Record<string, string>; limit?: number } | undefined
  ): { container: string; fields: Record<string, string>; limit?: number } {
    if (records === undefined || typeof records !== 'object' || Array.isArray(records)) {
      throw new ServiceError(
        'INVALID_REQUEST',
        "format 'records' requires a records object: { container, fields }."
      );
    }
    if (Buffer.byteLength(JSON.stringify(records), 'utf8') > 65_536) {
      throw new ServiceError('INVALID_REQUEST', 'records exceeds the 64 KiB bound.');
    }
    if (typeof records.container !== 'string' || records.container.trim().length === 0) {
      throw new ServiceError(
        'INVALID_REQUEST',
        "records 'container' must be a non-empty CSS selector."
      );
    }
    if (
      records.fields === undefined ||
      typeof records.fields !== 'object' ||
      Array.isArray(records.fields) ||
      Object.keys(records.fields).length === 0
    ) {
      throw new ServiceError(
        'INVALID_REQUEST',
        "records 'fields' must be an object with at least one field → CSS selector entry."
      );
    }
    if (Object.values(records.fields).some((selector) => typeof selector !== 'string')) {
      throw new ServiceError('INVALID_REQUEST', 'every records field selector must be a string.');
    }
    if (
      records.limit !== undefined &&
      (!Number.isInteger(records.limit) || records.limit < 1 || records.limit > 1000)
    ) {
      throw new ServiceError('INVALID_REQUEST', "records 'limit' must be an integer 1–1000.");
    }
    return records;
  }

  /**
   * Shape-check the schema argument for format:'schema' (flat subset:
   * top-level `properties` object + optional `required` string array) with
   * a size bound. Previously any truthy JSON value passed through.
   */
  private validateExtractSchema(schema: Record<string, unknown> | undefined): void {
    if (schema === undefined) {
      throw new ServiceError(
        'INVALID_REQUEST',
        "format 'schema' requires a schema (JSON Schema object)."
      );
    }
    if (Buffer.byteLength(JSON.stringify(schema), 'utf8') > 65_536) {
      throw new ServiceError('INVALID_REQUEST', 'schema exceeds the 64 KiB bound.');
    }
    if (
      typeof schema !== 'object' ||
      Array.isArray(schema) ||
      schema.properties === undefined ||
      typeof schema.properties !== 'object' ||
      Array.isArray(schema.properties)
    ) {
      throw new ServiceError(
        'INVALID_REQUEST',
        "schema must be an object with a top-level 'properties' object."
      );
    }
    if (
      schema.required !== undefined &&
      (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== 'string'))
    ) {
      throw new ServiceError('INVALID_REQUEST', "schema 'required' must be an array of strings.");
    }
  }

  // ---- screenshots --------------------------------------------------------

  /**
   * F8: transport economics - small evidence rides the response body so a
   * screenshot/pdf/html round trip is one call, not capture + fetch. The
   * artifact is registered either way; the threshold only decides whether
   * the bytes ALSO travel inline. Env knob follows the snapshot-evidence
   * pattern: invalid or negative values fall back to the default, large
   * values clamp at the artifact store's own 10MiB ceiling.
   */
  private inlineArtifactMaxBytes(): number {
    const DEFAULT = 262144;
    const CEILING = 10 * 1024 * 1024;
    const raw = process.env.AGENTBROWSER_INLINE_ARTIFACT_MAX_BYTES;
    if (raw === undefined || raw.trim() === '') return DEFAULT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT;
    return Math.min(parsed, CEILING);
  }

  private inlineFor(
    base64: string,
    byteSize: number
  ): { contentBase64: string; byteSize: number } | undefined {
    if (byteSize > this.inlineArtifactMaxBytes()) return undefined;
    return { contentBase64: base64, byteSize };
  }

  async screenshot(
    sessionId: string,
    pageId: string,
    request: ScreenshotRequest
  ): Promise<ArtifactMetadata> {
    const checked = validateScreenshotRequest(request);
    if (!checked.ok)
      throw new ServiceError(
        'INVALID_REQUEST',
        checked.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')
      );
    return this.traced('screenshot', { sessionId, pageId }, async () => {
      const page = this.requirePage(sessionId, pageId);
      this.coordinator.updateActivity(sessionId);

      // Optional readiness wait before capture, so a JS SPA that has not painted
      // yet does not produce a blank image. Omitting `wait` is the fast default.
      if (request.wait !== undefined) {
        await this.waitFor(page.enginePage, request.wait as ServiceWaitCondition);
      }

      let captured: Awaited<ReturnType<EnginePage['screenshot']>>;
      try {
        captured = await page.enginePage.screenshot(request);
      } catch (error) {
        if (this.isCrash(error)) {
          const errorDetail = this.secretManager.redact(
            error instanceof Error ? error.message : String(error)
          );
          await this.recoverFromCrash(sessionId, 'screenshot: engine crashed', errorDetail);
          throw new ServiceError(
            'ENGINE_CRASHED',
            'The browser engine crashed; the session has been terminated.',
            false,
            { sessionId, errorDetail }
          );
        }
        throw error;
      }

      // Boundary check (not redundant with the CapturedArtifact type): that
      // type is compile-time only, and BrowserEngine is a plugged-in
      // interface a non-TypeScript engine could implement without it.
      // Fail with a diagnosable error naming the contract violation instead
      // of an opaque Buffer.from(undefined, ...) TypeError.
      if (typeof captured.bytesBase64 !== 'string') {
        throw new ServiceError(
          'INTERNAL',
          'The active engine returned a screenshot capture with no bytesBase64 payload (BrowserEngine contract violation).',
          false,
          { sessionId }
        );
      }
      const bytes = Buffer.from(captured.bytesBase64, 'base64');
      // maskSensitive honesty (spec 12/16): pixel masking needs element
      // geometry the engines do not expose yet. When values may be on
      // screen and masking was requested, the artifact carries a recorded
      // warning instead of silently implying a masked image.
      const warnings: string[] = [];
      if (request.maskSensitive === true) {
        const observation = page.lastObservation;
        const sensitiveOnPage =
          observation !== undefined &&
          [...observation.byRef.values()].some(
            (element) => element.value !== undefined && element.value !== ''
          );
        if (sensitiveOnPage) {
          warnings.push(
            'maskSensitive requested but pixel masking is not implemented; the screenshot may contain on-screen values. Prefer redacted observations.'
          );
          this.logger?.warn('screenshot.mask-sensitive-unavailable', { sessionId, pageId });
        }
      }

      const metadata = this.putArtifact(
        sessionId,
        'screenshot',
        captured.contentType,
        new Uint8Array(bytes),
        {
          sessionId,
          ...(captured.coordinates
            ? { coordinates: parseViewportCapture(captured.coordinates) }
            : {}),
        }
      );
      const inline = this.inlineFor(captured.bytesBase64, bytes.byteLength);
      return {
        ...metadata,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(inline !== undefined ? { inline } : {}),
      };
    });
  }

  // ---- shutdown -----------------------------------------------------------

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const transport of this.downloads.values())
      transport.revoke(new ServiceError('SESSION_NOT_FOUND', 'Service shutdown'));
    // C4b (J-d): with a journal attached, refuse new journaled runs and let in-flight ones reach
    // their terminal record (bounded) before anything they depend on is torn down; the journal is
    // closed after this. Without a journal, shutdown is unchanged.
    if (this.operationJournal !== undefined) await this.authority.drain(SHUTDOWN_DRAIN_MS);
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
    }
    await this.coordinator.shutdown();
    for (const sessionId of this.sessionDownloadPolicy.keys()) this.deleteSessionState(sessionId);
    await Promise.allSettled([...this.ledgerClosings.values()]);
    this.pages.clear();
    await this.approvalGate.shutdown();
    // Registry aliases may point to the same engine instance. Every distinct
    // owner must release its pool/connection even if another close fails.
    const engines = new Set([this.engine, ...this.engines.values()]);
    const results = await Promise.allSettled([...engines].map(async (engine) => engine.close()));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  // ---- internals ----------------------------------------------------------

  private assertAuthority(sessionId: string): void {
    const context = this.requireSession(sessionId);
    if (this.controlledContexts.has(context)) this.authority.assert(sessionId);
  }

  private guardPage(sessionId: string, page: EnginePage): EnginePage {
    const context = this.requireSession(sessionId);
    return this.controlledContexts.has(context) ? this.authority.guardPage(sessionId, page) : page;
  }

  private requireSession(sessionId: string) {
    const session = this.coordinator.get(sessionId);
    if (!session || this.initializingEvidence.has(sessionId)) {
      throw new ServiceError('SESSION_NOT_FOUND', `Session ${sessionId} does not exist.`);
    }
    return session;
  }

  private requirePage(sessionId: string, pageId: string): PageContext {
    this.assertAuthority(sessionId);
    // Session-level failures outrank page-level ones: an expired session is
    // SESSION_NOT_FOUND even if the caller also holds a stale page id.
    if (!this.coordinator.get(sessionId)) {
      throw new ServiceError('SESSION_NOT_FOUND', `Session ${sessionId} does not exist.`);
    }
    const page = this.pages.get(pageId);
    if (!page || page.sessionId !== sessionId) {
      throw new ServiceError('NOT_FOUND', `Page ${pageId} does not exist in session ${sessionId}.`);
    }
    return page;
  }

  /** Gate high-risk elements behind single-use approval tokens (ADR-007). */
  private reviewContext(sessionId: string) {
    if (!this.usesOperatorReview(sessionId))
      throw new ServiceError('INVALID_REQUEST', 'Session does not use operator-reviewed approval');
    return this.authority.reviewBindingInScope(sessionId);
  }

  private assertReviewContext(sessionId: string, expected: ApprovalReviewBinding): void {
    if (canonicalJson(this.reviewContext(sessionId)) !== canonicalJson(expected))
      throw new ServiceError('CONTROL_REVOKED', 'Review authority changed.');
  }

  /** Only call on bounded, detached owner data, never caller objects or callbacks. */
  private assertReviewDisclosureSafe(value: unknown): void {
    if (JSON.stringify(this.secretManager.redactUntrusted(value)) !== JSON.stringify(value))
      throw new ServiceError(
        'POLICY_DENIED',
        'Operator review of registered secret data is not supported'
      );
  }

  /** Resolve a stored review without exposing its private action or witness to configuration. */
  private async resolveApproval(
    sessionId: string,
    tokenId: string,
    intendedReview?: PreparedApplicationOperationReview
  ) {
    const context = this.reviewContext(sessionId);
    const current = await this.approvalGate.getReviewedApproval(tokenId, context);
    this.authority.assert(sessionId);
    if (!current) throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
    if (current.action.type !== NATIVE_FORM_REVIEW_TYPE) {
      if (intendedReview) throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
      return {
        context,
        current,
        prepared: undefined,
        assertPinned: undefined,
        application: undefined,
      };
    }

    const selector = selectEvidenceReview(current.action);
    if (!selector) throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
    let application = intendedReview;
    try {
      if (selector.application) {
        // selectEvidenceReview validated this complete gate-owned action. Its
        // private input stays here; the provider receives only routing identity.
        const action = (current.action.parameters as { action: Readonly<Record<string, unknown>> })
          .action;
        application ??= this.applicationAuthority.prepareOperationReviewInScope(sessionId, {
          operation: selector.application.operation,
          operationId: selector.application.operationId,
          expectedVersion: selector.application.expectedVersion,
          input: action.input,
          ...(selector.application.executionRequirement === 'durable'
            ? { executionRequirement: 'durable' as const }
            : {}),
          ...(selector.application.supersedes !== undefined
            ? { supersedes: { ...selector.application.supersedes } }
            : {}),
        });
        application.assertCurrent();
        if (canonicalJson(application.action) !== canonicalJson(action))
          throw new Error('Application review changed');
      } else if (application) {
        throw new Error('Expected application review');
      }
    } catch {
      throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
    }
    return {
      context,
      current,
      application,
      ...this.prepareConfiguredEvidenceReview(sessionId, context, selector, application),
    };
  }

  /** One provider capture/composition path for creation and stored review resolution. */
  private prepareConfiguredEvidenceReview(
    sessionId: string,
    context: ApprovalReviewBinding,
    selector: EvidenceReviewSelector,
    application?: PreparedApplicationOperationReview,
    capturedPage?: PreparedNativeFormRead
  ): { prepared: PreparedEvidenceReview; assertPinned: () => void; assertOwners: () => void } {
    let assertPinned: (() => void) | undefined;
    try {
      const provider = this.evidenceReviewProvider;
      if (!provider) throw new Error('Unavailable provider');
      const page = capturedPage ?? this.prepareNativeFormReadInScope(sessionId, selector.pageId);
      assertPinned = () => {
        application?.assertCurrent();
        page.assertAuthority();
        this.assertReviewContext(sessionId, context);
      };
      assertPinned();
      if (
        page.identity.sessionId !== sessionId ||
        page.identity.pageId !== selector.pageId ||
        page.identity.sessionIncarnation !== context.sessionIncarnation
      )
        throw new Error('Unavailable review page');
      const request = snapshotAuthorizationInput({
        identity: {
          tenant: context.tenant,
          sessionId,
          sessionIncarnation: context.sessionIncarnation,
          pageId: selector.pageId,
        },
        source: selector.source,
        ...(selector.application ? { application: selector.application } : {}),
      }) as ServiceEvidenceReviewRequest;
      assertPinned();
      const readContext: ServiceEvidenceReviewContext = Object.freeze({ nativeForm: page });
      const configured = synchronousResult(
        Reflect.apply(provider, undefined, [request, readContext])
      );
      assertPinned();
      if (!configured || typeof configured !== 'object' || Array.isArray(configured))
        throw new Error('Unavailable provider result');
      const own = Object.getOwnPropertyDescriptors(configured);
      if (
        Object.getPrototypeOf(configured) !== Object.prototype ||
        Reflect.ownKeys(own).some((key) => key !== 'action' && key !== 'source') ||
        !own.action ||
        !Object.hasOwn(own.action, 'value') ||
        !own.action.enumerable ||
        !own.source ||
        !Object.hasOwn(own.source, 'value') ||
        !own.source.enumerable
      )
        throw new Error('Unavailable provider result');
      const action = snapshotAuthorizationInput(own.action.value);
      if (!action || typeof action !== 'object' || Array.isArray(action))
        throw new Error('Unavailable provider action');
      if (application && canonicalJson(action) !== canonicalJson(application.action))
        throw new Error('Approval does not match intended application operation');
      const source = captureEvidenceReviewSource(own.source.value);
      assertPinned();
      if (
        canonicalJson({ ownerId: source.ownerId, contract: source.contract }) !==
        canonicalJson(request.source)
      )
        throw new Error('Unavailable source identity');
      const prepared = this.prepareBoundEvidenceReview(
        sessionId,
        selector.pageId,
        { action: action as Record<string, unknown>, source },
        application,
        page
      );
      assertPinned();
      const assertOwners = () => {
        application?.assertPinned();
        page.assertAuthority();
        this.assertReviewContext(sessionId, context);
      };
      return { prepared, assertPinned, assertOwners };
    } catch {
      try {
        assertPinned?.();
      } catch {
        /* Keep source and callback diagnostics private. */
      }
      throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
    }
  }

  /** Existing wire callers share preparation with later guarded publishers. */
  async getApproval(sessionId: string, tokenId: string): Promise<OperatorApprovalView> {
    return (await this.prepareApprovalDisclosureInScope(sessionId, tokenId)).view;
  }

  async decideApproval(
    sessionId: string,
    tokenId: string,
    decision: 'approve' | 'deny'
  ): Promise<OperatorApprovalView> {
    if (decision !== 'approve' && decision !== 'deny')
      throw new ServiceError('INVALID_REQUEST', 'Approval decision must be approve or deny');
    return (await this.prepareApprovalDisclosureInScope(sessionId, tokenId, decision)).view;
  }

  /** Capture a stored view while executing; later checks never repeat the lookup/decision. */
  async prepareApprovalDisclosureInScope(
    sessionId: string,
    tokenId: string,
    decision?: 'approve' | 'deny'
  ): Promise<PreparedReviewDisclosure> {
    const resolved = await this.resolveApproval(sessionId, tokenId);
    this.assertReviewContext(sessionId, resolved.context);
    if (resolved.prepared) {
      try {
        const signal = this.authority.signal(sessionId);
        const result =
          decision === undefined
            ? await resolved.prepared.get(tokenId, signal)
            : await resolved.prepared.decide(tokenId, decision, signal);
        if (result) {
          const disclosure = resolved.prepared.capturePublication(result);
          resolved.assertOwners();
          this.assertReviewDisclosureSafe(disclosure.view);
          resolved.assertOwners();
          return disclosure;
        }
      } catch {
        // Source permission and authority failures are indistinguishable from absence.
      }
      throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
    }
    const review = this.authority.captureReviewPublicationInScope(sessionId);
    const pageId = resolved.current.action.pageId;
    if (pageId !== undefined && typeof pageId !== 'string')
      throw new ServiceError('NOT_FOUND', 'Current approval is unavailable');
    const page = pageId === undefined ? undefined : this.capturePageOwnerInScope(sessionId, pageId);
    this.assertReviewDisclosureSafe(resolved.current);
    const result =
      decision === undefined
        ? resolved.current
        : await this.approvalGate.decideReviewedApproval(tokenId, resolved.context, decision);
    this.authority.assert(sessionId);
    if (!result)
      throw new ServiceError('NOT_FOUND', 'Current approval cannot accept that decision');
    this.assertReviewContext(sessionId, resolved.context);
    page?.assertAuthority();
    const assertPublication = () => {
      review.assertCurrent();
      page?.publication.assertCurrent();
    };
    const assertExecution = () => {
      this.assertReviewContext(sessionId, resolved.context);
      page?.assertAuthority();
    };
    const disclosure = captureReviewDisclosure(result, {
      assertExecution,
      assertCurrent: assertPublication,
      assertPinned: assertPublication,
      assertDisclosureSafe: (view) => this.assertReviewDisclosureSafe(view),
    });
    // Legacy wire callers unwrap the view before publication adoption. Pin their
    // execution owners after the last secret callback, without invoking host policy.
    assertExecution();
    return disclosure;
  }

  // --- TD-BROWSER-16 phase 5: reviewed actions and the lease (ADR-025 §5) ---

  /**
   * TD-BROWSER-16 phase 6 (ADR-025 §3): cookie export, HTML export and
   * download collection are refused in a marked session — the operator's
   * credentials never leave through an artifact.
   */
  private refuseExportIfMarked(sessionId: string): void {
    if (this.sessionCredentialSources.get(sessionId) === 'operator')
      throw new ServiceError(
        'HANDOFF_COOKIES_NOT_EXPORTABLE',
        'this session holds operator credentials; cookies, HTML and downloads are not exportable',
        false,
        { credentialSource: 'operator' }
      );
  }

  /** True in a session where operator review semantics apply to acts. */
  private usesOperatorReview(sessionId: string): boolean {
    return (
      this.sessionCredentialSources.get(sessionId) === 'operator' ||
      this.sessionApprovalPolicies.get(sessionId)?.review === 'operator'
    );
  }

  /**
   * TD-BROWSER-16: mark an existing session as carrying operator credentials.
   * Called by the handoff operation (phase 6); server-internal only — no
   * route exposes it, and an agent cannot mark a session.
   */
  markOperatorCredentialSource(sessionId: string, keep?: string): void {
    this.assertSessionOpen(sessionId);
    this.grants?.signInChanged(sessionId, keep);
    this.sessionCredentialSources.set(sessionId, 'operator');
  }

  private assertSessionOpen(sessionId: string): void {
    if (this.coordinator.inspect(sessionId) === undefined)
      throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
  }

  /**
   * Grant the session's action lease. Operator-route only (the server layer
   * authenticates the human operator); every host must be a usable host lying
   * within the session's exact allowlist — a session without one has nothing
   * for a lease to lie within, so the grant is refused (fail closed).
   */
  /**
   * Shape, bounds and allowlist validation for a lease grant — shared by the
   * grant (which stores) and the handoff's pre-mark check (review F2: a
   * lease the session's allowlist refuses must abort BEFORE the marking,
   * not after it).
   */
  private validateActionLeaseInput(
    sessionId: string,
    input: { hosts: string[]; expiresInMs: number; maxActions: number }
  ): void {
    const { hosts, expiresInMs, maxActions } = input;
    if (
      !Array.isArray(hosts) ||
      hosts.length === 0 ||
      hosts.length > ACTION_LEASE_MAX_HOSTS ||
      hosts.some((host) => typeof host !== 'string')
    )
      throw new ServiceError(
        'INVALID_REQUEST',
        `A lease needs 1-${ACTION_LEASE_MAX_HOSTS} host entries`
      );
    if (
      !Number.isSafeInteger(expiresInMs) ||
      expiresInMs <= 0 ||
      expiresInMs > ACTION_LEASE_MAX_DURATION_MS
    )
      throw new ServiceError(
        'INVALID_REQUEST',
        `A lease lasts at most ${ACTION_LEASE_MAX_DURATION_MS} ms`
      );
    if (
      !Number.isSafeInteger(maxActions) ||
      maxActions <= 0 ||
      maxActions > ACTION_LEASE_MAX_ACTIONS
    )
      throw new ServiceError(
        'INVALID_REQUEST',
        `A lease covers at most ${ACTION_LEASE_MAX_ACTIONS} actions`
      );
    const allowlist = this.sessionHostAllowlists.get(sessionId) ?? [];
    if (allowlist.length === 0)
      throw new ServiceError(
        'INVALID_REQUEST',
        'The session has no host allowlist for a lease to lie within'
      );
    for (const host of hosts) {
      const usable = usableHost(host);
      if (!usable.ok)
        throw new ServiceError('INVALID_REQUEST', `Lease host is not usable: ${usable.reason}`);
      if (!allowlist.some((entry) => covers(entry, host).ok))
        throw new ServiceError(
          'INVALID_REQUEST',
          `Lease host '${host}' does not lie within the session's host allowlist`
        );
    }
  }

  /** ADR-033 review F5: no new authority is minted inside a reseed window. */
  async grantActionLease(
    sessionId: string,
    input: { hosts: string[]; expiresInMs: number; maxActions: number }
  ): Promise<import('@agentbrowser/protocol').ActionLease> {
    // Review F5: authority minted inside a reseed window would be post-bump
    // power derived from pre-bump knowledge; refuse until it completes.
    this.assertInputAdmitted(sessionId);
    if (this.coordinator.inspect(sessionId) === undefined)
      throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
    if (this.sessionCredentialSources.get(sessionId) !== 'operator')
      throw new ServiceError(
        'INVALID_REQUEST',
        'An action lease applies only to a session holding operator credentials'
      );
    this.validateActionLeaseInput(sessionId, input);
    const now = Date.now();
    const lease: ActiveActionLease = {
      hosts: [...input.hosts],
      grantedAt: now,
      expiresAt: now + input.expiresInMs,
      maxActions: input.maxActions,
      remainingActions: input.maxActions,
      exhaustedLogged: false,
      rules: this.rulesOf(sessionId).identity,
    };
    this.actionLeases.set(sessionId, lease);
    this.logger?.info('lease.granted', {
      sessionId,
      hosts: [...input.hosts],
      expiresAt: lease.expiresAt,
      maxActions: input.maxActions,
    });
    return { hosts: [...lease.hosts], ...leaseProjection(lease) };
  }

  /** The lease if it is still live; expiry exhaustion is audited once, here. */
  private activeLeaseFor(sessionId: string): ActiveActionLease | undefined {
    const lease = this.actionLeases.get(sessionId);
    if (lease === undefined || lease.rules !== this.rulesOf(sessionId).identity) return undefined;
    if (Date.now() >= lease.expiresAt) {
      this.auditLeaseExhausted(sessionId, lease, 'expiry');
      return undefined;
    }
    if (lease.remainingActions === 0) {
      this.auditLeaseExhausted(sessionId, lease, 'count');
      return undefined;
    }
    return lease;
  }

  private auditLeaseExhausted(
    sessionId: string,
    lease: ActiveActionLease,
    reason: 'count' | 'expiry'
  ): void {
    if (lease.exhaustedLogged) return;
    lease.exhaustedLogged = true;
    this.logger?.info('lease.exhausted', { sessionId, reason, maxActions: lease.maxActions });
  }

  /** What the rules and the session's own policy say about this action on such a control. */
  private decideControl(
    sessionId: string,
    action: string,
    url: string,
    control: RuledControl
  ): ControlDecision {
    const element = { ref: '', visible: true, enabled: true, ...control };
    return this.rulesOf(sessionId).actionDecision(
      { action, url, element },
      this.sessionApprovalPolicies.get(sessionId)
    );
  }

  /** The different answers for the controls that rules single out. They last as long as the rules. */
  private controlsHeldAt(sessionId: string, action: string, url: string): ControlDecision[] {
    const rules = this.rulesOf(sessionId);
    if (rules.ruledControls.length === 0) return [];
    const tenant = this.coordinator.inspect(sessionId)?.context.metadata.tenantId ?? '';
    const own = this.sessionApprovalPolicies.get(sessionId);
    const key = JSON.stringify([rules.identity, tenant, own ?? {}, action, hostOf(url)]);
    let found = this.controlDecisions.get(key);
    if (!found) {
      const answers = rules.ruledControls.map((control) =>
        this.decideControl(sessionId, action, url, control)
      );
      found = [...new Map(answers.map((answer) => [JSON.stringify(answer), answer])).values()];
      this.controlDecisions.set(key, found);
    }
    return found;
  }

  /** The strictest of the answers that hold an action back. */
  private strictest(
    found: readonly ControlDecision[],
    marked: boolean
  ): ControlDecision | undefined {
    return found
      .filter((answer) => weightOf(answer, marked) > 0)
      .sort((a, b) => weightOf(b, marked) - weightOf(a, marked))[0];
  }

  /** Whether a link in a tab, say, may be worked as the tab: not if a rule tells the two apart. */
  private exactness(
    sessionId: string,
    action: string,
    url: string,
    element: PageElement | undefined
  ): true | 'name' {
    const as = (role: string) =>
      weightOf(
        this.decideControl(sessionId, action, url, { role, name: element?.name ?? '' }),
        true
      );
    const own = as(element?.role ?? '');
    const roles = new Set(this.rulesOf(sessionId).ruledControls.map(({ role }) => role));
    return [...roles].some((role) => as(role) > own) ? true : 'name';
  }

  /** Whether a human or a token has already answered exactly this question. */
  private async isAnswered<T extends Parameters<ApprovalGate['fingerprint']>[0]>(
    sessionId: string,
    { approvalToken }: ServiceActRequest,
    reviewed: boolean,
    asked: T,
    grantFor: (grants: GrantService, asked: T) => { given(): boolean }
  ): Promise<boolean> {
    if (this.grants && !reviewed) return grantFor(this.grants, asked).given();
    if (approvalToken === undefined) return false;
    return reviewed
      ? this.approvalGate.validateReviewedApproval(
          approvalToken,
          reviewedForm(asked),
          this.reviewContext(sessionId)
        )
      : this.approvalGate.validateApprovalToken(approvalToken, asked);
  }

  /** An option is known to the rules by its own text. */
  private isOrdinaryHere(
    sessionId: string,
    request: ServiceActRequest,
    element: PageElement | undefined,
    url: string
  ): boolean {
    const held = (option: RuledControl) =>
      ['click', 'select'].some((action) => {
        const { risk, decision } = this.decideControl(sessionId, action, url, option);
        return decision !== 'allow' || isHighRiskEffect(risk);
      });
    return isOrdinary(request, element) && !optionsOf(request).some(held);
  }

  private answersPerSite(sessionId: string): boolean {
    const asOperator = this.sessionCredentialSources.get(sessionId) === 'operator';
    return (
      this.siteAccess.get(sessionId)?.onRisk !== undefined ||
      (this.grants !== undefined && asOperator)
    );
  }

  /** The operator's answer about acting with their own sign-in, where people give answers. */
  private asOperator(sessionId: string, url: string) {
    // A session that chose the detailed review keeps it.
    if (!this.grants || this.sessionApprovalPolicies.get(sessionId)?.review === 'operator')
      return undefined;
    const owner = {
      tenant: this.coordinator.inspect(sessionId)?.context.metadata.tenantId ?? '',
      sessionId,
      chain: this.rulesOf(sessionId).identity,
    };
    return actingAsOperator(
      this.grants,
      owner,
      url,
      (code, message, details) =>
        new ServiceError(code, message, false, {
          ...details,
          effect: 'unknown',
          review: 'operator',
        })
    );
  }

  /** Whether the session's live lease covers this host. */
  private leaseCoversHost(sessionId: string, host: string): boolean {
    const lease = this.activeLeaseFor(sessionId);
    return lease?.hosts.some((entry) => covers(entry, host).ok) === true;
  }

  /** T5 B-dur: whether the live lease would admit one action on `host`, without spending it. */
  private leaseCoversAction(sessionId: string, host: string): boolean {
    const lease = this.activeLeaseFor(sessionId);
    return (
      lease !== undefined &&
      lease.remainingActions > 0 &&
      lease.hosts.some((entry) => covers(entry, host).ok)
    );
  }

  /**
   * Spend one leased action for an unknown-effect act on a covered host.
   * Returns false when there is no live lease, the host is not covered, or
   * the count is spent — the caller then falls back to review (fail closed,
   * never to allow). A durable operation's commit refuses a spent lease with POLICY_DENIED
   * instead (the decision was already taken at prepare).
   */
  private consumeLeasedAction(sessionId: string, host: string): boolean {
    const lease = this.activeLeaseFor(sessionId);
    if (lease === undefined) return false;
    if (!lease.hosts.some((entry) => covers(entry, host).ok)) return false;
    lease.remainingActions -= 1;
    if (lease.remainingActions === 0) this.auditLeaseExhausted(sessionId, lease, 'count');
    return true;
  }

  /** The view projection of the session's live lease, with its derived remainder. */
  // --- TD-BROWSER-16 phase 6: the cookie handoff (ADR-025 section 3) -------

  private serializeHandoff<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const run = (this.handoffLocks.get(sessionId) ?? Promise.resolve()).then(operation, operation);
    this.handoffLocks.set(
      sessionId,
      run.catch(() => undefined)
    );
    return run;
  }

  /**
   * ADR-033 live reseed: while suspended, every browser-input entry point
   * (act, plan, autofill, navigate, page create) refuses. The suspension is
   * short — from the durable authorization to the completed replacement —
   * and always released (finally), never left set by a failure.
   */
  private readonly inputSuspends = new Set<string>();

  private suspendBrowserInput(sessionId: string): () => void {
    this.inputSuspends.add(sessionId);
    return () => this.inputSuspends.delete(sessionId);
  }

  private assertInputAdmitted(sessionId: string): void {
    if (this.inputSuspends.has(sessionId))
      throw new ServiceError(
        'SESSION_BUSY',
        'A live reseed excludes new browser input; retry when it completes',
        false,
        { rule: 'reseed.input' }
      );
  }

  /** The cookie's host with the scope dot stripped ('.example.com' -> 'example.com'). */
  private static cookieHostOf(domain: string): string {
    return domain.startsWith('.') ? domain.slice(1) : domain;
  }

  /**
   * Whether a login cookie applies to one of the requested (exact-host)
   * domains, per ADR-025 section 3's relation: the DOMAIN is the matcher — a
   * cookie transfers iff its host IS the domain or lies WITHIN the domain's
   * subtree. Requesting a deep host never pulls the parent's site-wide
   * cookie; requesting an apex (or registrable parent) takes the subtree's
   * host-only cookies too.
   */
  private static cookieAppliesTo(cookieDomain: string, domains: string[]): boolean {
    const host = AgentBrowserService.cookieHostOf(cookieDomain);
    return domains.some((domain) => host === domain || covers(domain, host).ok);
  }

  /**
   * TD-BROWSER-16 phase 6 (ADR-025 section 3): hand the operator's login
   * cookies for the requested domains into this session, under one
   * per-session lock. The full order is the TD's: floors -> per-domain policy
   * -> approval (human operator, single use, bound to kind+session+domains+
   * policy version) -> re-read freshness -> MARK -> lease -> secrets ->
   * RTC-removal init script -> write -> audit. The mark precedes the write,
   * so a racing cookie export is refused, never served unmarked cookies.
   */
  async handoffCookies(
    sessionId: string,
    request: import('@agentbrowser/protocol').CookieHandoffRequest
  ): Promise<{
    sessionId: string;
    credentialSource: 'operator';
    domains: string[];
    counts: Record<string, number>;
    lease?: { hosts: string[]; expiresAt: number; maxActions: number; remainingActions: number };
  }> {
    return this.serializeHandoff(sessionId, async () => {
      const inspection = this.coordinator.inspect(sessionId);
      if (inspection === undefined)
        throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
      const floor = (rule: string, message: string): ServiceError =>
        new ServiceError(...handoffFloor(rule, message));

      // --- step 1: floors ------------------------------------------------
      const login = this.loginBrowser;
      if (login?.isEnabled !== true || login.isOpen !== true)
        throw floor('login-browser', 'the login browser must be enabled and open for a handoff');
      const facts = this.sessionHandoffFacts.get(sessionId);
      if (facts === undefined) throw floor('session', 'session floor facts are unavailable');
      if (facts.cdpAttach || facts.controlMode === 'delegated')
        throw floor(
          'session',
          'the handoff requires an isolated, non-delegated, locally-launched session'
        );
      // The service installs a metadata-floor policy chain on every session
      // it creates; its absence would mean egress is NOT enforced.
      if (!this.sessionPolicies.has(sessionId))
        throw floor('egress', 'the session has no enforced egress policy');
      if (facts.allowServiceWorkers)
        throw floor('service-workers', 'the session must not allow service workers');
      // WebSocket policy (floor.handoff.websocket): the api never configures
      // engineSessionOptions.webSocketPolicy, so every session's upgrades are
      // denied (close code 1014) by construction, except behind a gateway, where
      // the host lists, all within the handed-off sites, decide about them like about
      // any connection, also those of workers. The fact field below is the
      // guard: whoever adds a webSocketPolicy option must set it honestly,
      // and the floor refuses the handoff the day it turns false.
      if (!this.webSocketPolicyDefaultDeny)
        throw floor('websocket', 'the deployment must deny WebSocket upgrades for a handoff');
      const assertNothingOpened = async () => {
        for (const page of this.pages.values()) {
          if (page.sessionId !== sessionId) continue;
          const url = page.enginePage.getUrl
            ? await page.enginePage.getUrl()
            : (await page.enginePage.observe({})).url;
          if (url !== '' && url !== 'about:blank')
            throw floor(
              'navigation',
              'the session must hold no committed navigation other than about:blank'
            );
        }
      };
      await assertNothingOpened();
      // TD phase 3: canonicalize operator input first — case and a trailing
      // dot must not fork identities or defeat the per-domain evidence.
      const domains = [
        ...new Set(request.domains.map((domain) => domain.toLowerCase().trim().replace(/\.$/, ''))),
      ].sort();
      for (const domain of domains) {
        const usable = usableHost(domain);
        // ASCII only: other characters can change how the operator's question reads.
        if (!usable.ok || !/^[!-~]+$/.test(domain))
          throw floor(
            'domains',
            `domain '${domain}' is not a usable host; write an international name in its xn-- form`
          );
      }
      const existing = await this.coordinator.cookies(sessionId);
      for (const cookie of existing) {
        if (AgentBrowserService.cookieAppliesTo(cookie.domain, domains))
          throw floor(
            'existing-cookies',
            'the session already holds cookies for one of the requested domains'
          );
      }
      const allowlistEntries = [...facts.allowedHosts, ...facts.scopeAllowedHosts];
      for (const entry of allowlistEntries) {
        const usable = usableHost(entry);
        if (!usable.ok || !domains.some((domain) => entry === domain || covers(domain, entry).ok))
          throw floor(
            'allowlist',
            `allowed-host entry '${entry}' does not lie within the requested domains`
          );
      }
      for (const suffix of facts.pathRuleSuffixes) {
        const usable = usableHost(suffix);
        if (!usable.ok || !domains.some((domain) => suffix === domain || covers(domain, suffix).ok))
          throw floor(
            'allowlist',
            `scope path-rule host suffix '${suffix}' does not lie within the requested domains`
          );
      }

      // --- step 2: policy, one decision per domain ------------------------
      const tenantId = inspection.context.metadata.tenantId;
      const rulesMatched: string[] = [];
      const unchanged = this.rulesUnchanged(sessionId);
      for (const domain of domains) {
        const decision = this.rulesOf(sessionId).decide({
          action: 'cookie.handoff',
          context: { domain, ...(tenantId !== undefined ? { tenantId } : {}) },
        });
        if (!decision.allowed)
          throw new ServiceError(
            'POLICY_DENIED',
            `Operator/session approval policy denies a cookie handoff for '${domain}'.`,
            false,
            { domain, policyDecision: decision }
          );
        if (decision.rulesMatched) rulesMatched.push(...decision.rulesMatched);
      }

      // --- steps 3-4: approval, then the fresh re-read ---------------------
      const filterToDomains = (
        cookies: Awaited<
          ReturnType<NonNullable<ServiceDependencies['loginBrowser']>['read']>
        >['cookies']
      ) => cookies.filter((cookie) => AgentBrowserService.cookieAppliesTo(cookie.domain, domains));
      const countsOf = (
        read: Awaited<ReturnType<NonNullable<ServiceDependencies['loginBrowser']>['read']>>
      ) => {
        // Per-domain counts are the operator's evidence AND the freshness
        // baseline the retry compares against (ADR-025 s3 step 4: fail only
        // when a domain that HAD cookies goes to none).
        const counts: Record<string, number> = {
          cookies: filterToDomains(read.cookies).length,
          partitioned: read.skipped.partitioned,
          expired: read.skipped.expired,
        };
        for (const domain of domains) {
          const perDomain = read.cookies.filter((cookie) =>
            AgentBrowserService.cookieAppliesTo(cookie.domain, [domain])
          ).length;
          if (perDomain > 0) counts[domain] = perDomain;
        }
        return counts;
      };
      const mint = async (counts: Record<string, number>) => {
        const token = await this.approvalGate.generateApprovalToken({
          sessionId,
          kind: 'cookie.handoff',
          action: { type: 'cookie.handoff' },
          domains: [...domains],
          counts,
          policyVersion: this.rulesOf(sessionId).identity,
        });
        return token.tokenId;
      };

      let decided: ApprovalToken | undefined;
      if (!this.grants && request.approvalToken !== undefined) {
        const token = await this.approvalGate.getToken(request.approvalToken);
        if (
          token !== undefined &&
          token.sessionId === sessionId &&
          token.kind === 'cookie.handoff' &&
          token.status === 'used' &&
          token.decidedOutcome === 'approve' &&
          Date.now() < token.expiresAt &&
          JSON.stringify(token.domains ?? []) === JSON.stringify(domains) &&
          token.policyVersion === this.rulesOf(sessionId).identity
        ) {
          decided = token;
        }
        // An invalid/expired/mismatched token falls through to a fresh
        // approval, exactly like the act path.
      }

      const loginRead = await login.read();
      const loginCookies = filterToDomains(loginRead.cookies);
      if (decided === undefined && loginCookies.length === 0)
        throw floor('empty', 'the login browser holds no cookies for the requested domains');
      const grant =
        this.grants &&
        handoffGrant(this.grants, {
          tenant: tenantId ?? '',
          sessionId,
          chain: this.rulesOf(sessionId).identity,
          domains,
          counts: countsOf(loginRead),
          refuse: (code, message, details) =>
            new ServiceError(code, message, false, {
              ...details,
              kind: 'cookie.handoff',
              domains: [...domains],
              counts: countsOf(loginRead),
              review: 'operator',
            }),
          tooMany: () =>
            new ServiceError('INVALID_REQUEST', 'Ask for fewer domains in one cookie handoff'),
        });
      this.assertSessionOpen(sessionId);
      grant?.check();
      if (decided === undefined && !grant) {
        const counts = countsOf(loginRead);
        const tokenId = await mint(counts);
        throw new ServiceError(
          'APPROVAL_REQUIRED',
          'The cookie handoff needs an explicit operator decision.',
          false,
          { tokenId, kind: 'cookie.handoff', sessionId, domains: [...domains], counts }
        );
      }

      // Freshness (ADR-025 s3 step 4): the baseline is the MINT-TIME
      // per-domain count on the operator's token — fail only when a domain
      // that had cookies then has none now; count changes are fine.
      // A grant names the domains that had cookies, so it needs no second look.
      const reRead = grant ? loginRead : await login.read();
      const reCookies = filterToDomains(reRead.cookies);
      for (const [key, hadCount] of Object.entries(decided?.counts ?? {})) {
        if (!domains.includes(key) || typeof hadCount !== 'number' || hadCount <= 0) continue;
        const still = reCookies.some((cookie) =>
          AgentBrowserService.cookieAppliesTo(cookie.domain, [key])
        );
        if (!still)
          throw floor(
            'freshness',
            `cookies for '${key}' disappeared since the operator decision; start again`
          );
      }

      // --- preparation BEFORE the mark (review F2): nothing that can refuse
      // may run after it, or the session is marked with nothing written and
      // its exports are refused forever. Engine capability, lease validation,
      // the ADR section-3 transfer bounds, the init script (no data) and the
      // secret registration all happen first; only apply-and-write follows
      // the mark.
      const engineSession = this.coordinator.get(sessionId)?.engineSession;
      if (engineSession === undefined)
        throw new ServiceError('SESSION_NOT_FOUND', 'Session not found');
      if (engineSession.addInitScript === undefined || engineSession.addCookies === undefined)
        throw new ServiceError(
          'ENGINE_UNSUPPORTED',
          'this engine cannot accept a live cookie handoff (no live-context cookie API)'
        );
      if (decided?.lease !== undefined) this.validateActionLeaseInput(sessionId, decided.lease);
      if (reCookies.length > MAX_COOKIE_COUNT)
        throw new ServiceError(
          'INVALID_REQUEST',
          `the transfer holds more than ${MAX_COOKIE_COUNT} cookies for the requested domains`
        );
      try {
        assertCookieRequestSize(reCookies);
      } catch {
        throw new ServiceError(
          'INVALID_REQUEST',
          `the transfer exceeds ${MAX_COOKIE_REQUEST_BYTES} bytes of cookie data`
        );
      }
      await engineSession.addInitScript(HANDOFF_RTC_REMOVAL_INIT_SCRIPT);
      this.secretManager.registerSessionSecrets(
        sessionId,
        reCookies.map((cookie) => cookie.value)
      );

      await assertNothingOpened();
      this.assertSessionOpen(sessionId);
      unchanged();
      // Nothing below waits before the mark, so a used approval is never left without one.
      const allowedBy = grant?.use() ?? decided?.tokenId;
      // --- the mark; then apply-and-write ------------------------------------
      // Each answer about a copy names its own domains, so the others still hold.
      this.markOperatorCredentialSource(sessionId, 'cookie.handoff');
      this.rulesOf(sessionId).noteHandoff(domains);
      if (decided?.lease !== undefined) await this.grantActionLease(sessionId, decided.lease);
      await engineSession.addCookies(
        reCookies.map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          ...(cookie.expires !== -1 ? { expires: cookie.expires } : {}),
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          sameSite:
            cookie.sameSite === 'Strict' || cookie.sameSite === 'None' ? cookie.sameSite : 'Lax',
        }))
      );
      const counts = {
        cookies: reCookies.length,
        partitioned: reRead.skipped.partitioned,
        expired: reRead.skipped.expired,
      };
      // Audit: session, domains, counts, token id, lease and rule ids — never
      // values, never cookie names.
      this.logger?.info('handoff.completed', {
        sessionId,
        domains: [...domains],
        counts,
        tokenId: allowedBy,
        ...(decided?.lease !== undefined
          ? { lease: { hosts: [...decided.lease.hosts], maxActions: decided.lease.maxActions } }
          : {}),
        rulesMatched: [...new Set(rulesMatched)],
      });
      const leaseView = this.projectActionLease(sessionId);
      return {
        sessionId,
        credentialSource: 'operator',
        domains: [...domains],
        counts,
        ...(leaseView !== undefined
          ? {
              lease: {
                hosts: leaseView.actionLease.hosts,
                expiresAt: leaseView.actionLease.expiresAt,
                maxActions: leaseView.actionLease.maxActions,
                remainingActions: leaseView.actionLease.remainingActions,
              },
            }
          : {}),
      };
    });
  }

  private projectActionLease(
    sessionId: string
  ):
    | { actionLease: import('@agentbrowser/protocol').ActionLease; actionLeaseRemainingMs: number }
    | undefined {
    const lease = this.activeLeaseFor(sessionId);
    if (lease === undefined) return undefined;
    return {
      actionLease: { hosts: [...lease.hosts], ...leaseProjection(lease) },
      actionLeaseRemainingMs: Math.max(0, lease.expiresAt - Date.now()),
    };
  }

  /**
   * The act approval check, unchanged in outcome: decide, then consume at once (lease action,
   * plain token or reviewed approval). T5 B-dur splits it so a durable operation can re-validate
   * after its storage wait and consume only after the marker; this path does both back to back.
   */
  private async checkApproval(
    sessionId: string,
    pageId: string,
    page: PageContext,
    request: ServiceActRequest,
    identity?: string,
    span?: import('@agentbrowser/core').Span | undefined,
    limits?: DispatchLimits
  ): Promise<void> {
    const plan = await this.prepareApproval(
      sessionId,
      pageId,
      page,
      request,
      identity,
      span,
      limits
    );
    await plan.commit();
  }

  /**
   * T5 B-dur (B6): the approval DECISION, with consumption deferred. Throws now when the action
   * is denied or needs an approval the request does not carry (`APPROVAL_REQUIRED` with a fresh
   * token) — so an approval round trip never reaches a marker. Otherwise returns:
   * - `revalidate()`: a non-consuming currency check (the lease still covers the host and has an
   *   action left; the token or reviewed approval is still valid for this exact action), for
   *   after a storage wait;
   * - `commit()`: the consumption; a token or reviewed approval that turned stale is refused with
   *   a fresh `APPROVAL_REQUIRED`, exactly as an immediate consume would.
   */
  private async prepareApproval(
    ...args: Parameters<AgentBrowserService['settleApproval']>
  ): ReturnType<AgentBrowserService['settleApproval']> {
    const [sessionId, , page, request] = args;
    const unchanged = this.rulesUnchanged(sessionId);
    const plan = await this.settleApproval(...args);
    return {
      revalidate: async () => {
        unchanged();
        await plan.revalidate();
      },
      commit: async () => {
        unchanged();
        await plan.commit();
        if (this.mayTypeSecret(page, request)) this.siteAccess.get(sessionId)?.noteSignIn();
      },
    };
  }

  /** Without an element that was seen before, nobody knows what kind of field gets the text. */
  private mayTypeSecret(page: PageContext, request: ServiceActRequest): boolean {
    const { action, target, value, key } = request;
    const { sensitive } = request as { sensitive?: boolean };
    const typesText =
      ['fill', 'type', 'typeText'].includes(action) || (action === 'press' && mayType(key ?? ''));
    if (!typesText) return false;
    const element = target?.ref ? page.lastObservation?.byRef.get(target.ref) : undefined;
    return (
      sensitive === true ||
      element === undefined ||
      element.valueRedacted === true ||
      (value !== undefined && this.secretManager.isReference(value))
    );
  }

  private async settleApproval(
    sessionId: string,
    pageId: string,
    page: PageContext,
    request: ServiceActRequest,
    identity?: string,
    span?: import('@agentbrowser/core').Span | undefined,
    limits: DispatchLimits = {}
  ): Promise<{ revalidate(): Promise<void>; commit(): Promise<void> }> {
    const none = { revalidate: async () => {}, commit: async () => {} };
    const ref = request.target?.ref;
    const element = ref !== undefined ? page.lastObservation?.byRef.get(ref) : undefined;
    // Cached observations can precede history or out-of-band navigation.
    // Older adapters fall back to a live observation, never an empty/stale URL.
    const currentUrl = await currentUrlOf(page);
    // An answer is for one site, so the action must end there too.
    if (this.answersPerSite(sessionId))
      limits.onOrigin = URL.canParse(currentUrl) ? new URL(currentUrl).origin : 'null';
    // Classify (first-match operator rule), decide through the Authorizer seam,
    // then let the session's own approval policy tighten (never relax) it.
    const coordinate = request.action === 'clickAt' || request.action === 'uploadAt';
    // ADR-030: a probe's effect follows its HTTP method — GET/HEAD/OPTIONS are
    // method-convention reads (credential-review floors still apply); every
    // other method is a transaction requiring exact one-use consent, even when
    // generic unknown actions are allowed.
    const probeMethod =
      request.action === 'fetch'
        ? String((request as unknown as { method?: unknown }).method ?? '').toUpperCase()
        : undefined;
    const unsafeProbe =
      probeMethod !== undefined && !['GET', 'HEAD', 'OPTIONS'].includes(probeMethod);
    const known = coordinate
      ? 'transaction'
      : probeMethod !== undefined
        ? unsafeProbe
          ? 'transaction'
          : 'read'
        : undefined;
    const rules = this.rulesOf(sessionId);
    const answer = rules.actionDecision(
      { action: request.action, url: currentUrl, ...(element ? { element } : {}) },
      this.sessionApprovalPolicies.get(sessionId),
      known
    );
    let { risk, decision } = answer;
    if ((coordinate || unsafeProbe) && decision === 'allow') decision = 'required';
    const marked = this.sessionCredentialSources.get(sessionId) === 'operator';
    let uncertain = false;
    const askedFor = (effect: typeof risk, boundTo = identity) => {
      const decoded = decodeWireAction(request);
      if (!decoded.ok) throw new ServiceError('INVALID_REQUEST', 'Invalid approval action');
      return {
        sessionId,
        action: {
          type: request.action,
          effect,
          ...(ref !== undefined ? { target: { ref } } : {}),
          pageId,
          revision: page.revision,
          url: currentUrl,
          ...(boundTo !== undefined ? { identity: boundTo } : {}),
          parameters: { ...decoded.value },
          ...(request.value !== undefined ? { value: request.value } : {}),
          // An answer to one question is none to the other.
          ...(uncertain ? { mayReachOthers: true } : {}),
          // Nor is one that was given under other rules.
          ...(rules.chain.length > 1 ? { policy: rules.identity } : {}),
        },
      };
    };
    const grantFor = (grants: GrantService, asked: ReturnType<typeof askedFor>) =>
      actionGrant(grants, {
        tenant: this.coordinator.inspect(sessionId)?.context.metadata.tenantId ?? '',
        sessionId,
        chain: this.rulesOf(sessionId).identity,
        fingerprint: this.approvalGate.fingerprint(asked),
        summary: describeAction({
          action: request.action,
          effect: asked.action.effect,
          url: currentUrl,
          parameters: asked.action.parameters,
          element,
          asOperator: marked,
          mayReachOthers: uncertain,
          redact: (text) => this.secretManager.redactScoped(text, sessionId),
          isSecret: (value) => this.secretManager.isReference(value),
        }),
        refuse: (code, message, details) => {
          if (span)
            this.tracer?.addEvent(span, 'approval.required', { effect: asked.action.effect, ref });
          return new ServiceError(code, message, false, {
            ...details,
            effect: asked.action.effect,
            ref,
            review: 'operator',
          });
        },
      });

    // A session that chose the detailed review keeps it. One that needs review only because it
    // holds the operator's sign-in may have no controller who could give it.
    const reviewed =
      this.sessionApprovalPolicies.get(sessionId)?.review === 'operator' ||
      (!this.grants && this.usesOperatorReview(sessionId));
    const option = this.strictest(
      optionsOf(request).map((found) =>
        this.decideControl(sessionId, request.action, currentUrl, found)
      ),
      marked
    );
    if (option && weightOf(option, marked) > weightOf({ risk, decision }, marked))
      ({ risk, decision } = option);
    // A rule about one control must not be passed by an action that may work it without naming it.
    const held = worksControls(request)
      ? this.strictest(this.controlsHeldAt(sessionId, request.action, currentUrl), marked)
      : undefined;
    if (held && decision !== 'deny') {
      const { exactTarget } = await this.requireSession(sessionId).engine.capabilities();
      const named = element !== undefined && !coordinate;
      const now = { risk, decision };
      const worst = weightOf(held, marked) > weightOf(now, marked) ? held : now;
      // An engine without that ability is trusted to work what was named, as it always was.
      uncertain = !named;
      if (named && exactTarget) {
        uncertain = true;
        // Only an answer to the question that said so lets it reach others.
        uncertain =
          limits.askAlone ||
          (await this.isAnswered(sessionId, request, reviewed, askedFor(worst.risk), grantFor));
        if (!uncertain)
          limits.exactTarget = this.exactness(sessionId, request.action, currentUrl, element);
      }
      if (uncertain) {
        // Nobody knows whether it would reach what the rule denies, so a human may decide. Without
        // one, the agent would only be asking itself.
        if (worst.decision === 'deny' && !this.grants && !reviewed)
          throw new ServiceError(
            'POLICY_DENIED',
            [
              "The operator's rules hold back a control here by its name or role, and this action may reach it.",
              limits.refusal,
              'Name a control by its ref that has no others in or around it, and choose an option by its visible text.',
            ]
              .filter(Boolean)
              .join(' '),
            false,
            { effect: worst.risk }
          );
        risk = worst.risk;
        decision = 'required';
      }
    }
    // A policy deny stands above everything, leases included.
    if (decision === 'deny')
      throw new ServiceError(
        'POLICY_DENIED',
        `Operator/session approval policy denies '${risk}' actions.`,
        false,
        { effect: risk }
      );
    // ADR-025 §5: in a session holding operator credentials, high-risk
    // effects always need an act.reviewed decision (a per-rule allow is
    // overridden) and unknown effects do too, unless the session's live
    // lease covers the page's host — one leased action per act, never
    // enough for high-risk. read/write-local classification is untouched:
    // an allowed routine control still runs; one a rule holds for decision
    // takes the reviewed path, as in any operator-review session.
    const allowed = decision === 'allow';
    if (marked) {
      const host = hostOf(currentUrl);
      if (risk === 'unknown' && !uncertain && this.leaseCoversAction(sessionId, host)) {
        const leaseGone = () =>
          new ServiceError(
            'POLICY_DENIED',
            'The session lease no longer covers this action (it ended or ran out during the wait).',
            false,
            { effect: risk }
          );
        return {
          revalidate: async () => {
            if (!this.leaseCoversAction(sessionId, host)) throw leaseGone();
          },
          commit: async () => {
            if (!this.consumeLeasedAction(sessionId, host)) throw leaseGone();
            if (span)
              this.tracer?.addEvent(span, 'lease.action', {
                effect: risk,
                ref,
                remaining: this.actionLeases.get(sessionId)?.remainingActions,
              });
          },
        };
      }
      if (!(isHighRiskEffect(risk) || risk === 'unknown') && decision === 'allow') return none;
    } else if (decision === 'allow') {
      if (answer.unruled) {
        const sites = this.onRisk && this.questionsOf(sessionId);
        if (request.action === 'upload') sites?.upload(currentUrl, request.paths ?? []);
        else sites?.change(currentUrl);
      }
      return none;
    }
    // A stable picture is not a stable grant: unused coordinate consent must end
    // on takeover/regrant, including repeated human takeover at the same epoch.
    const control =
      coordinate && this.controlledContexts.has(this.requireSession(sessionId))
        ? this.authority.get(sessionId)
        : undefined;
    const approvalIdentity = control
      ? createHash('sha256')
          .update(
            canonicalJson({
              engineIdentity: identity,
              sessionIncarnation: this.authority.sessionIncarnation(sessionId),
              epoch: this.authority.currentEpoch(sessionId),
              reviewVersion: control.reviewVersion(),
              admission: this.authority.admissionInScope(sessionId),
            })
          )
          .digest('hex')
      : identity;

    const approvalRequest = askedFor(risk, approvalIdentity);

    // With a token, the agent would only be asking itself.
    if (this.onRisk === 'refuse' && !(reviewed ? this.reviewers : this.grants))
      throw new ServiceError(
        'POLICY_DENIED',
        `The hosted profile refuses '${risk}' actions that need an approval, because nobody can be asked: ${reviewed ? 'AGENTBROWSER_OPERATOR_KEYS_FILE' : 'AGENTBROWSER_GRANTS_FILE'} is not set.`,
        false,
        { effect: risk, ref, rule: HOSTED_RULE }
      );

    if (reviewed) {
      const context = this.reviewContext(sessionId);
      // A mutable vault reference is not a value witness, and review must not expose
      // vault plaintext. Qualify this separately before supporting reviewed secrets.
      if (request.value !== undefined && this.secretManager.isReference(request.value))
        throw new ServiceError(
          'POLICY_DENIED',
          'Operator-reviewed vault references are not supported'
        );
      // TD-BROWSER-16 phase 5: reviewed act approvals carry their kind, so
      // the operator surface tells an act.reviewed decision from a plain act
      // token, and the token fingerprint covers the kind — one can never be
      // replayed as the other.
      const reviewedRequest = reviewedForm(approvalRequest);
      this.assertReviewDisclosureSafe(reviewedRequest);
      const required = async (): Promise<never> => {
        const token = await this.approvalGate.generateReviewedApproval(reviewedRequest, context);
        this.authority.assert(sessionId);
        if (span)
          this.tracer?.addEvent(span, 'approval.required', {
            effect: risk,
            ref,
            review: 'operator',
          });
        throw new ServiceError(
          'APPROVAL_REQUIRED',
          'Action requires an explicit operator decision.',
          false,
          { tokenId: token.tokenId, effect: risk, ref, review: 'operator' }
        );
      };
      const tokenId = request.approvalToken;
      if (
        tokenId === undefined ||
        !(await this.approvalGate.validateReviewedApproval(tokenId, reviewedRequest, context))
      )
        return required();
      return {
        revalidate: async () => {
          if (
            !(await this.approvalGate.validateReviewedApproval(tokenId, reviewedRequest, context))
          )
            await required();
        },
        commit: async () => {
          if (!(await this.approvalGate.consumeReviewedApproval(tokenId, reviewedRequest, context)))
            await required();
          this.authority.assert(sessionId);
          if (span)
            this.tracer?.addEvent(span, 'approval.granted', {
              effect: risk,
              ref,
              review: 'operator',
            });
        },
      };
    }

    if (this.grants) {
      // Found only when the action runs, so the human would approve something nobody has seen.
      if (request.target !== undefined && element === undefined)
        throw new ServiceError(
          'INVALID_REQUEST',
          'This action needs the operator to approve it, so it must name an element they can be shown: observe the page and send its ref.',
          false,
          { effect: risk }
        );
      const grant = grantFor(this.grants, approvalRequest);
      // Only the sign-in makes this ask. What a policy holds back is asked for one by one, and so
      // is a control that turned out not to be a plain one. That answer then goes first.
      const plain = marked && risk === 'unknown' && allowed && !limits.askAlone;
      if (plain && !grant.given() && this.isOrdinaryHere(sessionId, request, element, currentUrl)) {
        const answered = this.asOperator(sessionId, currentUrl);
        answered?.check();
        limits.exactTarget ??= this.exactness(sessionId, request.action, currentUrl, element);
        return {
          revalidate: async () => answered?.check(),
          commit: async () => void answered?.use(),
        };
      }
      // Before any marker is written: an action nobody approved leaves no trace of a start.
      grant.check();
      return {
        revalidate: async () => grant.check(),
        commit: async () => {
          grant.use();
          if (span)
            this.tracer?.addEvent(span, 'approval.granted', {
              effect: risk,
              ref,
              review: 'operator',
            });
        },
      };
    }

    // Invalid, expired, burned or mismatched token: a fresh denial with a new token.
    const required = async (): Promise<never> => {
      const token = await this.approvalGate.generateApprovalToken(approvalRequest);
      if (span) {
        this.tracer?.addEvent(span, 'approval.required', { effect: risk, ref });
      }
      throw new ServiceError(
        'APPROVAL_REQUIRED',
        `Action targets an element classified '${risk}' and needs an approval token.`,
        false,
        { tokenId: token.tokenId, effect: risk, ref }
      );
    };
    const tokenId = request.approvalToken;
    if (
      tokenId === undefined ||
      !(await this.approvalGate.validateApprovalToken(tokenId, approvalRequest))
    )
      return required();
    return {
      revalidate: async () => {
        if (!(await this.approvalGate.validateApprovalToken(tokenId, approvalRequest)))
          await required();
      },
      commit: async () => {
        if (!(await this.approvalGate.consumeApprovalToken(tokenId, approvalRequest)))
          await required();
        if (span) {
          this.tracer?.addEvent(span, 'approval.granted', { effect: risk, ref });
        }
      },
    };
  }

  private lastObservationOf(page: PageContext): PageState {
    // The executor needs an observation for fingerprint checks; a synthetic
    // empty one is safe because untargeted actions skip those checks and
    // targeted ones were gated above (which requires a real observation).
    return (
      (page.lastObservation && {
        sessionId: '',
        pageId: '',
        revision: page.lastObservation.revision,
        url: '',
        title: '',
        status: 'interactive' as const,
        elements: Array.from(page.lastObservation.byRef.values()),
        truncated: false,
        untrustedContent: true,
      }) ?? {
        sessionId: '',
        pageId: '',
        revision: page.revision,
        url: '',
        title: '',
        status: 'interactive' as const,
        elements: [],
        truncated: false,
        untrustedContent: true,
      }
    );
  }

  private hostnameOf(url: string): string {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  }

  /**
   * ADR-030: reduce a probe result through the session's secret registry.
   * Response bodies can echo request secrets (a CSRF token reflected in an
   * error message, a seeded cookie value); every published byte is redacted,
   * header names and values included. Redaction replaces each match with a
   * marker that can be LONGER than the secret it removed, so the public
   * bounds are reapplied after redaction ("reapply bounds after redaction"):
   * a bounded result can never publish past the contract's caps, and any
   * redaction-driven cut is disclosed through `truncated`.
   */
  private redactFetchResult(value: unknown, sessionId: string): unknown {
    if (value === null || typeof value !== 'object') return value;
    const result = value as {
      body?: unknown;
      headers?: Array<{ name: string; value: string }>;
      [key: string]: unknown;
    };
    const scrub = (text: string): string =>
      this.secretManager.redactUntrustedScoped(text, sessionId) as string;
    const redacted: {
      body?: unknown;
      headers?: Array<{ name: string; value: string }>;
      [key: string]: unknown;
    } = {
      ...result,
      ...(typeof result.body === 'string' ? { body: scrub(result.body) } : {}),
      ...(Array.isArray(result.headers)
        ? {
            // Header names can carry a secret too (a hostile endpoint echoing
            // a token-charset CSRF value as a name); scrub both sides.
            headers: result.headers.map((header) => ({
              name: scrub(header.name),
              value: scrub(header.value),
            })),
          }
        : {}),
    };
    if (
      typeof redacted.body !== 'string' ||
      !Array.isArray(redacted.headers) ||
      typeof redacted.status !== 'number' ||
      typeof redacted.bodyBytes !== 'number' ||
      (redacted.outcome !== 'terminal' &&
        redacted.outcome !== 'bodyless' &&
        redacted.outcome !== 'redirect')
    ) {
      return redacted;
    }
    return {
      ...redacted,
      ...boundFetchResult({
        status: redacted.status,
        outcome: redacted.outcome,
        headers: redacted.headers,
        body: redacted.body,
        bodyBytes: redacted.bodyBytes,
      }),
    };
  }

  /** Strip registered secret values from an error before it leaves the service. */
  private redactedError(
    error: ServiceError,
    sessionId?: string,
    captured?: (input: unknown, redactKeys?: boolean) => unknown
  ): ServiceError {
    return new ServiceError(
      error.code,
      captured
        ? (captured(error.message, false) as string)
        : sessionId === undefined
          ? this.secretManager.redact(error.message)
          : this.secretManager.redactScoped(error.message, sessionId),
      error.retryable,
      error.details !== undefined
        ? captured
          ? (captured(error.details) as Record<string, unknown>)
          : sessionId === undefined
            ? this.secretManager.redactUntrusted(error.details)
            : this.secretManager.redactUntrustedScoped(error.details, sessionId)
        : undefined
    );
  }

  private mapError(
    error: unknown,
    operation = 'act',
    sessionId?: string,
    captured?: (input: unknown, redactKeys?: boolean) => unknown
  ): ServiceError {
    if (error instanceof ServiceError) {
      return this.redactedError(error, sessionId, captured);
    }
    const quota = approvalQuotaError(error);
    if (quota !== undefined) return this.redactedError(quota, sessionId, captured);
    const failure = normalizeEngineError(error, operation);
    return this.redactedError(
      new ServiceError(failure.code, failure.message, failure.retryable, failure.details),
      sessionId,
      captured
    );
  }
}

/** Redact credentials from a URL before it enters an error payload. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return '<invalid url>';
  }
}

/** How far one allowed action may go. */
type ControlDecision = Pick<ActionDecision, 'risk' | 'decision'>;
/** What decides where nobody loaded a policy. */
function editionOfDependencies(deps: ServiceDependencies): PolicyEdition {
  const risk = new ActionRiskPolicy(deps.approvalPolicy);
  return {
    id: deps.policyVersion ?? 'legacy',
    version: deps.policyVersion,
    authorizer: deps.authorizer ?? new LegacyAuthorizer({ unknownRisk: risk.unknownRiskMode }),
    risk,
    extractMaxBytes: parseExtractMaxBytes(deps.extractMaxBytes ?? DEFAULT_EXTRACT_MAX_BYTES),
  };
}

const weightOf = ({ risk, decision }: ControlDecision, marked: boolean): number =>
  ['allow', 'required', 'deny'].indexOf(decision) * 2 +
  // The operator's sign-in makes a high risk ask, whatever a rule allows.
  (marked && isHighRiskEffect(risk) ? 1 : 0);
const reviewedForm = <T extends object>(asked: T): T & { kind: 'act.reviewed' } =>
  JSON.parse(canonicalJson({ ...asked, kind: 'act.reviewed' }));
const optionsOf = ({ values }: ServiceActRequest): RuledControl[] =>
  (values ?? []).map((name) => ({ role: 'option', name }));

type DispatchLimits = Pick<
  import('@agentbrowser/engine').EngineAction,
  'onOrigin' | 'exactTarget'
> & {
  /** The engine could not keep to the named control, for this reason. */
  askAlone?: boolean;
  refusal?: string;
};

/**
 * Projects the engine page into service space: normalized refs are translated
 * to engine refs on the way in, and action effects come back stamped with the
 * service's revision counter instead of the engine's.
 */
class RefTranslatingPage implements EnginePage {
  readonly id: string;

  constructor(
    private readonly inner: EnginePage,
    private readonly page: PageContext,
    private readonly coordinateBinding?: {
      prepared: import('@agentbrowser/engine').PreparedCoordinateAction;
      assertCurrent(): void;
      beforeDispatch(): Promise<void>;
    },
    private readonly fetchBinding?: {
      prepared: import('@agentbrowser/engine').PreparedCoordinateAction;
      assertCurrent(): void;
      beforeDispatch(): Promise<void>;
    },
    private readonly limits: DispatchLimits = {}
  ) {
    this.id = inner.id;
  }

  async resolve(target: { ref: string }) {
    const engineRef = this.page.lastObservation?.refMap.get(target.ref);
    if (engineRef === undefined) {
      throw new Error(`Element not found: ${target.ref}`);
    }
    return this.inner.resolve({ ref: engineRef });
  }

  async getTitle(): Promise<string | undefined> {
    return this.inner.getTitle?.();
  }

  async act(action: { type: string; target?: { ref: string }; [key: string]: unknown }) {
    const oldRevision = this.page.revision;
    const projected = {
      ...action,
      ...this.limits,
      ...(this.coordinateBinding
        ? {
            coordinateToken: this.coordinateBinding.prepared.token,
            coordinateAssertCurrent: this.coordinateBinding.assertCurrent,
            coordinateBeforeDispatch: this.coordinateBinding.beforeDispatch,
          }
        : {}),
      ...(this.fetchBinding
        ? {
            fetchToken: this.fetchBinding.prepared.token,
            fetchAssertCurrent: this.fetchBinding.assertCurrent,
            fetchBeforeDispatch: this.fetchBinding.beforeDispatch,
          }
        : {}),
    };
    if (action.target !== undefined) {
      const engineRef = this.page.lastObservation?.refMap.get(action.target.ref);
      if (engineRef !== undefined) {
        projected.target = { ref: engineRef };
      }
    }
    const effect = await this.inner.act(projected);
    // Navigate is handled by navigate(); dialog actions, hover and the
    // wait action are non-mutating. Everything else advances the service
    // revision.
    const nonMutating =
      action.type === 'navigate' ||
      action.type === 'hover' ||
      action.type === 'wait' ||
      // A probe does not touch the document; the page revision stands.
      action.type === 'fetch' ||
      action.type === 'acceptDialog' ||
      action.type === 'dismissDialog';
    const newRevision = nonMutating ? this.page.revision : this.page.revision + 1;
    return { ...effect, oldRevision, newRevision };
  }

  async navigate(request: { url: string; waitUntil?: string }) {
    return this.inner.navigate(request as never);
  }

  async observe(request: ObservationRequest) {
    return this.inner.observe(request);
  }

  async extract(request: never) {
    return this.inner.extract(request);
  }

  async screenshot(request: ScreenshotRequest) {
    return this.inner.screenshot(request);
  }

  async *events() {
    yield* this.inner.events();
  }

  async close() {
    await this.inner.close();
  }
}

// EngineSession is referenced through the coordinator's SessionContext.
export type { EngineSession };
