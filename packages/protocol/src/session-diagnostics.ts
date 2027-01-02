import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { EngagementScopeStatusSchema } from './schemas.js';
import { ScopeTraceModeSchema } from './scope-trace.js';

const choice = <const T extends readonly string[]>(values: T) =>
  Type.Union(values.map((value) => Type.Literal(value as T[number])));
const strict = { additionalProperties: false };
export const BrowserVersionSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[a-zA-Z0-9._+ -]+$',
});

/** Bound an optional runtime version without exposing arbitrary adapter output. */
export function captureBrowserVersion(value: unknown): string | undefined {
  return Value.Check(BrowserVersionSchema, value) ? value : undefined;
}

export const SessionDiagnosticsSchema = Type.Object(
  {
    attachment: choice(['local_launch', 'remote_cdp', 'cdp_attach', 'unknown']),
    browserFamily: choice(['chromium', 'firefox', 'webkit', 'unknown']),
    browserVersion: Type.Optional(BrowserVersionSchema),
    executableSelection: choice([
      'explicit',
      'detected',
      'playwright_default',
      'not_applicable',
      'unknown',
    ]),
    chromiumSandbox: Type.Optional(choice(['on', 'off'])),
    launchMode: choice(['headless', 'headed', 'unknown']),
    resourceModel: choice([
      'dedicated_local_browser',
      'shared_local_browser',
      'shared_remote_connection',
      'operator_owned_browser',
      'unknown',
    ]),
    endpointClass: Type.Optional(choice(['loopback_http'])),
    egress: Type.Optional(choice(['navigation_preflight_only'])),
    context: Type.Object(
      {
        isolation: choice(['new_context', 'existing_default_context', 'unknown']),
        viewport: Type.Union([
          Type.Object(
            {
              mode: Type.Literal('fixed'),
              width: Type.Integer({ minimum: 1, maximum: 100_000 }),
              height: Type.Integer({ minimum: 1, maximum: 100_000 }),
            },
            strict
          ),
          Type.Object({ mode: Type.Literal('no_viewport') }, strict),
          Type.Object({ mode: Type.Literal('unknown') }, strict),
        ]),
        initScript: choice(['registered', 'not_registered', 'unknown']),
      },
      strict
    ),
  },
  strict
);

export type SessionDiagnostics = Readonly<Static<typeof SessionDiagnosticsSchema>>;

/**
 * A bounded, basename-safe hint string: displayed to agents, never resolved as
 * a path. No separators, no leading dot — so a hint can never smuggle a full
 * profile path or traversal segments (ADR-034).
 */
export const AttachmentHintSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
});

/**
 * ADR-034: the session view's self-identifying attachment facts, so an agent
 * can verify WHICH Chrome it is driving before navigating. `hostHint` is the
 * daemon host's hostname basename (operational, non-sensitive); `profileHint`
 * is the operator profile directory's basename on that host and is carried
 * only for `cdp_attach`. Absent entirely when the service cannot honestly
 * name the host (e.g. a remote-CDP browser that lives on another machine).
 */
export const SessionAttachmentIdentitySchema = Type.Object(
  {
    kind: choice(['spawned', 'cdp_attach']),
    hostHint: AttachmentHintSchema,
    profileHint: Type.Optional(AttachmentHintSchema),
  },
  strict
);
export type SessionAttachmentIdentity = Readonly<Static<typeof SessionAttachmentIdentitySchema>>;

