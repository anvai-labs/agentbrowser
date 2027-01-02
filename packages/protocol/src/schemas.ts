import { CoordinatePointSchema, ViewportCaptureSchema } from './coordinate.js';
import {
  FetchActionSchema,
  MAX_PROBE_BODY_BYTES,
  MAX_PROBE_HEADERS,
  MAX_PROBE_URL_LENGTH,
  PROBE_METHODS,
  ProbeHeaderSchema,
} from './page-fetch.js';
import { ScopeTraceModeSchema } from './scope-trace.js';
/**
 * JSON Schema definitions for AgentBrowser v1 API
 *
 * These schemas are the source of truth for API validation.
 * All types in this file should be kept in sync with types.ts
 */

import { type Static, type TSchema, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { ActionNavigationObservationSchema } from './action-navigation.js';
import { NavigationFailureReasonSchema, SCOPE_DENIAL_CODES } from './navigation-failure.js';
import {
  DELIVERED_ACTION_TYPES,
  DELIVERED_OBSERVATION_INCLUDES,
  DELIVERED_OBSERVATION_MODES,
  DELIVERED_PROJECTION_FIELDS,
  DELIVERED_WAIT_TYPES,
  REF_PATTERN,
} from './types.js';
import {
  UPLOAD_MIME_TYPE_MAX_LENGTH,
  UPLOAD_MIME_TYPE_PATTERN,
  UPLOAD_SHA256_PATTERN,
} from './upload.js';

// Re-export all types for convenience
export * from './types.js';

// ============================================================================
// Error Schemas
// ============================================================================

export const ErrorCodeEnum = Type.Union([
  Type.Literal('LOGIN_BROWSER_CLOSED'),
  Type.Literal('LOGIN_PROFILE_IN_USE'),
  Type.Literal('LOGIN_PROFILE_MODE'),
  Type.Literal('LOGIN_BROWSER_DISPLAY'),
  Type.Literal('LOGIN_BINARY_CHANGED'),
  Type.Literal('LOGIN_BINARY_DOWNGRADED'),
  Type.Literal('LOGIN_HOSTED_OR_MULTI_TENANT'),
  Type.Literal('HANDOFF_COOKIES_NOT_EXPORTABLE'),
  Type.Literal('RATE_LIMITED'),
  Type.Literal('SESSION_BUSY'),
  Type.Literal('CONTROL_REVOKED'),
  Type.Literal('CONTROL_REQUIRED'),
  Type.Literal('OPERATION_CONFLICT'),
  Type.Literal('INVALID_REQUEST'),
  Type.Literal('PROTOCOL_MISMATCH'),
  Type.Literal('INVALID_TENANT_ID'),
  Type.Literal('UNAUTHORIZED'),
  Type.Literal('FORBIDDEN'),
  Type.Literal('NOT_FOUND'),
  Type.Literal('POLICY_DENIED'),
  Type.Literal('APPROVAL_REQUIRED'),
  Type.Literal('SESSION_NOT_FOUND'),
  Type.Literal('SESSION_EXPIRED'),
  Type.Literal('PAGE_NOT_FOUND'),
  Type.Literal('STALE_TARGET'),
  Type.Literal('TARGET_NOT_FOUND'),
  Type.Literal('TARGET_AMBIGUOUS'),
  Type.Literal('TARGET_NOT_VISIBLE'),
  Type.Literal('TARGET_DISABLED'),
  Type.Literal('NAVIGATION_TIMEOUT'),
  Type.Literal('ACTION_TIMEOUT'),
  Type.Literal('VALUE_MISMATCH'),
  Type.Literal('PLAN_WAIT_TIMEOUT'),
  Type.Literal('ENGINE_UNSUPPORTED'),
  Type.Literal('ENGINE_CRASHED'),
  Type.Literal('DOWNLOAD_BLOCKED'),
  Type.Literal('QUOTA_EXCEEDED'),
  Type.Literal('OUTPUT_TRUNCATED'),
  Type.Literal('INTERNAL'),
]);

export const ApiErrorDetailSchema = Type.Object({
  code: ErrorCodeEnum,
  message: Type.String(),
  retryable: Type.Boolean(),
  action: Type.Optional(Type.String()),
  details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  traceId: Type.Optional(Type.String()),
});

export const ApiErrorSchema = Type.Object({
  error: ApiErrorDetailSchema,
});

// ============================================================================
// Core Type Schemas
// ============================================================================

export const ViewportSchema = Type.Object({
  width: Type.Number({ minimum: 1, maximum: 32768 }),
  height: Type.Number({ minimum: 1, maximum: 32768 }),
});

export const EngineTypeSchema = Type.Union([
  Type.Literal('playwright-chromium'),
  Type.Literal('auto'),
]);

export const ApprovalPolicySchema = Type.Object(
  {
    review: Type.Optional(Type.Literal('operator')),
    transactions: Type.Optional(
      Type.Union([Type.Literal('allow'), Type.Literal('deny'), Type.Literal('required')])
    ),
    externalMessages: Type.Optional(
      Type.Union([Type.Literal('allow'), Type.Literal('deny'), Type.Literal('required')])
    ),
  },
  { additionalProperties: false }
);

/**
 * A configured scope host: a hostname or ".suffix" in ASCII (punycode for IDNs), or a
 * bracketed IPv6 literal. No scheme, port or Unicode, any of which would bind no request host.
 */
export const SCOPE_HOST_PATTERN =
  '^(\\.?[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.?|\\[[0-9A-Fa-f:.]+\\])$';

export const ScopePathRuleSchema = Type.Object(
  {
    // Exact host or ".suffix" (subdomains only — the apex needs its own
    // exact entry, matching SessionHostRules semantics). Absent = the rule
    // binds every allowed host.
    hostSuffix: Type.Optional(
      Type.String({
        minLength: 2,
        // A hostname or ".suffix" in ASCII (punycode for IDNs), or a bracketed IPv6 literal: no
        // scheme, port or Unicode, any of which would bind no request host.
        pattern: SCOPE_HOST_PATTERN,
      })
    ),
    prefix: Type.String({ minLength: 1, pattern: '^/' }),
  },
  { additionalProperties: false }
);

export const ScopeIdentityBindingSchema = Type.Object(
  {
    header: Type.String({ minLength: 1 }),
    value: Type.String({ minLength: 1 }),
    allowedHosts: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  },
  { additionalProperties: false }
);

// T10 M5: research markers only; semantic checks also run in the service/policy.
export const ScopeRequestHeaderSchema = Type.Object(
  {
    header: Type.String({
      minLength: 3,
      maxLength: 64,
      pattern: '^[xX]-[A-Za-z0-9][A-Za-z0-9-]*$',
    }),
    value: Type.String({ minLength: 1, maxLength: 1024, pattern: '^[\\x20-\\x7e]+$' }),
    hostSuffix: Type.Optional(Type.String({ minLength: 2, pattern: SCOPE_HOST_PATTERN })),
  },
  { additionalProperties: false }
);

// T10 M3: the program an engagement runs under. Metadata only: reported in the
// scope status and the ledger, never used to widen or narrow traffic.
export const ScopeProgramSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 200 }),
    version: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    authorizedBy: Type.String({ minLength: 1, maxLength: 200 }),
    authorizedAt: Type.String({
      maxLength: 64,
      pattern: '^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?(Z|[+-]\\d{2}:?\\d{2})?)?$',
    }),
  },
  { additionalProperties: false }
);

