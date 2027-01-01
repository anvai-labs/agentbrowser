/**
 * Approval Gates
 *
 * Token-based approval workflow for high-risk actions with
 * automatic expiration, validation, and usage tracking.
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { OperatorApprovalView } from '@agentbrowser/protocol';
import { canonicalJson } from './canonical-json.js';
import type { StructuredLogger } from './logger.js';

const LOW_RISK_ACTIONS = new Set<string>(['observe', 'navigate', 'scroll', 'press']);

export interface ApprovalGateOptions {
  tokenTtlMs?: number;
  maxTokens?: number;
  /** One session's share of `maxTokens`, so a looping agent only blocks itself. */
  maxTokensPerSession?: number;
  cleanupIntervalMs?: number;
  /**
   * Structured log for the background cleanup path (hygiene G2): absent
   * means silent-if-uninjected, matching the service's own convention for
   * optional telemetry - there is deliberately no console fallback.
   */
  logger?: StructuredLogger;
}

export interface ApprovalActionRequest {
  type: string;
  effect?: string;
  target?: { ref?: string };
  value?: string;
  pageId?: string;
  revision?: number;
  url?: string;
  identity?: string;
  parameters?: Record<string, unknown>;
}

/**
 * TD-BROWSER-16 phase 1 (ADR-025): what an approval is FOR. `act` is the
 * existing kind, unchanged. `act.reviewed` binds the same act evidence but
 * is decided by a human operator. `cookie.handoff` is the non-act kind
 * phase 6 instantiates; its evidence is `{ domains, counts }`, not an act.
 */
import type { ApprovalKind } from '@agentbrowser/protocol';

export type { ApprovalKind };

export interface ApprovalRequest {
  sessionId: string;
  /** Defaults to `act`; the non-act kinds carry their own evidence. */
  kind?: ApprovalKind;
  action: ApprovalActionRequest;
  /** cookie.handoff evidence: the granted domains and their cookie counts. */
  domains?: string[];
  counts?: Record<string, number>;
  /**
   * TD-BROWSER-16 phase 6: the operator policy version at mint time. Part of
   * the non-act fingerprint (a policy change invalidates the approval) and
   * carried on the token for the consuming handoff to compare.
   */
  policyVersion?: string;
}

export interface ApprovalToken {
  tokenId: string;
  sessionId: string;
  actionFingerprint: string;
  /** TD-BROWSER-16 phase 1: undefined means `act` (the original kind). */
  kind?: ApprovalKind;
  /** Non-act evidence, returned verbatim to the deciding human operator. */
  domains?: string[];
  counts?: Record<string, number>;
  /** TD-BROWSER-16 phase 6: the operator policy version the mint bound. */
  policyVersion?: string;
  /** Set by the non-act decide path: which way the human operator decided. */
  decidedOutcome?: 'approve' | 'deny';
  /**
   * TD-BROWSER-16 phase 6 (ADR-025 §5): a cookie.handoff approval may carry
   * an action lease, recorded with the decision and applied by the handoff
   * when it marks the session (validated then — the session's allowlist
   * bounds it).
   */
  lease?: { hosts: string[]; expiresInMs: number; maxActions: number };
  status: 'pending' | 'used' | 'expired';
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
}

/** Trusted service context; structurally valid data alone does not establish authority. */
export interface ApprovalReviewBinding {
  readonly tenant: string;
  readonly sessionId: string;
  readonly sessionIncarnation: string;
  readonly epoch: number;
  readonly reviewVersion: string;
}

type StoredApproval =
  | { kind: 'confirmation'; token: ApprovalToken }
  | {
      kind: 'reviewed';
      sessionId: string;
      actionFingerprint: string;
      contextFingerprint: string;
      token: OperatorApprovalView;
    };

export class ApprovalError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable = false,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApprovalError';
  }
}

/**
 * Approval Gate for high-risk action authorization
 */