/** Copy one hint only when it matches the bounded basename-safe shape. */
export function captureAttachmentHint(value: unknown): string | undefined {
  try {
    return typeof value === 'string' && Value.Check(AttachmentHintSchema, value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** The daemon host identity agents see: the hostname's first label. */
export function attachmentHintFromHostname(hostname: string): string | undefined {
  return captureAttachmentHint(hostname.split('.')[0] ?? '');
}

/**
 * Derive the honest self-identifying kind. An operator-profile attachment is
 * `cdp_attach`; anything the service launched itself is `spawned`. Engine
 * diagnostics saying `remote_cdp` always refuse the claim — even when the
 * service recorded an attach admission, a second daemon pointed at a tunneled
 * CDP endpoint (ADR-034 friction 4) drives a browser on ANOTHER machine, and
 * the honest diagnostics win over the daemon-host assumption. `unknown` is
 * unproven and refuses too.
 */
export function attachmentIdentityKind(
  attachment: SessionDiagnostics['attachment'] | undefined,
  attachedToOperatorProfile: boolean
): 'spawned' | 'cdp_attach' | undefined {
  if (attachment === 'remote_cdp' || attachment === 'unknown') return undefined;
  if (attachedToOperatorProfile) return 'cdp_attach';
  if (attachment === 'local_launch' || attachment === undefined) return 'spawned';
  return undefined;
}

/** Capture the bounded identity object; absent (undefined) over a claim that cannot be validated. */
export function captureAttachmentIdentity(
  kind: 'spawned' | 'cdp_attach',
  hostHint: unknown,
  profileHint?: unknown
): SessionAttachmentIdentity | undefined {
  try {
    const host = captureAttachmentHint(hostHint);
    if (host === undefined) return undefined;
    const profile = kind === 'cdp_attach' ? captureAttachmentHint(profileHint) : undefined;
    const snapshot = {
      kind,
      hostHint: host,
      ...(profile !== undefined ? { profileHint: profile } : {}),
    };
    if (!Value.Check(SessionAttachmentIdentitySchema, snapshot)) return undefined;
    return Object.freeze(snapshot);
  } catch {
    return undefined;
  }
}

/** Optional adapter facts fail closed to absence. Copy only the bounded schema. */
export function captureSessionDiagnostics(value: unknown): SessionDiagnostics | undefined {
  try {
    if (!Value.Check(SessionDiagnosticsSchema, value)) return undefined;
    const viewport = value.context.viewport;
    const snapshot = {
      attachment: value.attachment,
      browserFamily: value.browserFamily,
      ...(value.browserVersion !== undefined ? { browserVersion: value.browserVersion } : {}),
      executableSelection: value.executableSelection,
      ...(value.chromiumSandbox !== undefined ? { chromiumSandbox: value.chromiumSandbox } : {}),
      launchMode: value.launchMode,
      resourceModel: value.resourceModel,
      ...(value.endpointClass !== undefined ? { endpointClass: value.endpointClass } : {}),
      ...(value.egress !== undefined ? { egress: value.egress } : {}),
      context: {
        isolation: value.context.isolation,
        viewport:
          viewport.mode === 'fixed'
            ? { mode: viewport.mode, width: viewport.width, height: viewport.height }
            : { mode: viewport.mode },
        initScript: value.context.initScript,
      },
    };
    // A runtime adapter may have getters that change between validation and copy.
    if (!Value.Check(SessionDiagnosticsSchema, snapshot)) return undefined;
    Object.freeze(snapshot.context.viewport);
    Object.freeze(snapshot.context);
    return Object.freeze(snapshot);
  } catch {
    return undefined;
  }
}

/** Service-session deadlines, sampled together; independent of delegated grants. */
export const SessionLeaseSchema = Type.Object(
  {
    sampledAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    expiresAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    lastActivityAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    idleExpiresAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  strict
);
export type SessionLease = Readonly<Static<typeof SessionLeaseSchema>>;

/** Point-in-time lease upper bound derived from one authoritative sample. */
export function sessionLeaseRemainingMs(lease: SessionLease): number {
  return Math.max(0, Math.min(lease.expiresAt, lease.idleExpiresAt) - lease.sampledAt);
}

/** A terminal cause is an observed lifecycle fact, never inferred from free-form text. */
export const SessionCloseCauseSchema = choice([
  'ttl_expired',
  'idle_expired',
  'explicit_close',
  'policy_terminated',
  'engine_disconnected',
  'engine_crash',
  'unknown',
]);
export type SessionCloseCause = Static<typeof SessionCloseCauseSchema>;

/** Detached, bounded facts retained briefly after a session leaves the live registry. */
export const SessionTerminalViewSchema = Type.Object(
  {
    closeCause: SessionCloseCauseSchema,
    endedAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    state: choice([
      'closed',
      'expired',
      'policy_terminated',
      'engine_disconnected',
      'engine_crashed',
      'quota_terminated',
    ]),
    leaseRemainingMs: Type.Literal(0),
    lease: SessionLeaseSchema,
  },
  strict
);
export type SessionTerminalView = Readonly<Static<typeof SessionTerminalViewSchema>>;

/** Copy one allowlisted terminal detail from an untrusted client error shape. */
export function sessionTerminalFailureDetail(error: unknown): SessionTerminalView | undefined {
  try {
    if (!error || typeof error !== 'object') return undefined;
    const candidate = (error as { details?: { sessionTerminal?: unknown } }).details
      ?.sessionTerminal;
    if (!Value.Check(SessionTerminalViewSchema, candidate)) return undefined;
    const source = candidate as SessionTerminalView;
    const snapshot = {
      closeCause: source.closeCause,
      endedAt: source.endedAt,
      state: source.state,
      leaseRemainingMs: source.leaseRemainingMs,
      lease: {
        sampledAt: source.lease.sampledAt,
        expiresAt: source.lease.expiresAt,
        lastActivityAt: source.lease.lastActivityAt,
        idleExpiresAt: source.lease.idleExpiresAt,
      },
    };
    if (!Value.Check(SessionTerminalViewSchema, snapshot)) return undefined;
    Object.freeze(snapshot.lease);
    return Object.freeze(snapshot);
  } catch {
    return undefined;
  }
}

/** Shared CLI/MCP text projection; arbitrary error details never reach output. */
export function formatSessionTerminalFailure(error: unknown): string | undefined {
  const terminal = sessionTerminalFailureDetail(error);
  if (!terminal) return undefined;
  return `Session ended: close-cause=${terminal.closeCause}; ended-at=${terminal.endedAt}; lease-remaining=${terminal.leaseRemainingMs}ms; ttl-expires=${terminal.lease.expiresAt}; idle-expires=${terminal.lease.idleExpiresAt} (Unix ms)`;
}

/**
 * TD-BROWSER-16 phase 5 (ADR-025 §5): the operator-granted action lease in a
 * `credentialSource: "operator"` session. Within it, unknown-effect actions on
 * its hosts run without review; high-risk effects never do. The agent cannot
 * request, extend or widen one — this is a projection, never an input.
 */
export const ActionLeaseSchema = Type.Object({
  hosts: Type.Array(Type.String(), { minItems: 1, maxItems: 16 }),
  grantedAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  expiresAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  maxActions: Type.Integer({ minimum: 1, maximum: 500 }),
  remainingActions: Type.Integer({ minimum: 0, maximum: 500 }),
});
export type ActionLease = Static<typeof ActionLeaseSchema>;

/** The HTTP session view; distinct from the coordinator's capability-bearing result. */
export const SessionViewSchema = Type.Object({
  trace: Type.Optional(ScopeTraceModeSchema),
  traceDropped: Type.Optional(Type.Integer({ minimum: 0 })),
  userAgent: Type.Optional(Type.String()),
  /** T10 M5: read-only engagement counters for session watchers. */
  scope: Type.Optional(Type.Pick(EngagementScopeStatusSchema, ['budget', 'rateLimit'])),
  sessionId: Type.String(),
  status: Type.String(),
  engine: Type.Object({ name: Type.String(), version: Type.String() }),
  createdAt: Type.String(),
  ttlMs: Type.Number({ minimum: 0 }),
  idleTimeoutMs: Type.Number({ minimum: 0 }),
  pages: Type.Integer({ minimum: 0 }),
  tenantId: Type.Optional(Type.String()),
  warnings: Type.Optional(Type.Array(Type.String())),
  diagnostics: Type.Optional(SessionDiagnosticsSchema),
  /** ADR-034: which Chrome this session drives (kind + daemon host/profile hint). */
  attachment: Type.Optional(SessionAttachmentIdentitySchema),
  lease: Type.Optional(SessionLeaseSchema),
  /** Present only after the coordinator has observed the first terminal transition. */
  closeCause: Type.Optional(SessionCloseCauseSchema),
  /** Derived from the sampled lease at projection time; never stored as a countdown. */
  leaseRemainingMs: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  /**
   * TD-BROWSER-16: set by the operator-side handoff (phase 6), never by an
   * agent-facing request. "operator" marks a session carrying operator
   * credentials, where high-risk and unknown actions are operator-reviewed.
   */
  credentialSource: Type.Optional(Type.Literal('operator')),
  /** T10 M2: this session's engagement ledger, when `policy.scope.ledger` opened one. */
  engagementId: Type.Optional(Type.String({ pattern: '^eng_[0-9a-f]{24}$' })),
  /** The operator-granted action lease, projected with its remaining count. */
  actionLease: Type.Optional(ActionLeaseSchema),
  /** Derived from the action lease at projection time; never stored as a countdown. */
  policyVersion: Type.Optional(Type.String()),
  policyChain: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Every policy document that the session has to satisfy: the one it began with, and each one loaded since.',
    })
  ),
  actionLeaseRemainingMs: Type.Optional(
    Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
  ),
});
export type SessionView = Static<typeof SessionViewSchema>;