// T7 slice 2: engagement scope (authorized security testing). Enforced
// per request and per redirect hop by EngagementScopePolicy over the
// session's base policy; restrict-only — the base always runs.
// P1-5 (ADR-028 resource class): `asset` = static delivery hosts (GET/HEAD,
// attributed static subresources); `resource` = functional dependency hosts the
// target's own flow calls (GET/HEAD/OPTIONS/POST, page-initiated fetch/XHR
// included). Both are disjoint from program hosts and never finding targets.
export const ScopeAssetHostSchema = Type.Object(
  {
    host: Type.String({ minLength: 1, maxLength: 253, pattern: SCOPE_HOST_PATTERN }),
    class: Type.Union([Type.Literal('asset'), Type.Literal('resource')]),
    category: Type.Optional(
      Type.Union([
        Type.Literal('asset'),
        Type.Literal('consent'),
        Type.Literal('captcha'),
        Type.Literal('sso'),
      ])
    ),
  },
  { additionalProperties: false }
);

// P1-6a (ADR-033): operator-configured auth-rotation advisory. Both patterns
// required, never inferred; without the field there is no detection. Syntax is
// the shared URL-pattern convention — glob (`*` within one path segment, `**`
// anything) or `/regex/flags` — matched against origin+path (query never
// reaches the matcher, spec 14.2).
export const ScopeAuthRotationSchema = Type.Object(
  {
    refreshUrlPattern: Type.String({ minLength: 1, maxLength: 512 }),
    identityUrlPattern: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false }
);

export const EngagementScopeSchema = Type.Object(
  {
    assetHosts: Type.Optional(Type.Array(ScopeAssetHostSchema, { minItems: 1, maxItems: 128 })),
    authRotation: Type.Optional(ScopeAuthRotationSchema),
    // Exhaustive when set: exact hosts and ".suffix" entries in scope.
    allowedHosts: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    pathRules: Type.Optional(Type.Array(ScopePathRuleSchema, { minItems: 1 })),
    allowedMethods: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    // Epoch ms; the scope is expired at or after this instant.
    expiresAt: Type.Optional(Type.Number({ minimum: 0 })),
    // Total choke-point requests in scope, redirect hops included.
    requestBudget: Type.Optional(Type.Number({ minimum: 1 })),
    identityBindings: Type.Optional(Type.Array(ScopeIdentityBindingSchema, { minItems: 1 })),
    requestHeaders: Type.Optional(
      Type.Array(ScopeRequestHeaderSchema, { minItems: 1, maxItems: 16 })
    ),
    // T10 M2: record this engagement in a hash-chained, metadata-only ledger. Needs the
    // operator's AGENTBROWSER_ENGAGEMENT_DIR; refused when unconfigured.
    ledger: Type.Optional(Type.Boolean()),
    // T10 M3: restrictive program fields. Each can only narrow the scope.
    excludeHosts: Type.Optional(
      Type.Array(Type.String({ minLength: 1, pattern: SCOPE_HOST_PATTERN }), { minItems: 1 })
    ),
    excludePaths: Type.Optional(Type.Array(ScopePathRuleSchema, { minItems: 1 })),
    allowedSchemes: Type.Optional(
      Type.Array(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9+.-]*$' }), { minItems: 1 })
    ),
    allowedPorts: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: 65535 }), { minItems: 1 })
    ),
    program: Type.Optional(ScopeProgramSchema),
    // T10 M3: at most `requests` per `perSeconds`; paced (waits for a slot), never denied.
    rateLimit: Type.Optional(
      Type.Object(
        {
          requests: Type.Integer({ minimum: 1, maximum: 10000 }),
          perSeconds: Type.Integer({ minimum: 1, maximum: 3600 }),
        },
        { additionalProperties: false }
      )
    ),
    // A scope may only narrow: a field this server cannot enforce is refused (400), never
    // ignored — an ignored exclusion would silently widen the engagement.
  },
  { additionalProperties: false }
);

// T10 M2: the scope in effect for a session (GET /v1/sessions/{id}/scope).
// Identity bindings report header and hosts only: the marker value is the
// credential the binding protects and is never returned.
export const EngagementScopeStatusSchema = Type.Object(
  {
    revision: Type.Optional(Type.Integer({ minimum: 0 })),
    requestHeaders: Type.Optional(
      Type.Array(
        Type.Object(
          {
            header: Type.String(),
            hostSuffix: Type.Optional(Type.String()),
            valueSha256: Type.String(),
          },
          { additionalProperties: false }
        )
      )
    ),
    allowedHosts: Type.Array(Type.String()),
    assetHosts: Type.Optional(Type.Array(ScopeAssetHostSchema)),
    pathRules: Type.Array(ScopePathRuleSchema),
    allowedMethods: Type.Optional(Type.Array(Type.String())),
    identityBindings: Type.Array(
      Type.Object(
        { header: Type.String(), allowedHosts: Type.Array(Type.String()) },
        { additionalProperties: false }
      )
    ),
    expiresAt: Type.Optional(Type.Number()),
    expired: Type.Boolean(),
    budget: Type.Optional(
      Type.Object(
        {
          limit: Type.Integer({ minimum: 0 }),
          spent: Type.Integer({ minimum: 0 }),
          remaining: Type.Integer({ minimum: 0 }),
        },
        { additionalProperties: false }
      )
    ),
    // Denials on the wire and in the navigation preflight, by sub-code.
    denials: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
    // P1-6a (ADR-033): present only when the scope configures rotation
    // detection; `suspected` sticks once the advisory fires (until reseed).
    authRotation: Type.Optional(
      Type.Object(
        {
          refreshUrlPattern: Type.String(),
          identityUrlPattern: Type.String(),
          suspected: Type.Boolean(),
        },
        { additionalProperties: false }
      )
    ),
    // T10 M2: why all traffic stopped (ledger full or failed, session closing).
    stopped: Type.Optional(Type.String()),
    // T10 M3: present only when set on the scope.
    excludeHosts: Type.Optional(Type.Array(Type.String())),
    excludePaths: Type.Optional(Type.Array(ScopePathRuleSchema)),
    allowedSchemes: Type.Optional(Type.Array(Type.String())),
    allowedPorts: Type.Optional(Type.Array(Type.Integer())),
    program: Type.Optional(ScopeProgramSchema),
    rateLimit: Type.Optional(
      Type.Object(
        {
          requests: Type.Integer({ minimum: 1 }),
          perSeconds: Type.Integer({ minimum: 1 }),
          paced: Type.Integer({ minimum: 0 }),
        },
        { additionalProperties: false }
      )
    ),
  },
  { additionalProperties: false }
);