export class ApprovalGate {
  private readonly options: Required<Omit<ApprovalGateOptions, 'logger'>>;
  private readonly logger: StructuredLogger | undefined;
  private readonly tokens: Map<string, StoredApproval> = new Map();
  /**
   * Session -> token id index (TD-BROWSER-9, A6): keeps getSessionTokens()
   * O(1) instead of an O(n) scan over every token. Must be kept consistent
   * with `tokens` on every create/expire/cleanup - the one place a bug here
   * could reintroduce drift, hence the dedicated consistency test.
   */
  private readonly sessionIndex: Map<string, Set<string>> = new Map();
  /**
   * Per-instance key for action fingerprints. The fingerprint covers the full
   * action JSON — including fill values — and is echoed in operator-review
   * views; an unkeyed digest of a low-entropy secret would be brute-forceable
   * offline, so bind it to a key that never leaves this process. Tokens are
   * in-memory and short-lived: issuance and validation always share the key.
   */
  private readonly fingerprintKey = randomBytes(32);
  private cleanupTimer?: NodeJS.Timeout;
  private closed = false;

  // High-risk action patterns
  private readonly HIGH_RISK_PATTERNS = [
    { effect: 'transaction' },
    { effect: 'account_change' },
    { type: 'click', effect: 'transaction' },
    { type: 'fill', effect: 'account_change' },
    { type: 'select', effect: 'transaction' },
  ];

  constructor(options: ApprovalGateOptions = {}) {
    this.options = {
      tokenTtlMs: options.tokenTtlMs ?? 300000, // 5 minutes default
      maxTokens: options.maxTokens ?? 1000,
      maxTokensPerSession: options.maxTokensPerSession ?? 100,
      cleanupIntervalMs: options.cleanupIntervalMs ?? 60000, // 1 minute default
    };
    this.logger = options.logger;

    // Validate configuration
    if (!Number.isSafeInteger(this.options.tokenTtlMs) || this.options.tokenTtlMs <= 0) {
      throw new Error('tokenTtlMs must be positive');
    }

    if (!Number.isSafeInteger(this.options.maxTokens) || this.options.maxTokens <= 0) {
      throw new Error('maxTokens must be positive');
    }

    if (
      !Number.isSafeInteger(this.options.maxTokensPerSession) ||
      this.options.maxTokensPerSession <= 0
    ) {
      throw new Error('maxTokensPerSession must be positive');
    }

    // Start cleanup timer
    this.startCleanupTimer();
  }

  /**
   * Check if an action requires approval
   */
  async isApprovalRequired(action: ApprovalActionRequest): Promise<boolean> {
    // Low-risk actions that don't require approval
    if (LOW_RISK_ACTIONS.has(action.type)) {
      return false;
    }

    // Check if action matches high-risk patterns
    for (const pattern of this.HIGH_RISK_PATTERNS) {
      const matches = Object.entries(pattern).every(
        ([key, value]) => action[key as keyof ApprovalActionRequest] === value
      );

      if (matches) {
        return true;
      }
    }

    // Default to safe - require approval for unknown actions
    return true;
  }

  /**
   * Generate an approval token
   */
  async generateApprovalToken(request: ApprovalRequest): Promise<ApprovalToken> {
    const binding = this.snapshotBinding(request);
    const record = await this.allocate(binding);
    if (record.kind !== 'confirmation') throw new Error('Invalid token kind');
    // Non-act evidence rides on the token: the deciding human operator sees
    // exactly what was bound (TD-BROWSER-16 phase 1).
    return { ...record.token, ...binding };
  }

  private async allocate(
    binding: Pick<ApprovalToken, 'sessionId' | 'actionFingerprint' | 'kind'>,
    review?: { action: Record<string, unknown>; contextFingerprint: string }
  ): Promise<StoredApproval> {
    this.assertOpen();

    // Check token limit and clean up if needed
    if (this.tokens.size >= this.options.maxTokens) {
      await this.runCleanup();
    }
    this.assertOpen();
    // Check again after cleanup. There is no await between this admission
    // decision and insertion, so concurrent callers cannot over-admit.
    if (this.tokens.size >= this.options.maxTokens) {
      throw new ApprovalError('QUOTA_EXCEEDED', 'Approval token capacity reached', true, {
        maxTokens: this.options.maxTokens,
      });
    }

    this.assertSessionShare(binding.sessionId);

    const tokenId = this.generateTokenId();
    const now = Date.now();
    const lifecycle = {
      tokenId,
      status: 'pending' as const,
      createdAt: now,
      expiresAt: now + this.options.tokenTtlMs,
    };
    const record: StoredApproval = review
      ? {
          // Spread binding FIRST: its `kind` is the approval kind (e.g.
          // act.reviewed) and must not overwrite the storage kind, or every
          // kind-stamped reviewed approval throws 'Invalid token kind'.
          ...binding,
          kind: 'reviewed',
          contextFingerprint: review.contextFingerprint,
          token: {
            ...lifecycle,
            action: review.action,
            // The view's kind is the non-act union; 'act' means unstamped and
            // stays absent (snapshotBinding omits it in that case anyway).
            ...(binding.kind !== undefined && binding.kind !== 'act' ? { kind: binding.kind } : {}),
          },
        }
      : { kind: 'confirmation', token: { ...lifecycle, ...binding } };
    this.tokens.set(tokenId, record);
    const sessionTokenIds = this.sessionIndex.get(binding.sessionId) ?? new Set<string>();
    sessionTokenIds.add(tokenId);
    this.sessionIndex.set(binding.sessionId, sessionTokenIds);

    return record;
  }

