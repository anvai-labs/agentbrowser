/** What is asked for: a place to connect to, or one exact action. */
export type GrantResource =
  | { readonly kind: 'destination'; readonly host: string; readonly port: number }
  /** One kind of use on one site, for the session. */
  | { readonly kind: 'site'; readonly site: string }
  | { readonly kind: 'action'; readonly fingerprint: string };

/** One access, as the service sees it. Every field is established by the service, never by a page. */
export interface AccessSubject {
  readonly tenant: string;
  readonly sessionId: string;
  readonly action: string;
  readonly resource: GrantResource;
  /** Identity of the session's policy chain (ADR-026). */
  readonly chain: string;
}

export type GrantReach = 'once' | 'session' | 'always';

/** What a human reads before deciding. Never part of what is compared. */
export interface GrantSummary {
  /** Established by the service. */
  readonly facts: string;
  /** Written by the page, so it may lie. */
  readonly pageText?: string;
}

/** The most that an approval of a request can give. Set by the service, and part of what it asks. */
export interface GrantLimits {
  readonly uses: number;
  readonly lifetimeMs: number;
}

export interface GrantRequest extends AccessSubject {
  readonly summary: GrantSummary;
  readonly limits?: GrantLimits;
  readonly id: string;
  /** `ended`: approved, but the grant has been used, revoked or has expired. */
  readonly status: 'pending' | 'approved' | 'denied' | 'ended';
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface Grant extends AccessSubject {
  readonly summary: GrantSummary;
  readonly id: string;
  readonly reach: GrantReach;
  /** Absent when it is not counted. */
  readonly usesLeft?: number;
  readonly decidedBy: string;
  readonly createdAt: number;
  /** Absent only for `always`. */
  readonly expiresAt?: number;
}

export type GrantDecision =
  | { readonly outcome: 'deny' }
  | { readonly outcome: 'approve'; readonly reach: GrantReach; readonly expiresInMs?: number };

/** What a human decided, in the order it happened. */
export type GrantRecord =
  | { readonly type: 'approved'; readonly requestId: string; readonly grant: Grant }
  | {
      readonly type: 'denied';
      readonly requestId: string;
      readonly subject: AccessSubject;
      readonly summary: GrantSummary;
      readonly decidedBy: string;
      readonly at: number;
    }
  | {
      readonly type: 'revoked';
      readonly grantId: string;
      readonly tenant: string;
      readonly decidedBy: string;
      readonly at: number;
    };

/** Returns only once the record is durable, and throws if it is not. */
export interface GrantJournal {
  append(record: GrantRecord): void;
}

export type GrantErrorCode =
  'NOT_FOUND' | 'ALREADY_DECIDED' | 'INVALID' | 'QUOTA_EXCEEDED' | 'NOT_RECORDED';

export class GrantError extends Error {
  constructor(
    readonly code: GrantErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'GrantError';
  }
}

export interface GrantServiceOptions {
  readonly now: () => number;
  /** Ids name a record. They carry no authority, but must not repeat. */
  readonly newId: () => string;
  /** Without one, every decision ends with the process. */
  readonly journal?: GrantJournal;
  /** `always` grants from an earlier run, as `replayGrants` returns them. */
  readonly restored?: readonly Grant[];
  readonly requestTtlMs?: number;
  readonly maxGrantTtlMs?: number;
  readonly maxOpenPerSession?: number;
  readonly maxRequestsPerTenant?: number;
  /** Protects memory, whatever the number of tenants. */
  readonly maxRequests?: number;
  readonly maxGrants?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 1024;

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_TEXT;

function resourceKey(resource: GrantResource): readonly unknown[] {
  if (resource.kind === 'destination') return [resource.host, resource.port];
  return [resource.kind === 'site' ? resource.site : resource.fingerprint];
}

/** One exact action runs once; an address or a site is used for as long as the work goes on. */
export const reachesOf = ({ kind }: GrantResource): readonly [GrantReach, ...GrantReach[]] =>
  ({
    action: ['once'] as const,
    site: ['session'] as const,
    destination: ['session', 'always'] as const,
  })[kind];

/** Who and what, without the session and policy: those are compared field by field. */
const accessKey = (subject: AccessSubject): string =>
  JSON.stringify([
    subject.tenant,
    subject.action,
    subject.resource.kind,
    ...resourceKey(subject.resource),
  ]);

const requestKey = (subject: AccessSubject): string =>
  JSON.stringify([accessKey(subject), subject.sessionId, subject.chain]);

function copyResource(input: GrantResource): GrantResource {
  if (input.kind === 'action') {
    const { kind, fingerprint } = input;
    if (!isText(fingerprint)) throw new GrantError('INVALID', 'A fingerprint is required');
    return { kind, fingerprint };
  }
  if (input.kind === 'site') {
    const { kind, site } = input;
    if (!isText(site)) throw new GrantError('INVALID', 'A site is required');
    return { kind, site };
  }
  if (input.kind !== 'destination') throw new GrantError('INVALID', 'Unknown resource');
  const { kind, host, port } = input;
  // One spelling per host: a second spelling must never look like another destination.
  if (!isText(host) || host !== host.toLowerCase().replace(/\.$/, ''))
    throw new GrantError('INVALID', 'The host must be in canonical form');
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new GrantError('INVALID', 'The port must be between 1 and 65535');
  return { kind, host, port };
}

export function copySummary({ facts, pageText }: GrantSummary): GrantSummary {
  if (!isText(facts) || (pageText !== undefined && !isText(pageText)))
    throw new GrantError('INVALID', 'A short summary is required');
  return Object.freeze({ facts, ...(pageText !== undefined ? { pageText } : {}) });
}

/** A checked copy, so that neither the caller nor a damaged file can change or widen it. */
export function copySubject(input: AccessSubject): AccessSubject {
  const { tenant, sessionId, action, chain } = input;
  if (![tenant, sessionId, action, chain].every(isText))
    throw new GrantError('INVALID', 'Tenant, session, action and policy chain are required');
  return {
    tenant,
    sessionId,
    action,
    chain,
    resource: Object.freeze(copyResource(input.resource)),
  };
}

/**
 * Requests for human decisions, and the grants they produce (ADR-036). In memory, and
 * synchronous throughout: each method is one atomic step, so a one-time grant cannot be
 * taken twice. Callers check roles; this checks tenants.
 */
export class GrantService {
  private readonly requests = new Map<string, GrantRequest>();
  /** Undecided and denied requests, so that asking again neither repeats nor reopens one. */
  private readonly openRequests = new Map<string, string>();
  private readonly grants = new Map<string, Grant>();
  /** Which request each grant answered, while that request is kept. */
  private readonly answered = new Map<string, string>();
  /** Ended here, but not yet in the journal: revoking again retries the record. */
  private readonly unrecorded = new Map<string, Grant>();
  private readonly journal: GrantJournal | undefined;
  private readonly options: Required<Omit<GrantServiceOptions, 'journal' | 'restored'>>;