// T10 M2: dry-run verdict of the scope rules (no budget spent, no denial counted).
export const ScopeCheckResultSchema = Type.Union([
  Type.Object({ allowed: Type.Literal(true) }, { additionalProperties: false }),
  Type.Object(
    { allowed: Type.Literal(false), scope: Type.String() },
    { additionalProperties: false }
  ),
]);

/** T10 M2: the scope status and dry-run verdict, derived from the schemas (ADR-015). */
export type EngagementScopeStatus = Static<typeof EngagementScopeStatusSchema>;
export type ScopeCheckResult = Static<typeof ScopeCheckResultSchema>;

export const SessionPolicySchema = Type.Object(
  {
    // Optional since Phase 3: requiring allowedHosts meant a policy object
    // carrying ONLY blockedHosts (or only download rules) could not be
    // expressed - every restrict-only combination is legitimate.
    allowedHosts: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    blockedHosts: Type.Optional(Type.Array(Type.String())),
    allowDownloads: Type.Optional(Type.Boolean()),
    maxDownloadBytes: Type.Optional(Type.Number({ minimum: 0 })),
    approval: Type.Optional(ApprovalPolicySchema),
    // ADR-019: off by default. Explicit per-session acceptance that service
    // workers bypass this session's egress choke point (Playwright cannot
    // route service-worker-originated requests), needed by destinations whose
    // anti-fraud tooling keys off service-worker presence.
    allowServiceWorkers: Type.Optional(Type.Boolean()),
    // T7 slice 2a: engagement scope (hosts/paths/methods/identities/time/
    // budget) enforced on top of every other layer of the session's policy
    // chain.
    scope: Type.Optional(EngagementScopeSchema),
    // Restrict-only: an unknown policy field is refused (400), never ignored.
  },
  { additionalProperties: false }
);

export const SessionCookieSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  value: Type.String(),
  domain: Type.String({ minLength: 1 }),
  path: Type.String(),
  expires: Type.Optional(Type.Number()),
  httpOnly: Type.Optional(Type.Boolean()),
  secure: Type.Optional(Type.Boolean()),
  sameSite: Type.Optional(
    Type.Union([Type.Literal('Strict'), Type.Literal('Lax'), Type.Literal('None')])
  ),
});

export const SessionRequestSchema = Type.Object(
  {
    mode: Type.Optional(Type.Literal('bounty')),
    trace: Type.Optional(ScopeTraceModeSchema),
    cdpAttach: Type.Optional(Type.Boolean()),
    controlMode: Type.Optional(Type.Literal('delegated')),
    tenantId: Type.Optional(Type.String({ minLength: 1 })),
    // Known engine names plus any registered engine name (TD-BROWSER-7
    // registry routes arbitrary names; unknown names fail at the service).
    engine: Type.Optional(Type.Union([EngineTypeSchema, Type.String({ minLength: 1 })])),
    ttlMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 86400000 })),
    idleTimeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 3600000 })),
    viewport: Type.Optional(ViewportSchema),
    locale: Type.Optional(Type.String({ pattern: '^[a-z]{2}-[A-Z]{2}$' })),
    timezoneId: Type.Optional(Type.String()),
    headless: Type.Optional(Type.Boolean()),
    userAgent: Type.Optional(
      Type.String({ minLength: 1, maxLength: 512, pattern: '^[\\x20-\\x7e]+$' })
    ),
    cookies: Type.Optional(Type.Array(SessionCookieSchema)),
    policy: Type.Optional(SessionPolicySchema),
    snapshotTimeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 30000 })),
    // Strict: an unknown or misplaced key (a policy field outside `policy`) is refused,
    // never passed through unvalidated or ignored.
  },
  { additionalProperties: false }
);

/** T10 B3: bounded actual-destination denial summary. */
export const ScopeDeniedSummarySchema = Type.Object(
  {
    hosts: Type.Array(
      Type.Object(
        {
          hostname: Type.String(),
          count: Type.Integer({ minimum: 0 }),
          codes: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
          resourceTypes: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
        },
        { additionalProperties: false }
      ),
      { maxItems: 256 }
    ),
    truncated: Type.Boolean(),
  },
  { additionalProperties: false }
);
export type ScopeDeniedSummary = Static<typeof ScopeDeniedSummarySchema>;

/** ADR-028: program targets and all other scope fields are immutable. */
export const ScopeAssetAmendmentSchema = Type.Object(
  {
    expectedRevision: Type.Integer({ minimum: 0 }),
    assetHosts: Type.Array(ScopeAssetHostSchema, { minItems: 1, maxItems: 128 }),
  },
  { additionalProperties: false }
);
export type ScopeAssetAmendment = Static<typeof ScopeAssetAmendmentSchema>;

/**
 * ADR-033 live reseed: the operator-authenticated renewal request. Cookie
 * values ride only the human-operator route (operator key); there is no agent
 * surface. The digest the ledger records is computed server-side over the
 * canonical cookie set. Scope accounting (budget, pacing, expiry, exclusions)
 * is never part of the request — renewal is not a fresh grant.
 */
export const SessionReseedRequestSchema = Type.Object(
  {
    /** Re-read the scope before deciding; recorded in the authorization ledger entry. */
    expectedRevision: Type.Integer({ minimum: 0 }),
    /** Bounded wait for network quiescence before the cookie write; refuse otherwise. */
    quiescenceTimeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 30000 })),
    cookies: Type.Array(SessionCookieSchema, { minItems: 1, maxItems: 1000 }),
  },
  { additionalProperties: false }
);
export type SessionReseedRequest = Static<typeof SessionReseedRequestSchema>;