  private assertSessionShare(sessionId: string): void {
    const tokenIds = this.sessionIndex.get(sessionId);
    const { maxTokensPerSession } = this.options;
    if (tokenIds === undefined || tokenIds.size < maxTokensPerSession) return;
    const now = Date.now();
    for (const tokenId of [...tokenIds]) this.removeIfFinished(tokenId, now);
    if (tokenIds.size >= maxTokensPerSession)
      throw new ApprovalError(
        'QUOTA_EXCEEDED',
        'This session has too many open approvals. Use one, or wait for one to expire.',
        true,
        { maxTokensPerSession }
      );
  }

  async generateReviewedApproval(
    request: ApprovalRequest,
    context: ApprovalReviewBinding
  ): Promise<OperatorApprovalView> {
    const snapshot = this.snapshotReviewed({ request, context });
    const record = await this.allocate(snapshot.binding, {
      action: snapshot.request.action as unknown as Record<string, unknown>,
      contextFingerprint: snapshot.contextFingerprint,
    });
    if (record.kind !== 'reviewed') throw new Error('Invalid token kind');
    return this.reviewView(record);
  }

  async getReviewedApproval(
    tokenId: string,
    context: ApprovalReviewBinding
  ): Promise<OperatorApprovalView | undefined> {
    const fingerprint = this.snapshotContext(context);
    const record = this.reviewedToken(tokenId, fingerprint, Date.now());
    return record ? this.reviewView(record) : undefined;
  }

  async decideReviewedApproval(
    tokenId: string,
    context: ApprovalReviewBinding,
    decision: 'approve' | 'deny'
  ): Promise<OperatorApprovalView | undefined> {
    const fingerprint = this.snapshotContext(context);
    if (decision !== 'approve' && decision !== 'deny')
      throw new ApprovalError('INVALID_REQUEST', 'Invalid approval decision');
    const now = Date.now();
    const record = this.reviewedToken(tokenId, fingerprint, now);
    if (!record || record.token.status === 'expired' || record.token.status === 'used')
      return undefined;
    const token = record.token;
    if (decision === 'approve') {
      if (token.status === 'denied') return undefined;
      if (token.status === 'pending') {
        token.status = 'approved';
        token.approvedAt = now;
      }
    } else token.status = 'denied';
    return this.reviewView(record);
  }

  /**
   * T5 B-dur (B6): the non-consuming twin of `consumeReviewedApproval` — the same binding,
   * context, session and approved-status checks, without burning the token. A durable browser
   * operation re-validates currency after its storage wait and consumes only after the marker.
   */
  async validateReviewedApproval(
    tokenId: string,
    request: ApprovalRequest,
    context: ApprovalReviewBinding
  ): Promise<boolean> {
    const snapshot = this.snapshotReviewed({ request, context });
    const record = this.reviewedToken(tokenId, snapshot.contextFingerprint, Date.now());
    return (
      record?.token.status === 'approved' &&
      record.sessionId === snapshot.binding.sessionId &&
      record.actionFingerprint === snapshot.binding.actionFingerprint
    );
  }

