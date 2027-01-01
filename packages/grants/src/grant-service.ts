/** What is asked for: a place to connect to, or one exact action. */
export type GrantResource =
  | { readonly kind: 'destination'; readonly host: string; readonly port: number }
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

export interface GrantRequest extends AccessSubject {
  readonly id: string;
  readonly status: 'pending' | 'approved' | 'denied';
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface Grant extends AccessSubject {
  readonly id: string;
  readonly reach: GrantReach;
  readonly decidedBy: string;
  readonly createdAt: number;
  /** Absent only for `always`. */
  readonly expiresAt?: number;
}

export type GrantDecision =
  | { readonly outcome: 'deny' }
  | { readonly outcome: 'approve'; readonly reach: GrantReach; readonly expiresInMs?: number };

export type GrantErrorCode = 'NOT_FOUND' | 'ALREADY_DECIDED' | 'INVALID' | 'QUOTA_EXCEEDED';

export class GrantError extends Error {
  constructor(
    readonly code: GrantErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'GrantError';
  }
}

export interface GrantServiceOptions {
  readonly now: () => number;
  /** Ids name a record. They carry no authority, but must not repeat. */
  readonly newId: () => string;
  readonly requestTtlMs?: number;
  readonly maxGrantTtlMs?: number;
  readonly maxOpenPerSession?: number;
  readonly maxRequests?: number;
  readonly maxGrants?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const resourceKey = (resource: GrantResource): readonly unknown[] =>
  resource.kind === 'destination' ? [resource.host, resource.port] : [resource.fingerprint];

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

function copySubject(input: AccessSubject): AccessSubject {
  const { tenant, sessionId, action, chain } = input;
  if (![tenant, sessionId, action, chain].every((value) => typeof value === 'string' && value))
    throw new GrantError('INVALID', 'Tenant, session, action and policy chain are required');
  const resource: GrantResource = { ...input.resource };
  if (resource.kind === 'destination') {
    // One spelling per host: a second spelling must never look like another destination.
    if (!resource.host || resource.host !== resource.host.toLowerCase().replace(/\.$/, ''))
      throw new GrantError('INVALID', 'The host must be in canonical form');
    if (!Number.isInteger(resource.port) || resource.port < 1 || resource.port > 65_535)
      throw new GrantError('INVALID', 'The port must be between 1 and 65535');
  } else if (!resource.fingerprint) throw new GrantError('INVALID', 'A fingerprint is required');
  return { tenant, sessionId, action, chain, resource: Object.freeze(resource) };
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
  private readonly options: Required<GrantServiceOptions>;

  constructor(options: GrantServiceOptions) {
    this.options = {
      requestTtlMs: 15 * 60 * 1000,
      maxGrantTtlMs: DAY_MS,
      maxOpenPerSession: 20,
      maxRequests: 1000,
      maxGrants: 1000,
      ...options,
    };
  }

  /** Ask a human. Asking again for the same thing returns the same request, denied ones included. */
  request(input: AccessSubject): GrantRequest {
    const subject = copySubject(input);
    this.dropExpired();
    const key = requestKey(subject);
    const existing = this.requests.get(this.openRequests.get(key) ?? '');
    if (existing) return existing;

    const open = [...this.openRequests.values()].filter(
      (id) => this.requests.get(id)?.sessionId === subject.sessionId
    );
    if (open.length >= this.options.maxOpenPerSession)
      throw new GrantError('QUOTA_EXCEEDED', 'This session has too many open requests');
    if (this.requests.size >= this.options.maxRequests && !this.dropOldestApproved())
      throw new GrantError('QUOTA_EXCEEDED', 'There are too many open requests');

    const now = this.options.now();
    const request: GrantRequest = Object.freeze({
      ...subject,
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
    if (decision.outcome === 'deny') {
      this.requests.set(id, Object.freeze({ ...request, status: 'denied' }));
      return undefined;
    }
    if (decision.outcome !== 'approve') throw new GrantError('INVALID', 'Unknown decision');
    const grant = this.grantFor(request, decision, decidedBy);
    this.grants.set(grant.id, grant);
    this.requests.set(id, Object.freeze({ ...request, status: 'approved' }));
    // Once the grant is used up or expires, asking again is a new question.
    this.openRequests.delete(requestKey(request));
    return grant;
  }

  /** A grant that covers this access, used up if it was for one time. */
  take(input: AccessSubject): Grant | undefined {
    const subject = copySubject(input);
    this.dropExpired();
    const key = accessKey(subject);
    const matches = [...this.grants.values()].filter(
      (grant) =>
        accessKey(grant) === key &&
        (grant.reach === 'always' || grant.sessionId === subject.sessionId) &&
        // An action was approved under one policy. A destination is decided again on each use.
        (grant.resource.kind === 'destination' || grant.chain === subject.chain)
    );
    // Keep a one-time grant while a lasting one covers the access.
    const grant = matches.find(({ reach }) => reach !== 'once') ?? matches[0];
    if (grant?.reach === 'once') this.grants.delete(grant.id);
    return grant;
  }

  listGrants(tenant: string): Grant[] {
    this.dropExpired();
    return [...this.grants.values()].filter((grant) => grant.tenant === tenant);
  }

  revoke(tenant: string, id: string): Grant {
    this.dropExpired();
    const grant = this.grants.get(id);
    if (grant?.tenant !== tenant) throw new GrantError('NOT_FOUND', 'No such grant');
    this.grants.delete(id);
    return grant;
  }

  /** Everything that belongs to one session ends with it. `always` grants stay. */
  closeSession(sessionId: string): void {
    for (const request of this.requests.values())
      if (request.sessionId === sessionId) this.dropRequest(request);
    for (const grant of this.grants.values())
      if (grant.sessionId === sessionId && grant.reach !== 'always') this.grants.delete(grant.id);
  }

  private grantFor(
    request: GrantRequest,
    decision: Extract<GrantDecision, { outcome: 'approve' }>,
    decidedBy: string
  ): Grant {
    const { reach, expiresInMs } = decision;
    if (!decidedBy) throw new GrantError('INVALID', 'A grant records who decided');
    if (!['once', 'session', 'always'].includes(reach))
      throw new GrantError('INVALID', 'Unknown reach');
    if (reach === 'always' && request.resource.kind === 'action')
      throw new GrantError('INVALID', 'One exact action cannot be allowed always');
    const lifetime = expiresInMs ?? (reach === 'always' ? undefined : this.options.maxGrantTtlMs);
    if (
      lifetime !== undefined &&
      (!Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > this.options.maxGrantTtlMs)
    )
      throw new GrantError('INVALID', 'The lifetime is out of range');
    if (this.grants.size >= this.options.maxGrants)
      throw new GrantError('QUOTA_EXCEEDED', 'There are too many grants');
    const { tenant, sessionId, action, resource, chain } = request;
    const now = this.options.now();
    return Object.freeze({
      tenant,
      sessionId,
      action,
      resource,
      chain,
      id: this.options.newId(),
      reach,
      decidedBy,
      createdAt: now,
      ...(lifetime !== undefined ? { expiresAt: now + lifetime } : {}),
    });
  }

  private dropExpired(): void {
    const now = this.options.now();
    for (const request of this.requests.values())
      if (request.expiresAt <= now) this.dropRequest(request);
    for (const grant of this.grants.values())
      if (grant.expiresAt !== undefined && grant.expiresAt <= now) this.grants.delete(grant.id);
  }

  private dropRequest(request: GrantRequest): void {
    this.requests.delete(request.id);
    const key = requestKey(request);
    if (this.openRequests.get(key) === request.id) this.openRequests.delete(key);
  }

  /** Approved requests are kept only so that a waiting agent can read the answer. */
  private dropOldestApproved(): boolean {
    for (const request of this.requests.values())
      if (request.status === 'approved') {
        this.dropRequest(request);
        return true;
      }
    return false;
  }
}