/** What one completed reseed reports: facts only, never values. */
export const SessionReseedResultSchema = Type.Object(
  {
    seedSha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    cookies: Type.Integer({ minimum: 1, maximum: 1000 }),
    domains: Type.Array(Type.String(), { maxItems: 100 }),
    invalidated: Type.Object(
      { approvals: Type.Integer({ minimum: 0 }), lease: Type.Boolean() },
      { additionalProperties: false }
    ),
    /** The rotation advisory after the reseed: false once it re-arms. */
    authRotationSuspected: Type.Boolean(),
  },
  { additionalProperties: false }
);
export type SessionReseedResult = Static<typeof SessionReseedResultSchema>;

/** ADR-027: authenticated operator input; raw browser state is never a wire field. */
export const EvidencePassRequestSchema = Type.Object(
  {
    trace: Type.Optional(ScopeTraceModeSchema),
    scope: EngagementScopeSchema,
    tenantId: Type.Optional(Type.String({ minLength: 1 })),
    origins: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { minItems: 1, maxItems: 16 })
    ),
    headless: Type.Optional(Type.Boolean()),
    userAgent: Type.Optional(
      Type.String({ minLength: 1, maxLength: 512, pattern: '^[\\x20-\\x7e]+$' })
    ),
    ttlMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 86400000 })),
    idleTimeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 3600000 })),
  },
  { additionalProperties: false }
);
export type EvidencePassRequest = Static<typeof EvidencePassRequestSchema>;

/**
 * TD-BROWSER-16 phase 6 (ADR-025 §3): the cookie-handoff request. Domains are
 * exact registrable-or-below hosts (validated against the phase-3 matcher at
 * the service, not here — pattern checks alone would mislead); the approval
 * token comes from the human operator's decision on the cookie.handoff kind.
 */
export const CookieHandoffRequestSchema = Type.Object(
  {
    domains: Type.Array(Type.String({ minLength: 1, maxLength: 253 }), {
      minItems: 1,
      maxItems: 16,
    }),
    approvalToken: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false }
);

// ============================================================================
// Engine Capability Schemas
// ============================================================================

export const ObservationModeSchema = Type.Union([
  Type.Literal('interactive'),
  Type.Literal('content'),
  Type.Literal('accessibility'),
  Type.Literal('compact_dom'),
  Type.Literal('visual'),
]);

/** The ActionType literal tuple, derived from the schema (never hand-listed). */
export const ACTION_TYPE_LITERALS = [
  'clickAt',
  'uploadAt',
  'navigate',
  'click',
  'dblclick',
  'hover',
  'fill',
  'type',
  'typeText',
  'clear',
  'press',
  'select',
  'check',
  'uncheck',
  'scroll',
  'wait',
  'fetch',
  'upload',
  'download',
  'goBack',
  'goForward',
  'reload',
  'dismissDialog',
  'acceptDialog',
] as const;

export const ActionTypeSchema = Type.Union(
  ACTION_TYPE_LITERALS.map((literal) => Type.Literal(literal))
);

export const EngineCapabilitiesSchema = Type.Object({
  coordinateInput: Type.Optional(Type.Boolean()),
  /** ADR-030: scoped origin-context API probes (prepareFetch + fetch action). */
  pageFetch: Type.Optional(Type.Boolean()),
  /** Can make sure that an action works the named control and no other. */
  exactTarget: Type.Optional(Type.Boolean()),
  supportsScreenshots: Type.Boolean(),
  supportsPdf: Type.Boolean(),
  supportsDownloads: Type.Boolean(),
  supportsUploads: Type.Boolean(),
  supportsJavascript: Type.Boolean(),
  supportsWebgl: Type.Boolean(),
  supportsVideo: Type.Boolean(),
  supportsPersistentStorage: Type.Boolean(),
  supportsAccessibilityTree: Type.Boolean(),
  supportsCdp: Type.Boolean(),
  supportsCdpAttach: Type.Optional(Type.Boolean()),
  requestRecording: Type.Optional(Type.Boolean()),
  assetRequestClassification: Type.Optional(Type.Boolean()),
  /** ADR-035: can send all traffic of a session through a proxy. */
  egressProxy: Type.Optional(Type.Boolean()),
  requestHeaderInjection: Type.Optional(Type.Boolean()),
  userAgentOverride: Type.Optional(Type.Boolean()),
  supportedObservationModes: Type.Array(ObservationModeSchema, { minItems: 1 }),
  supportedActionTypes: Type.Array(ActionTypeSchema, { minItems: 1 }),
});

export const EngineInfoSchema = Type.Object({
  name: Type.String(),
  version: Type.String(),
  // Session responses carry the engine identity only; read capabilities from GET /v1/engine.
  // (Documented as required until 2026-10-15, but no session response ever included it.)
  capabilities: Type.Optional(EngineCapabilitiesSchema),
});

// ============================================================================
// Response Schemas
// ============================================================================

export const EgressEnforcementSchema = Type.Union(
  [
    Type.Literal('none'),
    Type.Literal('preflight'),
    Type.Literal('routed'),
    Type.Literal('gateway'),
    Type.Literal('gateway+routed'),
  ],
  {
    description:
      'Where the network policy is enforced: nowhere, only for addresses the agent opens, for requests inside the browser, for connections outside of it, or for both.',
  }
);

export const SessionResponseSchema = Type.Object({
  trace: Type.Optional(ScopeTraceModeSchema),
  traceDropped: Type.Optional(Type.Integer({ minimum: 0 })),
  policyVersion: Type.Optional(Type.String()),
  policyChain: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Every policy document that the session has to satisfy: the one it began with, and each one loaded since.',
    })
  ),
  egressEnforcement: Type.Optional(EgressEnforcementSchema),
  warnings: Type.Optional(Type.Array(Type.String())),
  sessionId: Type.String({ pattern: '^ses_[a-zA-Z0-9_]+$' }),
  engine: EngineInfoSchema,
  createdAt: Type.String(),
  ttlMs: Type.Number({ minimum: 0 }),
  idleTimeoutMs: Type.Number({ minimum: 0 }),
});

// ============================================================================
// Page State Schemas
// ============================================================================

export const ActionEffectSchema = Type.Union([
  Type.Literal('read'),
  Type.Literal('write-local'),
  Type.Literal('external-message'),
  Type.Literal('transaction'),
  Type.Literal('account-security'),
  Type.Literal('destructive'),
]);

export const PageStatusSchema = Type.Union([
  Type.Literal('loading'),
  Type.Literal('interactive'),
  Type.Literal('complete'),
]);