  async consumeReviewedApproval(
    tokenId: string,
    request: ApprovalRequest,
    context: ApprovalReviewBinding
  ): Promise<boolean> {
    // Snapshot all caller-controlled data before reading mutable token state.
    const snapshot = this.snapshotReviewed({ request, context });
    const record = this.reviewedToken(tokenId, snapshot.contextFingerprint, Date.now());
    if (
      record?.token.status !== 'approved' ||
      record.sessionId !== snapshot.binding.sessionId ||
      record.actionFingerprint !== snapshot.binding.actionFingerprint
    )
      return false;
    record.token.status = 'used';
    return true;
  }

  private reviewedToken(
    tokenId: string,
    contextFingerprint: string,
    now: number
  ): Extract<StoredApproval, { kind: 'reviewed' }> | undefined {
    const record = this.tokens.get(tokenId);
    if (record?.kind !== 'reviewed' || record.contextFingerprint !== contextFingerprint)
      return undefined;
    this.expire(record.token, now);
    return record;
  }

  private reviewView(record: Extract<StoredApproval, { kind: 'reviewed' }>): OperatorApprovalView {
    // Stored data is bounded plain JSON; no caller callback is invoked by this copy.
    return JSON.parse(JSON.stringify(record.token)) as OperatorApprovalView;
  }

  private snapshotContext(context: ApprovalReviewBinding): string {
    try {
      const detached = JSON.parse(canonicalJson(context)) as ApprovalReviewBinding;
      if (
        !detached ||
        Object.keys(detached).length !== 5 ||
        ['tenant', 'sessionId', 'sessionIncarnation', 'reviewVersion'].some((key) => {
          const value = detached[key as keyof ApprovalReviewBinding];
          return typeof value !== 'string' || value.length === 0 || value.length > 255;
        }) ||
        !Number.isSafeInteger(detached.epoch) ||
        detached.epoch < 0
      )
        throw new Error();
      return canonicalJson(detached);
    } catch {
      throw new ApprovalError('INVALID_REQUEST', 'Invalid bounded approval context');
    }
  }

  private snapshotReviewed(input: { request: ApprovalRequest; context: ApprovalReviewBinding }) {
    try {
      const snapshot = JSON.parse(canonicalJson(input)) as typeof input;
      const contextFingerprint = this.snapshotContext(snapshot.context);
      const binding = this.snapshotBinding(snapshot.request);
      if (binding.sessionId !== snapshot.context.sessionId) throw new Error();
      return { request: snapshot.request, binding, contextFingerprint };
    } catch {
      throw new ApprovalError('INVALID_REQUEST', 'Invalid bounded reviewed action');
    }
  }

  /**
   * Validate an approval token
   */
  async validateApprovalToken(tokenId: string, request: ApprovalRequest): Promise<boolean> {
    const binding = this.snapshotBinding(request);
    return this.matchingToken(tokenId, binding, Date.now()) !== undefined;
  }

  /** Validate current binding/expiry and burn without yielding; a probe never reserves consent. */
  async consumeApprovalToken(tokenId: string, request: ApprovalRequest): Promise<boolean> {
    // Proxy inspection can reenter the gate. Finish it BEFORE reading current token state.
    const binding = this.snapshotBinding(request);
    const now = Date.now();
    const token = this.matchingToken(tokenId, binding, now);
    if (!token) return false;
    token.status = 'used';
    token.usedAt = now;
    return true;
  }

  /**
   * TD-BROWSER-16 phase 1: burn with the outcome recorded, so the view after
   * a decide tells the human operator which way it went.
   */
  async useApprovalTokenWithOutcome(
    tokenId: string,
    outcome: 'approve' | 'deny',
    lease?: { hosts: string[]; expiresInMs: number; maxActions: number }
  ): Promise<void> {
    const decidedLease = lease === undefined ? undefined : structuredClone(lease);
    // One step: cleanup must never see a used token without its outcome.
    const token = this.burn(tokenId);
    token.decidedOutcome = outcome;
    if (decidedLease !== undefined) token.lease = decidedLease;
  }

  /**
   * Legacy trusted-owner burn. Authorization paths must use consumeApprovalToken.
   */
  async useApprovalToken(tokenId: string): Promise<void> {
    this.burn(tokenId);
  }

  private burn(tokenId: string): ApprovalToken {
    const now = Date.now();
    const token = this.pendingToken(tokenId, now);
    if (!token)
      throw new ApprovalError('INVALID_TOKEN', 'Token is not live and pending', false, { tokenId });
    token.status = 'used';
    token.usedAt = now;
    return token;
  }