  constructor({ journal, restored = [], ...options }: GrantServiceOptions) {
    this.journal = journal;
    for (const grant of restored) this.grants.set(grant.id, grant);
    this.options = {
      requestTtlMs: 15 * 60 * 1000,
      maxGrantTtlMs: DAY_MS,
      maxOpenPerSession: 20,
      maxRequestsPerTenant: 1000,
      maxRequests: 10_000,
      maxGrants: 1000,
      ...options,
    };
  }

  /** Ask a human. Asking again for the same thing returns the same request, denied ones included. */
  request(input: AccessSubject, text: GrantSummary, limits?: GrantLimits): GrantRequest {
    const subject = copySubject(input);
    if (limits && !this.canLimit(subject.resource, limits))
      throw new GrantError('INVALID', 'The limits are out of range');
    const summary = copySummary(text);
    this.dropExpired();
    const key = requestKey(subject);
    const existing = this.requests.get(this.openRequests.get(key) ?? '');
    if (existing) return existing;

    const open = [...this.openRequests.values()].filter(
      (id) => this.requests.get(id)?.sessionId === subject.sessionId
    );
    if (open.length >= this.options.maxOpenPerSession)
      throw new GrantError('QUOTA_EXCEEDED', 'This session has too many open requests');
    const full =
      this.requests.size >= this.options.maxRequests ||
      this.listRequests(subject.tenant).length >= this.options.maxRequestsPerTenant;
    if (full && !this.dropOldestApproved(subject.tenant))
      throw new GrantError('QUOTA_EXCEEDED', 'There are too many open requests');

    const now = this.options.now();
    const request: GrantRequest = Object.freeze({
      ...subject,
      summary,
      ...(limits ? { limits: Object.freeze({ ...limits }) } : {}),
      id: this.options.newId(),
      status: 'pending',
      createdAt: now,
      expiresAt: now + this.options.requestTtlMs,
    });
    this.requests.set(request.id, request);
    this.openRequests.set(key, request.id);
    return request;
  }