export const PageElementSchema = Type.Object({
  ref: Type.String({ pattern: REF_PATTERN.source }),
  role: Type.String(),
  name: Type.Optional(Type.String()),
  value: Type.Optional(Type.String()),
  /**
   * True when this element's value, if any, is withheld: the element is
   * classified sensitive (password/hidden input, credential autocomplete
   * semantics, or an explicit sensitive fill), or its type could not be
   * established at the DOM-binding boundary (unbound element, dead frame
   * context) and the value failed closed. Absent value + valueRedacted:true
   * means "withheld", not "empty".
   */
  valueRedacted: Type.Optional(Type.Boolean()),
  required: Type.Optional(Type.Boolean()),
  visible: Type.Boolean(),
  enabled: Type.Boolean(),
  focused: Type.Optional(Type.Boolean()),
  risk: Type.Optional(ActionEffectSchema),
  href: Type.Optional(Type.String()),
  hrefTruncated: Type.Optional(Type.Boolean()),
  attributes: Type.Optional(Type.Record(Type.String(), Type.String())),
  checked: Type.Optional(Type.Boolean()),
  /** Disclosure state: role html-summary reports whether its details is open (HTML-AAM). */
  expanded: Type.Optional(Type.Boolean()),
  depth: Type.Optional(Type.Integer({ minimum: 0 })),
  block: Type.Optional(Type.Integer({ minimum: 0 })),
  minted: Type.Optional(Type.Boolean()),
  nameTruncated: Type.Optional(Type.Boolean()),
  context: Type.Optional(Type.String({ maxLength: 300 })),
});

export const OverlayBlockerSchema = Type.Object({
  tag: Type.String(),
  role: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  covers: Type.Integer({ minimum: 1 }),
});

export const ElementChangeSchema = Type.Object({
  ref: Type.String(),
  change: Type.Union([Type.Literal('added'), Type.Literal('removed'), Type.Literal('modified')]),
  properties: Type.Record(
    Type.String(),
    Type.Object({
      old: Type.Unknown(),
      new: Type.Unknown(),
    })
  ),
});

export const ContinuationCursorSchema = Type.Object({
  nextOrdinal: Type.Integer({ minimum: 0 }),
  remaining: Type.Integer({ minimum: 0 }),
});

/** Echo of an applied compact projection: filters plus matched/total counts. */
export const ProjectionEchoSchema = Type.Object({
  roles: Type.Optional(Type.Array(Type.String({ maxLength: 100 }), { maxItems: 32 })),
  name: Type.Optional(Type.String({ maxLength: 200 })),
  text: Type.Optional(Type.String({ maxLength: 200 })),
  scopeRef: Type.Optional(Type.String({ pattern: REF_PATTERN.source })),
  matched: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
});

export const FrameCoverageSchema = Type.Object({
  frame: Type.String({ maxLength: 512 }),
  status: Type.Union([
    Type.Literal('timeout'),
    Type.Literal('unavailable'),
    Type.Literal('depth_exceeded'),
    Type.Literal('budget_exceeded'),
    Type.Literal('loading'),
  ]),
  reason: Type.Optional(Type.String({ maxLength: 256 })),
});

export const PageStateSchema = Type.Object({
  interactionHint: Type.Optional(Type.String({ maxLength: 256 })),
  sessionId: Type.String(),
  pageId: Type.String(),
  revision: Type.Integer({ minimum: 1 }),
  url: Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9+.-]*:' }),
  title: Type.String(),
  status: PageStatusSchema,
  focusedRef: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  elements: Type.Array(PageElementSchema),
  text: Type.Optional(Type.Array(Type.String())),
  changes: Type.Optional(Type.Array(ElementChangeSchema)),
  overlays: Type.Optional(Type.Array(OverlayBlockerSchema)),
  truncated: Type.Boolean(),
  untrustedContent: Type.Boolean(),
  continuation: Type.Optional(ContinuationCursorSchema),
  projection: Type.Optional(ProjectionEchoSchema),
  frameCoverage: Type.Optional(Type.Array(FrameCoverageSchema)),
  degraded: Type.Optional(Type.Boolean()),
  degradedReason: Type.Optional(
    Type.Union([
      Type.Literal('aria-snapshot-timeout'),
      Type.Literal('dom-semantic-subset'),
      Type.Literal('empty-snapshot-nonempty-dom'),
      Type.Literal('nested_content_unobservable'),
    ])
  ),
});

// ============================================================================
// Action Schemas
// ============================================================================

/**
 * Element target forms (TD-BROWSER-18 gap 6). The ref form addresses an
 * observed element; the nearText form is the geometric escape hatch for
 * controls with no accessible name — resolve at act time to the interactive
 * element nearest visible text containing the needle. Exactly one form
 * carries a payload; `additionalProperties: false` keeps the branches
 * mutually exclusive on the wire.
 */
export const RefTargetSchema = Type.Object(
  {
    ref: Type.String({ pattern: REF_PATTERN.source, description: 'Element ref (ADR-004)' }),
  },
  { additionalProperties: false }
);

export const NearTextTargetSchema = Type.Object(
  {
    nearText: Type.String({
      minLength: 1,
      maxLength: 200,
      description:
        'Case-insensitive visible-text needle; resolves at act time to the nearest interactive element. Main frame only: text inside child frames is not probed.',
    }),
    row: Type.Optional(
      Type.Boolean({
        description:
          "Restrict candidates to the needle text's visual row and prefer the trailing element (settings-row actions).",
      })
    ),
  },
  { additionalProperties: false }
);

export const ElementTargetSchema = Type.Union([RefTargetSchema, NearTextTargetSchema], {
  description:
    'A ref target ({ ref }) or a geometric near-text target ({ nearText, row? }). Exactly one form.',
});

export const NavigateActionSchema = Type.Object({
  type: Type.Literal('navigate'),
  url: Type.String({ pattern: '^https?://[\\w\\-]+(\\.[\\w\\-]+)+\\S*$' }),
  waitUntil: Type.Optional(
    Type.Union([
      Type.Literal('load'),
      Type.Literal('domcontentloaded'),
      Type.Literal('networkidle'),
    ])
  ),
});

export const ClickActionSchema = Type.Object({
  type: Type.Literal('click'),
  target: ElementTargetSchema,
  button: Type.Optional(
    Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')])
  ),
  clickCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
  modifiers: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal('Alt'),
        Type.Literal('Control'),
        Type.Literal('Meta'),
        Type.Literal('Shift'),
      ])
    )
  ),
});

export const FillActionSchema = Type.Object({
  type: Type.Literal('fill'),
  target: ElementTargetSchema,
  value: Type.String(),
  sensitive: Type.Optional(Type.Boolean()),
  expectValue: Type.Optional(Type.String()),
});