  /**
   * Get token by ID
   */
  async getToken(tokenId: string): Promise<ApprovalToken | undefined> {
    const record = this.tokens.get(tokenId);
    const token = record?.kind === 'confirmation' ? record.token : undefined;

    if (token) this.expire(token, Date.now());
    return token ? { ...token } : undefined;
  }

  /**
   * Get all tokens for a session (TD-BROWSER-9, A6: O(1) via the session
   * index rather than a full scan of every token).
   */
  async getSessionTokens(sessionId: string): Promise<ApprovalToken[]> {
    const tokenIds = this.sessionIndex.get(sessionId);
    if (!tokenIds) {
      return [];
    }

    const now = Date.now();
    const sessionTokens: ApprovalToken[] = [];
    for (const tokenId of tokenIds) {
      const record = this.tokens.get(tokenId);
      const token = record?.kind === 'confirmation' ? record.token : undefined;
      // Skip expired tokens (and tolerate an index entry outliving its token,
      // though runCleanup keeps that from happening in normal operation).
      if (token) this.expire(token, now);
      if (token && token.status !== 'expired' && now < token.expiresAt) {
        sessionTokens.push({ ...token });
      }
    }

    return sessionTokens;
  }

  /**
   * ADR-033 live reseed: expire every token of one session at once — the auth
   * generation bump. Pending approvals and unused leases die even on an
   * unchanged document; already-used history stays intact for audit.
   */
  invalidateSessionTokens(sessionId: string): number {
    const tokenIds = this.sessionIndex.get(sessionId);
    if (!tokenIds) return 0;
    const now = Date.now();
    let invalidated = 0;
    for (const tokenId of tokenIds) {
      const record = this.tokens.get(tokenId);
      const token = record?.kind === 'confirmation' ? record.token : undefined;
      if (token && token.status === 'pending') {
        token.status = 'expired';
        token.usedAt = now;
        invalidated += 1;
      }
    }
    return invalidated;
  }

  /** Forget a closed session's approvals, so they stop counting against the others. */
  releaseSession(sessionId: string): void {
    for (const tokenId of this.sessionIndex.get(sessionId) ?? []) this.tokens.delete(tokenId);
    this.sessionIndex.delete(sessionId);
  }

  /**
   * Get current token count
   */
  getTokenCount(): number {
    return this.tokens.size;
  }