  getRequest(tenant: string, id: string): GrantRequest {
    this.dropExpired();
    const request = this.requests.get(id);
    if (request?.tenant !== tenant) throw new GrantError('NOT_FOUND', 'No such request');
    return request;
  }

  listRequests(tenant: string): GrantRequest[] {
    this.dropExpired();
    return [...this.requests.values()].filter((request) => request.tenant === tenant);
  }

  /** Record a human's decision, once. The caller has checked that `decidedBy` is an approver. */
  decide(
    tenant: string,
    id: string,
    decision: GrantDecision,
    decidedBy: string
  ): Grant | undefined {
    const request = this.getRequest(tenant, id);
    if (request.status !== 'pending')
      throw new GrantError('ALREADY_DECIDED', 'This request was already decided');
    if (!isText(decidedBy)) throw new GrantError('INVALID', 'A decision records who made it');
    if (decision.outcome === 'deny') {
      const at = this.options.now();
      const { summary } = request;
      const subject = copySubject(request);
      this.record({ type: 'denied', requestId: id, subject, summary, decidedBy, at });
      this.settle(request, 'denied');
      return undefined;
    }
    if (decision.outcome !== 'approve') throw new GrantError('INVALID', 'Unknown decision');
    const grant = this.grantFor(request, decision, decidedBy);
    this.record({ type: 'approved', requestId: id, grant });
    this.grants.set(grant.id, grant);
    this.settle(request, 'approved');
    this.answered.set(grant.id, id);
    // Once the grant is used up or expires, asking again is a new question.
    this.openRequests.delete(requestKey(request));
    return grant;
  }

  /** A grant that covers this access. One use of it is gone, if its uses are counted. */
  take(input: AccessSubject): Grant | undefined {
    const grant = this.find(input);
    if (grant === undefined) return undefined;
    const { id, usesLeft = Number.POSITIVE_INFINITY } = grant;
    if (grant.reach === 'once' || usesLeft <= 1) this.endGrant(id);
    else if (grant.usesLeft !== undefined)
      this.grants.set(id, Object.freeze({ ...grant, usesLeft: usesLeft - 1 }));
    return grant;
  }

  /** The grant that `take` would use, without using it. */
  find(input: AccessSubject): Grant | undefined {
    const subject = copySubject(input);
    this.dropExpired();
    const key = accessKey(subject);
    return [...this.grants.values()].find(
      (grant) =>
        accessKey(grant) === key &&
        (grant.reach === 'always' || grant.sessionId === subject.sessionId) &&
        // An action was approved under one policy. A destination is decided again on each use.
        (grant.resource.kind === 'destination' || grant.chain === subject.chain)
    );
  }

  listGrants(tenant: string): Grant[] {
    this.dropExpired();
    return [...this.grants.values()].filter((grant) => grant.tenant === tenant);
  }

  /** Ends a grant at once, even when that cannot be recorded. */
  revoke(tenant: string, id: string, decidedBy: string): Grant {
    if (!isText(decidedBy)) throw new GrantError('INVALID', 'A decision records who made it');
    this.dropExpired();
    const grant = this.grants.get(id) ?? this.unrecorded.get(id);
    if (grant?.tenant !== tenant) throw new GrantError('NOT_FOUND', 'No such grant');
    this.endGrant(id);
    this.unrecorded.set(id, grant);
    this.record(
      { type: 'revoked', grantId: id, tenant, decidedBy, at: this.options.now() },
      'The grant has ended, but until that is saved a restart could bring it back'
    );
    this.unrecorded.delete(id);
    return grant;
  }

  /** Everything that belongs to one session ends with it. `always` grants stay. */
  closeSession(sessionId: string): void {
    for (const request of this.requests.values())
      if (request.sessionId === sessionId) this.dropRequest(request);
    for (const grant of this.grants.values())
      if (grant.sessionId === sessionId && grant.reach !== 'always') this.endGrant(grant.id);
  }