export const TypeTextActionSchema = Type.Object({
  type: Type.Literal('typeText'),
  target: Type.Optional(ElementTargetSchema),
  // Bounded: typing duration scales per character, so an unbounded value
  // would let one action hold the page's action path for minutes.
  value: Type.String({ minLength: 1, maxLength: 5000 }),
  delay: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
});

export const SelectActionSchema = Type.Object({
  type: Type.Literal('select'),
  target: ElementTargetSchema,
  // Bounded like an act batch (MAX_BATCH_STEPS in wire-action.ts): each value
  // drives an open→pick round-trip on custom comboboxes, so an unbounded list
  // would hold the page's action path open indefinitely.
  values: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }),
});

const uploadIntegrityProperties = {
  sha256: Type.Optional(
    Type.String({
      pattern: UPLOAD_SHA256_PATTERN,
      description:
        'Opt-in integrity check of exactly one service-host regular file, at most 16 MiB; the verified bytes are uploaded.',
    })
  ),
  mimeType: Type.Optional(
    Type.String({
      pattern: UPLOAD_MIME_TYPE_PATTERN,
      maxLength: UPLOAD_MIME_TYPE_MAX_LENGTH,
      description:
        'Upload metadata only; requires sha256. Defaults to application/octet-stream; does not validate content type.',
    })
  ),
};

export const UploadActionSchema = Type.Object({
  type: Type.Literal('upload'),
  // Optional: file inputs are hidden by design and get no ref from observe.
  // Without a target the engine requires exactly one file input on the page.
  target: Type.Optional(ElementTargetSchema),
  paths: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  ...uploadIntegrityProperties,
});

export const ScrollActionSchema = Type.Object({
  type: Type.Literal('scroll'),
  target: Type.Optional(ElementTargetSchema),
  deltaX: Type.Optional(Type.Integer()),
  deltaY: Type.Optional(Type.Integer()),
  direction: Type.Optional(
    Type.Union([
      Type.Literal('up'),
      Type.Literal('down'),
      Type.Literal('left'),
      Type.Literal('right'),
    ])
  ),
  amount: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const PressActionSchema = Type.Object({
  type: Type.Literal('press'),
  target: Type.Optional(ElementTargetSchema),
  key: Type.String(),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
});

export const WaitTypeSchema = Type.Union([
  Type.Literal('domcontentloaded'),
  Type.Literal('load'),
  Type.Literal('networkidle'),
  Type.Literal('selector'),
  Type.Literal('url'),
  Type.Literal('text'),
  Type.Literal('function'),
  Type.Literal('settled'),
  Type.Literal('urlPattern'),
  Type.Literal('selectorVisible'),
  Type.Literal('minElements'),
]);

export const WaitConditionSchema = Type.Object({
  until: WaitTypeSchema,
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
  pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  selector: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
});

/**
 * A plan step on the WIRE (the flat /plan vocabulary, distinct from the
 * nested SupportedAction the service constructs per step). Constrains but
 * does not strip unknown keys (the validateSessionRequest contract): the
 * point is to reject garbage before it reaches executePlan - notably a
 * non-integer or out-of-range waitMs, which used to poison waitForLabel's
 * deadline arithmetic into a never-exiting poll loop.
 */
/** Shared readiness vocabulary, including condition-specific required fields. */
const waitProperties = {
  timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
  pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  selector: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
};
export const DeliveredWaitConditionSchema = Type.Union(
  [
    Type.Object(
      {
        ...waitProperties,
        until: Type.Union(
          DELIVERED_WAIT_TYPES.filter(
            (until) =>
              until !== 'urlPattern' && until !== 'selectorVisible' && until !== 'minElements'
          ).map((until) => Type.Literal(until))
        ),
      },
      { additionalProperties: false }
    ),
    Type.Object(
      {
        ...waitProperties,
        until: Type.Literal('urlPattern'),
        pattern: Type.String({ minLength: 1, maxLength: 512 }),
      },
      { additionalProperties: false }
    ),
    Type.Object(
      {
        ...waitProperties,
        until: Type.Literal('selectorVisible'),
        selector: Type.String({ minLength: 1, maxLength: 500 }),
      },
      { additionalProperties: false }
    ),
    Type.Object(
      {
        ...waitProperties,
        until: Type.Literal('minElements'),
        count: Type.Integer({ minimum: 1, maximum: 10000 }),
      },
      { additionalProperties: false }
    ),
  ],
  {
    description:
      'Readiness wait before capture. urlPattern requires pattern (glob or /regex/flags), selectorVisible requires selector, and minElements requires count. timeoutMs defaults to 5000; zero uses a 1ms deadline.',
  }
);

export const PlanStepSchema = Type.Object({
  at: Type.Optional(CoordinatePointSchema),
  action: Type.Union(DELIVERED_ACTION_TYPES.map((literal) => Type.Literal(literal))),
  target: Type.Optional(ElementTargetSchema),
  value: Type.Optional(Type.String()),
  // `values` only select carries; bounded like MAX_BATCH_STEPS because each
  // value drives an open→pick round-trip on custom comboboxes.
  values: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 20 })),
  paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  ...uploadIntegrityProperties,
  deltaX: Type.Optional(Type.Number()),
  deltaY: Type.Optional(Type.Number()),
  key: Type.Optional(Type.String()),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  delay: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
  direction: Type.Optional(
    Type.Union([
      Type.Literal('up'),
      Type.Literal('down'),
      Type.Literal('left'),
      Type.Literal('right'),
    ])
  ),
  amount: Type.Optional(Type.Number()),
  /** ADR-030 fetch probe: validated as a unit by parseFetchAction at the seams. */
  method: Type.Optional(Type.Union(PROBE_METHODS.map((literal) => Type.Literal(literal)))),
  url: Type.Optional(Type.String({ minLength: 8, maxLength: MAX_PROBE_URL_LENGTH })),
  headers: Type.Optional(
    Type.Array(ProbeHeaderSchema, { minItems: 1, maxItems: MAX_PROBE_HEADERS })
  ),
  body: Type.Optional(Type.String({ maxLength: MAX_PROBE_BODY_BYTES })),
  observe: Type.Optional(Type.Union([Type.Literal('after'), Type.Literal('none')])),
  expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  approvalToken: Type.Optional(Type.String()),
  promptText: Type.Optional(Type.String()),
  wait: Type.Optional(DeliveredWaitConditionSchema),
  condition: Type.Optional(DeliveredWaitConditionSchema),
  /** Verify a native field after one fill; never retry or echo the value. */
  expectValue: Type.Optional(Type.String()),
  /** TD-BROWSER-8 Phase 2: pre-step label wait. */
  waitForLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  /** Bounded hard (100-60000): garbage here wedged the poll loop pre-v1.8.2. */
  waitMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 60000 })),
  /** F2: opt-in healing for replaced controls (never on by default). */
  remap: Type.Optional(Type.Boolean()),
});