  /**
   * Shutdown approval gate
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    // Stop cleanup timer
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }

    // Clear all tokens
    this.tokens.clear();
    this.sessionIndex.clear();
  }

  /**
   * Start cleanup timer
   */
  private startCleanupTimer(): void {
    this.cleanupTimer = setInterval(() => {
      this.runCleanup().catch((error) => {
        this.logger?.error('approval.cleanup-failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, this.options.cleanupIntervalMs);
  }

  /**
   * Run cleanup pass to remove expired tokens
   */
  private async runCleanup(): Promise<void> {
    const now = Date.now();

    for (const tokenId of [...this.tokens.keys()]) this.removeIfFinished(tokenId, now);
  }

  /** The one place a single token is dropped, so the session index cannot drift. */
  private removeIfFinished(tokenId: string, now: number): void {
    const record = this.tokens.get(tokenId);
    if (record === undefined) return;
    const { token } = record;
    // An approved handoff is stored as 'used' but still waits for the agent to collect it.
    const awaitsCollection =
      record.kind === 'confirmation' && record.token.decidedOutcome === 'approve';
    const finished =
      token.status === 'expired' ||
      token.status === 'denied' ||
      (token.status === 'used' && !awaitsCollection);
    if (now < token.expiresAt && !finished) return;
    this.tokens.delete(tokenId);
    const sessionId = record.kind === 'confirmation' ? record.token.sessionId : record.sessionId;
    const sessionTokenIds = this.sessionIndex.get(sessionId);
    sessionTokenIds?.delete(tokenId);
    if (sessionTokenIds?.size === 0) this.sessionIndex.delete(sessionId);
  }

  /**
   * Generate unique token ID
   */
  private generateTokenId(): string {
    return `tok_${randomUUID()}`;
  }

  /** Names exactly this action for this process, without a token for it. */
  fingerprint(request: ApprovalRequest): string {
    return this.snapshotBinding(request).actionFingerprint;
  }

  /**
   * Generate action fingerprint for validation
   */
  private snapshotBinding(
    request: ApprovalRequest
  ): Pick<ApprovalToken, 'sessionId' | 'actionFingerprint' | 'kind' | 'domains' | 'counts'> {
    try {
      const detached = JSON.parse(canonicalJson(request)) as ApprovalRequest;
      if (
        !detached ||
        typeof detached.sessionId !== 'string' ||
        !detached.sessionId.length ||
        detached.sessionId.length > 255 ||
        !detached.action ||
        typeof detached.action.type !== 'string' ||
        !detached.action.type.length ||
        detached.action.type.length > 128
      )
        throw new Error('Invalid binding');
      // Act fingerprints stay byte-stable. Non-act kinds bind their own
      // evidence: the fingerprint covers kind and (for cookie.handoff) the
      // domains, so a token cannot be replayed against different evidence.
      const kind = detached.kind ?? 'act';
      const fingerprintInput =
        kind === 'act'
          ? canonicalJson(detached.action)
          : canonicalJson({
              kind,
              action: detached.action,
              ...(Array.isArray(detached.domains) ? { domains: detached.domains } : {}),
              ...(typeof detached.policyVersion === 'string'
                ? { policyVersion: detached.policyVersion }
                : {}),
            });
      return {
        sessionId: detached.sessionId,
        actionFingerprint: `${detached.action.type}:${createHmac('sha256', this.fingerprintKey).update(fingerprintInput).digest('hex')}`,
        ...(kind !== 'act'
          ? {
              kind,
              ...(Array.isArray(detached.domains) ? { domains: [...detached.domains] } : {}),
              ...(typeof detached.policyVersion === 'string'
                ? { policyVersion: detached.policyVersion }
                : {}),
              ...(detached.counts !== undefined && typeof detached.counts === 'object'
                ? { counts: { ...detached.counts } }
                : {}),
            }
          : {}),
      };
    } catch {
      throw new ApprovalError(
        'INVALID_REQUEST',
        'Approval request must be bounded JSON with a sessionId and action.type'
      );
    }
  }

  private expire(token: ApprovalToken | OperatorApprovalView, now: number): void {
    if ((token.status === 'pending' || token.status === 'approved') && now >= token.expiresAt)
      token.status = 'expired';
  }

  private pendingToken(tokenId: string, now: number): ApprovalToken | undefined {
    const record = this.tokens.get(tokenId);
    const token = record?.kind === 'confirmation' ? record.token : undefined;
    if (!token) return undefined;
    this.expire(token, now);
    return token.status === 'pending' ? token : undefined;
  }

  private matchingToken(
    tokenId: string,
    binding: Pick<ApprovalToken, 'sessionId' | 'actionFingerprint'>,
    now: number
  ): ApprovalToken | undefined {
    const token = this.pendingToken(tokenId, now);
    return token?.sessionId === binding.sessionId &&
      token.actionFingerprint === binding.actionFingerprint
      ? token
      : undefined;
  }

  private assertOpen(): void {
    if (this.closed) throw new ApprovalError('INVALID_TOKEN', 'Approval gate is closed');
  }

  /**
   * Update configuration
   */
  updateConfig(options: Partial<ApprovalGateOptions>): void {
    if (
      options.tokenTtlMs !== undefined &&
      (!Number.isSafeInteger(options.tokenTtlMs) || options.tokenTtlMs <= 0)
    ) {
      throw new Error('tokenTtlMs must be positive');
    }

    if (
      options.maxTokens !== undefined &&
      (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)
    ) {
      throw new Error('maxTokens must be positive');
    }

    if (
      options.maxTokensPerSession !== undefined &&
      (!Number.isSafeInteger(options.maxTokensPerSession) || options.maxTokensPerSession <= 0)
    ) {
      throw new Error('maxTokensPerSession must be positive');
    }

    Object.assign(this.options, options);

    // Restart cleanup timer with new interval
    if (!this.closed && this.cleanupTimer && options.cleanupIntervalMs) {
      clearInterval(this.cleanupTimer);
      this.startCleanupTimer();
    }
  }

  /**
   * Get current configuration
   */
  getConfig(): Readonly<Required<Omit<ApprovalGateOptions, 'logger'>>> {
    return { ...this.options };
  }
}