  /**
   * What a person allowed was for the account that the session had then. Ends those approvals and
   * open questions, and returns how many. Addresses do not depend on the account, and denials stay.
   * `keep` names an action whose answers still hold.
   */
  signInChanged(sessionId: string, keep?: string): number {
    return this.forget(
      (asked) =>
        asked.sessionId === sessionId &&
        asked.resource.kind !== 'destination' &&
        asked.action !== keep
    );
  }

  /** What these actions were asked about has changed, so neither question nor approval fits it. */
  outdated(sessionId: string, actions: readonly string[]): number {
    return this.forget((asked) => asked.sessionId === sessionId && actions.includes(asked.action));
  }

  private forget(mine: (subject: AccessSubject) => boolean): number {
    this.dropExpired();
    const open = [...this.requests.values()].filter((r) => mine(r) && r.status === 'pending');
    for (const request of open) this.dropRequest(request);
    const given = [...this.grants.values()].filter(mine);
    for (const grant of given) this.endGrant(grant.id);
    return open.length + given.length;
  }

  /** The answer stays for a full period: a denial holds, and a waiting agent can read it. */
  private settle(request: GrantRequest, status: 'approved' | 'denied'): void {
    const expiresAt = this.options.now() + this.options.requestTtlMs;
    this.requests.set(request.id, Object.freeze({ ...request, status, expiresAt }));
  }

  /** Written first: what is not on record does not take effect. */
  private record(record: GrantRecord, problem = 'The decision could not be saved'): void {
    try {
      this.journal?.append(record);
    } catch (cause) {
      throw new GrantError('NOT_RECORDED', problem, { cause });
    }
  }

  private canLimit({ kind }: GrantResource, { uses, lifetimeMs }: GrantLimits): boolean {
    const whole = [uses, lifetimeMs].every((limit) => Number.isSafeInteger(limit) && limit > 0);
    return kind === 'site' && whole && lifetimeMs <= this.options.maxGrantTtlMs;
  }

  private grantFor(
    request: GrantRequest,
    decision: Extract<GrantDecision, { outcome: 'approve' }>,
    decidedBy: string
  ): Grant {
    const { reach, expiresInMs } = decision;
    const reaches = reachesOf(request.resource);
    if (!reaches.some((possible) => possible === reach))
      throw new GrantError('INVALID', `This can only be allowed for: ${reaches.join(' or ')}`);
    const { limits } = request;
    const longest = limits?.lifetimeMs ?? this.options.maxGrantTtlMs;
    const usual = { once: this.options.requestTtlMs, session: longest };
    const lifetime = expiresInMs ?? (reach === 'always' ? undefined : usual[reach]);
    if (
      lifetime !== undefined &&
      (!Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > longest)
    )
      throw new GrantError('INVALID', 'The lifetime is out of range');
    if (this.grants.size >= this.options.maxGrants)
      throw new GrantError('QUOTA_EXCEEDED', 'There are too many grants');
    const { tenant, sessionId, action, resource, chain, summary } = request;
    const now = this.options.now();
    return Object.freeze({
      tenant,
      sessionId,
      action,
      resource,
      chain,
      summary,
      id: this.options.newId(),
      reach,
      ...(limits ? { usesLeft: limits.uses } : {}),
      decidedBy,
      createdAt: now,
      ...(lifetime !== undefined ? { expiresAt: now + lifetime } : {}),
    });
  }

  /** An agent that is still waiting must not be told to go ahead on a grant that is gone. */
  private endGrant(id: string): void {
    this.grants.delete(id);
    const request = this.requests.get(this.answered.get(id) ?? '');
    this.answered.delete(id);
    if (request) this.requests.set(request.id, Object.freeze({ ...request, status: 'ended' }));
  }

  private dropExpired(): void {
    const now = this.options.now();
    for (const request of this.requests.values())
      if (request.expiresAt <= now) this.dropRequest(request);
    for (const grant of this.grants.values())
      if (grant.expiresAt !== undefined && grant.expiresAt <= now) this.endGrant(grant.id);
  }

  private dropRequest(request: GrantRequest): void {
    this.requests.delete(request.id);
    const key = requestKey(request);
    if (this.openRequests.get(key) === request.id) this.openRequests.delete(key);
  }

  /** These are kept only so that a waiting agent can read the answer. */
  private dropOldestApproved(tenant: string): boolean {
    for (const request of this.requests.values())
      if (request.tenant === tenant && ['approved', 'ended'].includes(request.status)) {
        this.dropRequest(request);
        return true;
      }
    return false;
  }
}