/** Shared transport fields; decodeWireAction additionally enforces each action branch. */
export const WireActionEnvelopeSchema = Type.Omit(PlanStepSchema, ['waitForLabel', 'waitMs']);

export const WaitActionSchema = Type.Object({
  type: Type.Literal('wait'),
  condition: WaitConditionSchema,
});

export const HoverActionSchema = Type.Object({
  type: Type.Literal('hover'),
  target: ElementTargetSchema,
});

export const DblClickActionSchema = Type.Object({
  type: Type.Literal('dblclick'),
  target: ElementTargetSchema,
});

export const ClearActionSchema = Type.Object({
  type: Type.Literal('clear'),
  target: ElementTargetSchema,
});

export const CheckActionSchema = Type.Object({
  type: Type.Literal('check'),
  target: ElementTargetSchema,
});

export const UncheckActionSchema = Type.Object({
  type: Type.Literal('uncheck'),
  target: ElementTargetSchema,
});

export const GoBackActionSchema = Type.Object({
  type: Type.Literal('goBack'),
});

export const GoForwardActionSchema = Type.Object({
  type: Type.Literal('goForward'),
});

export const ReloadActionSchema = Type.Object({
  type: Type.Literal('reload'),
});

export const AcceptDialogActionSchema = Type.Object({
  type: Type.Literal('acceptDialog'),
  promptText: Type.Optional(Type.String()),
});

export const DismissDialogActionSchema = Type.Object({
  type: Type.Literal('dismissDialog'),
});

// ADR-015: this union MUST mirror the TS SupportedAction union exactly -
// a runtime drift-coverage test asserts the two sets are equal (they had
// drifted: dialogs existed only in the TS union, navigate/wait only here).
export const CoordinateClickActionSchema = Type.Object(
  { type: Type.Literal('clickAt'), at: CoordinatePointSchema },
  { additionalProperties: false }
);
export const CoordinateUploadActionSchema = Type.Object(
  {
    type: Type.Literal('uploadAt'),
    at: CoordinatePointSchema,
    paths: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 1 }),
    sha256: Type.String({ pattern: UPLOAD_SHA256_PATTERN }),
    mimeType: Type.Optional(
      Type.String({ pattern: UPLOAD_MIME_TYPE_PATTERN, maxLength: UPLOAD_MIME_TYPE_MAX_LENGTH })
    ),
  },
  { additionalProperties: false }
);
export const ActionSchema = Type.Union([
  CoordinateClickActionSchema,
  CoordinateUploadActionSchema,
  NavigateActionSchema,
  ClickActionSchema,
  DblClickActionSchema,
  HoverActionSchema,
  FillActionSchema,
  TypeTextActionSchema,
  ClearActionSchema,
  CheckActionSchema,
  UncheckActionSchema,
  SelectActionSchema,
  UploadActionSchema,
  ScrollActionSchema,
  PressActionSchema,
  WaitActionSchema,
  FetchActionSchema,
  GoBackActionSchema,
  GoForwardActionSchema,
  ReloadActionSchema,
  AcceptDialogActionSchema,
  DismissDialogActionSchema,
]);

export const ObservationRequestSchema = Type.Object(
  {
    mode: Type.Optional(Type.Union(DELIVERED_OBSERVATION_MODES.map((mode) => Type.Literal(mode)))),
    maxBytes: Type.Optional(Type.Integer({ minimum: 0 })),
    maxElements: Type.Optional(Type.Integer({ minimum: 0 })),
    sinceRevision: Type.Optional(Type.Integer({ minimum: 1 })),
    continueFrom: Type.Optional(Type.Integer({ minimum: 0 })),
    include: Type.Optional(
      Type.Array(Type.Union(DELIVERED_OBSERVATION_INCLUDES.map((include) => Type.Literal(include))))
    ),
    wait: Type.Optional(DeliveredWaitConditionSchema),
    roles: Type.Optional(
      Type.Array(Type.String({ maxLength: 100 }), { minItems: 1, maxItems: 32 })
    ),
    name: Type.Optional(Type.String({ maxLength: 200 })),
    text: Type.Optional(Type.String({ maxLength: 200 })),
    scopeRef: Type.Optional(Type.String({ pattern: REF_PATTERN.source })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    includeFields: Type.Optional(
      Type.Array(Type.Union(DELIVERED_PROJECTION_FIELDS.map((field) => Type.Literal(field))))
    ),
  },
  { additionalProperties: false }
);

export const ScreenshotRequestSchema = Type.Object(
  {
    fullPage: Type.Optional(Type.Boolean()),
    maskSensitive: Type.Optional(Type.Boolean()),
    format: Type.Optional(
      Type.Union([Type.Literal('png'), Type.Literal('jpeg'), Type.Literal('webp')])
    ),
    quality: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    wait: Type.Optional(DeliveredWaitConditionSchema),
  },
  { additionalProperties: false }
);

// ============================================================================
// Action Request/Response Schemas
// ============================================================================

export const ActionRequestSchema = Type.Object({
  pageId: Type.String(),
  expectedRevision: Type.Integer({ minimum: 1 }),
  action: ActionSchema,
  wait: Type.Optional(WaitConditionSchema),
  observeAfter: Type.Optional(ObservationRequestSchema),
  approvalToken: Type.Optional(Type.String()),
});

export const NavigationStatusSchema = Type.Object({
  scopeDenials: Type.Optional(Type.Record(Type.String(), Type.Integer({ minimum: 0 }))),
  status: Type.Union([Type.Literal('success'), Type.Literal('timeout'), Type.Literal('blocked')]),
  url: Type.String({ pattern: '^https?://[\\w\\-]+(\\.[\\w\\-]+)+\\S*$' }),
  redirectChain: Type.Array(Type.String()),
  reason: Type.Optional(NavigationFailureReasonSchema),
  // T10 M2: which engagement-scope rule blocked the navigation, when one did.
  scope: Type.Optional(Type.Union(SCOPE_DENIAL_CODES.map((code) => Type.Literal(code)))),
  // The policy rule that blocked it, and what would help where that is known.
  rule: Type.Optional(Type.String()),
  remedy: Type.Optional(Type.String()),
});

/**
 * The act surface's wire outcome (what REST /act and the SDK return): the
 * decision-relevant keep-list only — status, action id, the new revision for
 * the next action's staleness check, an optional observe-after observation,
 * wait reason, remap report, and evidence payloads (upload). Errors surface
 * as the shared error envelope, never embedded here.
 */
export const ActOutcomeSchema = Type.Object(
  {
    status: Type.Literal('success'),
    navigationObservation: Type.Optional(ActionNavigationObservationSchema),
    actionId: Type.String(),
    newRevision: Type.Integer({ minimum: 1 }),
    observation: Type.Optional(PageStateSchema),
    waitReason: Type.Optional(Type.String()),
    remap: Type.Optional(
      Type.Object({ from: Type.String({ pattern: REF_PATTERN.source }), to: Type.String() })
    ),
    result: Type.Optional(Type.Unknown()),
  },
  { $id: 'urn:agentbrowser:act-outcome:v1' }
);

/** Deterministic extraction outcome with audit evidence (REST /extract). */
export const ExtractOutcomeSchema = Type.Object(
  {
    data: Type.Unknown(),
    evidence: Type.Array(
      Type.Object({
        url: Type.String(),
        revision: Type.Integer({ minimum: 1 }),
        ref: Type.Optional(Type.String()),
        index: Type.Optional(Type.Integer()),
        text: Type.Optional(Type.String()),
        hash: Type.String(),
      })
    ),
    warnings: Type.Optional(Type.Array(Type.String())),
    modelUsed: Type.Optional(Type.String()),
    tokenUsage: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { $id: 'urn:agentbrowser:extract-outcome:v1' }
);

export const ApprovalKindSchema = Type.Union([
  Type.Literal('act'),
  Type.Literal('act.reviewed'),
  Type.Literal('cookie.handoff'),
]);

/** TD-BROWSER-16 phase 1: the non-act approval view (ADR-025). */
export const NonActApprovalViewSchema = Type.Object(
  {
    kind: ApprovalKindSchema,
    sessionId: Type.String(),
    domains: Type.Optional(Type.Array(Type.String())),
    counts: Type.Optional(Type.Record(Type.String(), Type.Integer())),
    status: Type.String(),
    decidedOutcome: Type.Optional(Type.Union([Type.Literal('approve'), Type.Literal('deny')])),
  },
  { additionalProperties: false }
);

/** TD-BROWSER-16 phase 1: the non-act approval decide result. */
export const NonActApprovalDecisionSchema = Type.Object(
  {
    kind: ApprovalKindSchema,
    status: Type.Union([Type.Literal('approved'), Type.Literal('denied')]),
  },
  { additionalProperties: false }
);

export const PolicyDecisionSchema = Type.Object({
  allowed: Type.Boolean(),
  reason: Type.String(),
  ruleMatched: Type.Optional(Type.String()),
  /** Every deciding rule id (ADR-024); `ruleMatched` stays the first. */
  rulesMatched: Type.Optional(Type.Array(Type.String())),
  /** In answers to policy questions: the operator is asked, and has the last word (ADR-036). */
  approval: Type.Optional(Type.Literal('operator')),
});

export const ApprovalDecisionSchema = Type.Object({
  approved: Type.Boolean(),
  reason: Type.Optional(Type.String()),
  approvalRequired: Type.Optional(Type.Boolean()),
});

export const LocalArtifactFileSchema = Type.Object({
  path: Type.String(),
  bytes: Type.Integer({ minimum: 0 }),
  expiresAt: Type.Optional(Type.Number()),
});
export const ArtifactRefSchema = Type.Object({
  /** Too large to keep as an artifact: the only copy is at `savedPath`. */
  savedOnly: Type.Optional(Type.Literal(true)),
  coordinates: Type.Optional(ViewportCaptureSchema),
  file: Type.Optional(LocalArtifactFileSchema),
  artifactId: Type.String(),
  type: Type.Union([
    Type.Literal('screenshot'),
    Type.Literal('pdf'),
    Type.Literal('trace'),
    Type.Literal('download'),
    Type.Literal('html'),
    Type.Literal('dom'),
  ]),
  contentType: Type.String(),
  sizeBytes: Type.Integer({ minimum: 0 }),
  url: Type.Optional(Type.String()),
  inline: Type.Optional(
    Type.Object({ contentBase64: Type.String(), byteSize: Type.Integer({ minimum: 0 }) })
  ),
  createdAt: Type.Optional(Type.Number()),
  expiresAt: Type.Optional(Type.Number()),
  filename: Type.Optional(Type.String()),
  sessionId: Type.Optional(Type.String()),
  tenantId: Type.Optional(Type.String()),
  warnings: Type.Optional(Type.Array(Type.String())),
  /** Downloads only: `none` when no scanner is configured, `clean` when every one passed it. */
  scan: Type.Optional(Type.Union([Type.Literal('none'), Type.Literal('clean')])),
  /** Downloads only: where the service saved a copy on its own machine, when asked to. */
  savedPath: Type.Optional(Type.String()),
});

export const ActionResultSchema = Type.Object({
  actionId: Type.String(),
  startTimestamp: Type.String(),
  endTimestamp: Type.String(),
  oldRevision: Type.Integer({ minimum: 1 }),
  newRevision: Type.Integer({ minimum: 1 }),
  result: Type.Unknown(),
  navigationStatus: Type.Optional(NavigationStatusSchema),
  navigationObservation: Type.Optional(ActionNavigationObservationSchema),
  targetFingerprint: Type.Optional(Type.String()),
  policyDecision: Type.Optional(PolicyDecisionSchema),
  approvalDecision: Type.Optional(ApprovalDecisionSchema),
  observation: Type.Optional(PageStateSchema),
  artifacts: Type.Optional(Type.Array(ArtifactRefSchema)),
  error: Type.Optional(ApiErrorDetailSchema),
});

// ============================================================================
// Validation Helper
// ============================================================================

/**
 * Validate a value against a schema
 */
export function validate<T extends object>(
  schema: T,
  value: unknown
): { success: boolean; errors?: string[] } {
  try {
    // Check if value matches schema
    const isValid = Value.Check(schema as TSchema, value);

    if (!isValid) {
      // Collect validation errors
      const errors: string[] = [];
      const errorsAny = Value.Errors(schema as TSchema, value);

      for (const error of errorsAny) {
        errors.push(`${error.path}/${error.message}`);
      }

      return {
        success: false,
        errors: errors.length > 0 ? errors : ['Validation failed'],
      };
    }

    return { success: true };
  } catch (error) {
    return {
      success: false,
      errors: error instanceof Error ? [error.message] : ['Unknown validation error'],
    };
  }
}

/**
 * Check if value matches schema type
 */
export function isValid(schema: object, value: unknown): boolean {
  try {
    return Value.Check(schema as TSchema, value);
  } catch {
    return false;
  }
}
