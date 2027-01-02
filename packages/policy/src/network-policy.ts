/**
 * Network Policy Enforcement
 *
 * Provides SSRF defense and network egress policy enforcement
 * with configurable security rules and comprehensive logging.
 */

import { BlockList, isIP } from 'node:net';
import { canonicalHostname, policyHost, RingBuffer, usableHost } from '@agentbrowser/core';
import { classifyIPAddress, isLoopbackName, isMetadataHostname } from './ip-address.js';

export interface NetworkPolicyOptions {
  blockLoopback?: boolean;
  blockPrivateIPs?: boolean;
  /** Operator-owned private CIDR exceptions; never bypass loopback, metadata or host rules. */
  allowedPrivateCIDRs?: string[];
  blockMetadata?: boolean;
  maxRedirects?: number;
  maxResponseSize?: number;
  enableLogging?: boolean;
  /**
   * Bound on the request log (TD-BROWSER-9, A4): previously fully unbounded
   * when `enableLogging` was on - every checked request stayed for the life
   * of the process. Oldest entries are evicted first once the cap is hit.
   */
  maxLogEntries?: number;
  /**
   * Who decides the loopback and private exceptions (TD-BROWSER-15 phase 1).
   * An injected hook is authoritative: `getConfig()` still reports the flags and
   * CIDRs it was constructed with, which a caller must keep consistent with it.
   * Consulted only when the corresponding block is on. Default: never allow
   * loopback; allow private only when `allowedPrivateCIDRs` covers every source.
   * Metadata is never an exception.
   */
  exceptions?: EgressExceptions;
}

/** What an egress exception is asked about. */
export interface EgressExceptionContext {
  /** The hostname as requested, or one resolved address. */
  phase: 'hostname' | 'resolved';
  target: string;
  /** `loopback` and/or `private` (an address can be both, e.g. `::1`). */
  addressClasses: Array<'loopback' | 'private'>;
  /** What makes it private: the address as written and each private embedded IPv4. */
  privateSources: Array<{ address: string; type: 'ipv4' | 'ipv6' }>;
  /** The hostname the request named, in both phases; absent when the caller did not say. */
  host?: string;
  /** The effective destination port; absent when the caller did not say. */
  port?: number;
  /**
   * TD-BROWSER-15 phase 4: the session's tenant, injected by the service when
   * it binds an authorizer to a session. NetworkPolicy never sets it; the
   * oracle's contexts carry none, so both sides of the equivalence stay
   * identical.
   */
  tenantId?: string;
}

/** The operator-chosen egress exceptions, answerable by an Authorizer. */
export interface EgressExceptions {
  allowLoopback(context: EgressExceptionContext): boolean;
  allowPrivate(context: EgressExceptionContext): boolean;
  /**
   * Whether the operator lets this destination be reached at all, asked of every
   * destination the blocks above admit. Absent: no operator rule can refuse one.
   */
  allowRequest?(context: EgressExceptionContext): boolean;
  /**
   * Whether nothing forbids this destination, so that it is allowed once the operator says yes:
   * a rule wants them asked, or with `orUnruled`, no rule speaks about a local address.
   * Absent: assume that it is forbidden.
   */
  mayAsk?(context: EgressExceptionContext, orUnruled: boolean): boolean;
  /** The most bytes that a response may have now. Undefined: what the options say. */
  responseLimit?(): number | undefined;
}

/** What a resolved address was looked up for. */
export interface EgressDestination {
  readonly hostname: string;
  readonly port?: number;
}

export interface NetworkRequest {
  hostname: string;
  url?: string;
  timestamp?: number;
}

/** TCP-only authorization: never substitute a fabricated URL for a request. */
export interface DestinationPolicy {
  checkDestination(destination: Readonly<{ hostname: string; port: number }>): Promise<void>;
  checkResolvedAddresses(
    addresses: readonly string[],
    destination?: EgressDestination
  ): Promise<void>;
}

export interface GatewayPolicyOptions {
  allowedPorts?: readonly number[];
}

export interface GatewayPolicySnapshot<T = NetworkPolicy> {
  readonly requestPolicy: T;
  readonly destinationPolicy: DestinationPolicy;
  readonly coverage: 'tcp-destination-only';
}

export interface NetworkResponse {
  headers?: Record<string, string>;
}

export interface RedirectRequest {
  url: string;
  hostname?: string;
}

export interface LogEntry {
  timestamp: number;
  hostname: string;
  url?: string | undefined;
  action: string;
  details?: Record<string, unknown> | undefined;
}

export class NetworkPolicyError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable = false,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'NetworkPolicyError';
    if (['POLICY_DENIED', 'RESPONSE_TOO_LARGE', 'MAX_REDIRECTS', 'REDIRECT_LOOP'].includes(code))
      this.details = { ...details, reason: 'egress_policy' };
  }
}

/**
 * Network Policy enforcer for SSRF defense and safety
 */
export class NetworkPolicy {
  private readonly options: Required<Omit<NetworkPolicyOptions, 'exceptions'>>;
  private allowedPrivate: BlockList;
  private exceptions: EgressExceptions;
  /** Only an injected hook is shared with snapshots; the default is rebuilt per copy. */
  private customExceptions: EgressExceptions | undefined;
  private responseLimitChosen: boolean;
  private readonly logs: RingBuffer<LogEntry>;

  constructor(options: NetworkPolicyOptions = {}) {
    const allowed = compilePrivateCIDRs(
      options.allowedPrivateCIDRs === undefined ? [] : options.allowedPrivateCIDRs
    );
    this.allowedPrivate = allowed.ranges;
    this.options = {
      blockLoopback: options.blockLoopback ?? false,
      blockPrivateIPs: options.blockPrivateIPs ?? false,
      allowedPrivateCIDRs: allowed.cidrs,
      blockMetadata: options.blockMetadata ?? false,
      maxRedirects: options.maxRedirects ?? 10,
      maxResponseSize: options.maxResponseSize ?? 10 * 1024 * 1024, // 10MB default
      enableLogging: options.enableLogging ?? false,
      maxLogEntries: options.maxLogEntries ?? 10_000,
    };

    // Validate configuration
    if (this.options.maxRedirects < 0) {
      throw new Error('maxRedirects must be non-negative');
    }

    this.responseLimitChosen = options.maxResponseSize !== undefined;
    this.logs = new RingBuffer({ capacity: this.options.maxLogEntries });
    this.customExceptions = options.exceptions;
    this.exceptions = options.exceptions ?? this.defaultExceptions();
  }

  /** Whether somebody set the limit for responses, or it is only the default. */
  get limitsResponses(): boolean {
    return this.responseLimitChosen || this.exceptions.responseLimit?.() !== undefined;
  }

  private get responseLimit(): number {
    return this.exceptions.responseLimit?.() ?? this.options.maxResponseSize;
  }

  /** Today's rules: no loopback exception; private only within the operator CIDRs. */
  /**
   * An operator exception must cover every source of privateness: the address
   * as written, and each private IPv4 it embeds. So an IPv4 CIDR admits that
   * IPv4 behind NAT64/6to4/SIIT too, and an IPv6 wrapper CIDR such as
   * 64:ff9b::/96 never grants the private IPv4 inside it. CIDRs covering the
   * IPv4-mapped space (::/0, ::ffff:0:0/96, ::ffff:a.b.c.d/n) DO cover IPv4:
   * Node's BlockList checks an IPv4 address as ::ffff:a.b.c.d against IPv6 rules.
   */
  private defaultExceptions(): EgressExceptions {
    return {
      allowLoopback: () => false,
      allowPrivate: ({ privateSources }) =>
        privateSources.every((source) => this.allowedPrivate.check(source.address, source.type)),
    };
  }

  private exceptionContext(
    phase: EgressExceptionContext['phase'],
    target: string,
    address: ReturnType<typeof classifyIPAddress>,
    destination: EgressDestination | undefined,
    loopbackByName = false
  ): EgressExceptionContext {
    const addressClasses: EgressExceptionContext['addressClasses'] = [];
    if (address?.loopback || loopbackByName) addressClasses.push('loopback');
    if (address?.privateIP) addressClasses.push('private');
    return {
      phase,
      target,
      addressClasses,
      privateSources: address?.privateSources ?? [],
      ...(destination !== undefined ? { host: policyHost(destination.hostname) } : {}),
      ...(destination?.port !== undefined ? { port: destination.port } : {}),
    };
  }

  /** The operator's own refusal, asked last so a fixed block keeps its own rule id. */
  private checkOperatorRule(context: EgressExceptionContext): void {
    if (this.exceptions.allowRequest === undefined) return;
    if (this.exceptions.allowRequest(context) === true) return;
    throw new NetworkPolicyError(
      'POLICY_DENIED',
      `Operator policy forbids requests to ${context.host ?? context.target}`,
      false,
      { hostname: context.host ?? context.target, rule: 'requestForbidden' }
    );
  }

  /**
   * Check if a network request is allowed by policy
   */
  async checkRequest(request: NetworkRequest): Promise<void> {
    const { hostname } = request;
    const port = effectivePort(request.url);
    this.checkDestinationHost({ hostname, ...(port !== undefined ? { port } : {}) });
    if (this.options.enableLogging) this.logRequest({ ...request, action: 'allowed' });
  }

  /** For a connection of which only host and port are known, such as a tunnel. */
  async checkDestination(destination: Readonly<{ hostname: string; port: number }>): Promise<void> {
    this.checkDestinationHost(destination);
  }

  private checkDestinationHost(destination: EgressDestination): void {
    const hostname = canonicalHostname(destination.hostname);
    const address = classifyIPAddress(hostname);
    // Do not fall through as a DNS name after rejecting malformed IP syntax.
    // Raw dotted quads with leading zeroes are ambiguous; URL callers already
    // supply WHATWG-normalized hosts, while raw policy callers must be explicit.
    if (!address && (/[:[\]%]/.test(hostname) || /^\d+(?:\.\d+){3}$/.test(hostname))) {
      throw new NetworkPolicyError('POLICY_DENIED', 'Invalid or scoped IP hostname', false, {
        rule: 'requestAddressInvalid',
      });
    }

    const loopbackByName = isLoopbackName(hostname);
    const context = this.exceptionContext(
      'hostname',
      hostname,
      address,
      destination,
      loopbackByName
    );
    if (
      this.options.blockLoopback &&
      (address?.loopback || loopbackByName) &&
      this.exceptions.allowLoopback(context) !== true
    ) {
      throw new NetworkPolicyError(
        'POLICY_DENIED',
        `Loopback addresses are blocked: ${hostname}`,
        false,
        { hostname, rule: 'blockLoopback' }
      );
    }

    if (
      this.options.blockPrivateIPs &&
      context.privateSources.length > 0 &&
      this.exceptions.allowPrivate(context) !== true
    ) {
      throw new NetworkPolicyError(
        'POLICY_DENIED',
        `Private IP addresses are blocked: ${hostname}`,
        false,
        { hostname, rule: 'blockPrivateIPs' }
      );
    }

    if (this.options.blockMetadata && (address?.metadata || isMetadataHostname(hostname))) {
      throw new NetworkPolicyError(
        'POLICY_DENIED',
        `Cloud metadata endpoints are blocked: ${hostname}`,
        false,
        { hostname, rule: 'blockMetadata' }
      );
    }
    this.checkOperatorRule(context);
  }

  /**
   * Check if a redirect chain is allowed
   */
  async checkRedirectChain(requests: RedirectRequest[]): Promise<void> {
    if (requests.length > this.options.maxRedirects) {
      throw new NetworkPolicyError(
        'MAX_REDIRECTS',
        `Redirect chain exceeds maximum limit of ${this.options.maxRedirects}`,
        false,
        { count: requests.length, max: this.options.maxRedirects }
      );
    }

    // Check for redirect loops
    const seenUrls = new Set<string>();
    for (const request of requests) {
      if (seenUrls.has(request.url)) {
        throw new NetworkPolicyError(
          'REDIRECT_LOOP',
          `Redirect loop detected: ${request.url}`,
          false,
          { url: request.url }
        );
      }
      seenUrls.add(request.url);
    }
  }

  /**
   * DNS-rebinding gate: validate every resolved address against the
   * loopback/private/metadata IP checks, regardless of the hostname.
   */
  async checkResolvedAddresses(
    addresses: string[],
    destination?: EgressDestination
  ): Promise<void> {
    if (addresses.length === 0) {
      throw new NetworkPolicyError('POLICY_DENIED', 'No resolved addresses', false, {
        rule: 'resolvedAddressInvalid',
      });
    }
    for (const address of addresses) {
      const classification = classifyIPAddress(address);
      if (!classification) {
        throw new NetworkPolicyError('POLICY_DENIED', 'Invalid or scoped resolved address', false, {
          rule: 'resolvedAddressInvalid',
        });
      }
      const context = this.exceptionContext('resolved', address, classification, destination);
      if (
        this.options.blockLoopback &&
        classification.loopback &&
        this.exceptions.allowLoopback(context) !== true
      ) {
        throw new NetworkPolicyError(
          'POLICY_DENIED',
          `Resolved address is loopback (DNS rebinding): ${address}`,
          false,
          { address, rule: 'resolvedLoopback' }
        );
      }
      if (
        this.options.blockPrivateIPs &&
        context.privateSources.length > 0 &&
        this.exceptions.allowPrivate(context) !== true
      ) {
        throw new NetworkPolicyError(
          'POLICY_DENIED',
          `Resolved address is private (DNS rebinding): ${address}`,
          false,
          { address, rule: 'resolvedPrivate' }
        );
      }
      if (this.options.blockMetadata && classification.metadata) {
        throw new NetworkPolicyError(
          'POLICY_DENIED',
          `Resolved address is a metadata endpoint: ${address}`,
          false,
          { address, rule: 'resolvedMetadata' }
        );
      }
      this.checkOperatorRule(context);
    }
  }

  /**
   * Check if response size is within limits
   */
  async checkResponse(response: NetworkResponse): Promise<void> {
    const contentLength = response.headers?.['content-length'];

    if (contentLength !== undefined) {
      const size = Number.parseInt(contentLength, 10);

      if (!Number.isNaN(size) && size > this.responseLimit) {
        throw new NetworkPolicyError(
          'RESPONSE_TOO_LARGE',
          `Response size ${size} bytes exceeds maximum ${this.responseLimit} bytes`,
          false,
          { size, max: this.responseLimit }
        );
      }
    }
  }

  /** Actual decoded bytes, including chunked and compressed responses. */
  async checkBodySize(bytes: number): Promise<void> {
    if (!Number.isFinite(bytes) || bytes < 0 || bytes > this.responseLimit) {
      throw new NetworkPolicyError('POLICY_DENIED', 'Response exceeds the actual-byte cap', false, {
        rule: 'responseBodySize',
        size: bytes,
        max: this.responseLimit,
      });
    }
  }

  /**
   * Log a network request
   */
  logRequest(
    request: NetworkRequest & { action?: string; details?: Record<string, unknown> }
  ): void {
    if (!this.options.enableLogging) {
      return;
    }

    this.logs.push({
      timestamp: request.timestamp ?? Date.now(),
      hostname: request.hostname,
      url: request.url || undefined,
      action: request.action ?? 'logged',
      details: request.details,
    });
  }

  /**
   * Get all logged requests
   */
  getLogs(): LogEntry[] {
    return this.logs.toArray();
  }

  /**
   * Clear all logs
   */
  clearLogs(): void {
    this.logs.clear();
  }

  /**
   * Get current policy configuration
   */
  getConfig(): Readonly<NetworkPolicyOptions> {
    return { ...this.options, allowedPrivateCIDRs: [...this.options.allowedPrivateCIDRs] };
  }

  /** Fixed session-generation rules, without multiplying raw request-log buffers. */
  snapshot(): NetworkPolicy {
    // An inherited config-only clone must never silently drop a custom deny.
    // Custom policies must explicitly implement their own immutable snapshot.
    if (
      Object.getPrototypeOf(this) !== NetworkPolicy.prototype ||
      [
        'checkRequest',
        'checkResolvedAddresses',
        'checkResponse',
        'checkBodySize',
        'checkRedirectChain',
      ].some((name) => Object.hasOwn(this, name))
    ) {
      throw new NetworkPolicyError(
        'ENGINE_UNSUPPORTED',
        'Custom policy requires an immutable snapshot implementation'
      );
    }
    const snapshot = new NetworkPolicy({
      ...this.options,
      enableLogging: false,
      maxLogEntries: 1,
      ...(this.customExceptions ? { exceptions: this.customExceptions } : {}),
    });
    Object.freeze(snapshot.options);
    return snapshot;
  }

  /** A copy of these rules that one session owns, with its own way to answer exceptions. */
  withExceptions(change: (current: EgressExceptions) => EgressExceptions): NetworkPolicy {
    const copy = this.snapshot();
    if (copy === this) throw new Error('A session needs its own copy of the network policy');
    const exceptions = change(copy.exceptions);
    copy.customExceptions = exceptions;
    copy.exceptions = exceptions;
    return copy;
  }

  /** Explicit trusted opt-in; custom rules require their own conservative adapter. */
  snapshotForGateway(options: GatewayPolicyOptions = {}): GatewayPolicySnapshot {
    assertGatewayBuiltin(this, NetworkPolicy.prototype);
    const allowedPorts = portGate(options.allowedPorts);
    // Do not dispatch overridable snapshot/getConfig methods or infer that a
    // download snapshot confers gateway capability. Both views share this copy.
    const snapshot = new NetworkPolicy({
      ...this.options,
      enableLogging: false,
      maxLogEntries: 1,
      ...(this.customExceptions ? { exceptions: this.customExceptions } : {}),
    });
    Object.freeze(snapshot.options);
    const checkHost = snapshot.checkDestinationHost.bind(snapshot);
    const checkAddresses = snapshot.checkResolvedAddresses.bind(snapshot);
    const destinationPolicy: DestinationPolicy = Object.freeze({
      async checkDestination({ hostname, port }: Readonly<{ hostname: string; port: number }>) {
        allowedPorts(port);
        checkHost({ hostname: hostname.toLowerCase(), port });
      },
      checkResolvedAddresses: (addresses: readonly string[], destination?: EgressDestination) =>
        checkAddresses([...addresses], destination),
    });
    Object.freeze(snapshot);
    return Object.freeze({
      requestPolicy: snapshot,
      destinationPolicy,
      coverage: 'tcp-destination-only',
    });
  }

  /**
   * Update policy configuration
   */
  updateConfig(options: Partial<NetworkPolicyOptions>): void {
    if (options.maxResponseSize !== undefined) this.responseLimitChosen = true;
    if (options.maxRedirects !== undefined && options.maxRedirects < 0) {
      throw new Error('maxRedirects must be non-negative');
    }

    // Validate the entire update before mutating anything. Frozen snapshots reject
    // the assignment before their compiled range set can change.
    const allowed =
      options.allowedPrivateCIDRs !== undefined
        ? compilePrivateCIDRs(options.allowedPrivateCIDRs)
        : undefined;
    const { exceptions, ...rest } = options;
    // An injected hook owns the exception decisions. Changing the flags or CIDRs
    // underneath it would split what getConfig() reports from what is enforced.
    if (
      this.customExceptions !== undefined &&
      exceptions === undefined &&
      // Key presence, not value: `{ blockLoopback: undefined }` would otherwise
      // slip past and switch the block off.
      ('blockLoopback' in rest || 'blockPrivateIPs' in rest || 'allowedPrivateCIDRs' in rest)
    ) {
      throw new Error(
        'Loopback and private exceptions are owned by the injected hook; replace the hook instead'
      );
    }
    Object.assign(this.options, rest, {
      allowedPrivateCIDRs: allowed?.cidrs ?? this.options.allowedPrivateCIDRs,
    });
    if (allowed) this.allowedPrivate = allowed.ranges;
    if (exceptions !== undefined) {
      this.customExceptions = exceptions;
      this.exceptions = exceptions;
    }
  }
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  'http:': 80,
  'ws:': 80,
  'https:': 443,
  'wss:': 443,
};

/** The port a URL connects to; undefined when it is absent, malformed or has no network port. */
export function effectivePort(url: string | undefined): number | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const { port, protocol } = new URL(url);
  return port === '' ? DEFAULT_PORTS[protocol] : Number(port);
}

/**
 * Strict CIDR syntax (no implicit prefix, DNS names, scoped literals or numeric
 * coercion), compiled into a matcher. Shared with the legacy Authorizer.
 */
export function compilePrivateCIDRs(input: string[]): { cidrs: string[]; ranges: BlockList } {
  if (!Array.isArray(input)) throw new Error('allowedPrivateCIDRs must be an array of CIDRs');
  const cidrs = [...input];
  const ranges = new BlockList();
  for (const cidr of cidrs) {
    const match = typeof cidr === 'string' ? /^([^/%]+)\/(0|[1-9]\d*)$/.exec(cidr) : null;
    const subnet = match?.[1] ?? '';
    const family = isIP(subnet);
    const prefix = Number(match?.[2]);
    if (
      match?.[0] !== cidr ||
      !family ||
      !Number.isInteger(prefix) ||
      prefix < 0 ||
      prefix > (family === 4 ? 32 : 128)
    ) {
      // Do not echo arbitrary operator input into startup logs.
      throw new Error('Invalid allowedPrivateCIDRs CIDR: expected an IP address and valid prefix');
    }
    ranges.addSubnet(subnet, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  Object.freeze(cidrs);
  return { cidrs, ranges };
}

// ---------------------------------------------------------------------------
// Per-session host policy (composite over the base NetworkPolicy)
// ---------------------------------------------------------------------------

export interface SessionHostRules {
  /** Hosts the session may reach. When set, the list is exhaustive: everything
   * else is denied. A bare entry that names a bounded domain ("example.com",
   * "id.example.com") covers that host AND its whole subtree — the operator
   * intent behind "allow example.com" is the site, not one hostname. Entries
   * that cannot be bounded (IP literals, public suffixes like "github.io",
   * unlisted/internal names) stay exact-only. An explicit dot entry
   * (".example.com") keeps subdomains-only semantics (apex excluded). */
  allowedHosts?: string[];
  /** Hosts denied on top of the base policy. Bare bounded domains deny the
   * whole subtree (symmetric with the allowlist). */
  blockedHosts?: string[];
}

/**
 * Chains per-session allow/blocked host rules over the base NetworkPolicy.
 * Session rules can only RESTRICT, never weaken: the base policy always
 * runs. Satisfies the engine RequestPolicy port structurally.
 */
export class SessionHostPolicy {
  private readonly hosts: HostRules;

  constructor(
    private readonly base: NetworkPolicy,
    rules: SessionHostRules
  ) {
    this.hosts = new HostRules(rules);
  }

  async checkResponse(response: { headers?: Record<string, string> }): Promise<void> {
    await this.base.checkResponse({
      ...(response.headers !== undefined ? { headers: response.headers } : {}),
    });
  }

  async checkBodySize(bytes: number): Promise<void> {
    await this.base.checkBodySize(bytes);
  }
  async checkRedirectChain(requests: RedirectRequest[]): Promise<void> {
    await this.base.checkRedirectChain(requests);
  }
  async checkResolvedAddresses(
    addresses: string[],
    destination?: EgressDestination
  ): Promise<void> {
    await this.base.checkResolvedAddresses(addresses, destination);
  }

  async checkRequest(request: { hostname: string; url?: string }): Promise<void> {
    const hostname = request.hostname.toLowerCase();
    this.hosts.check(hostname);
    await this.base.checkRequest({
      hostname,
      ...(request.url !== undefined ? { url: request.url } : {}),
    });
  }

  async checkDestination({
    hostname,
    port,
  }: Readonly<{ hostname: string; port: number }>): Promise<void> {
    const host = hostname.toLowerCase();
    this.hosts.check(host);
    await this.base.checkDestination({ hostname: host, port });
  }

  snapshotForGateway(options: GatewayPolicyOptions = {}): GatewayPolicySnapshot<SessionHostPolicy> {
    assertGatewayBuiltin(this, SessionHostPolicy.prototype);
    const allowedPorts = portGate(options.allowedPorts);
    const pair = this.base.snapshotForGateway(options);
    if (
      pair?.coverage !== 'tcp-destination-only' ||
      ![
        'checkRequest',
        'checkResolvedAddresses',
        'checkResponse',
        'checkBodySize',
        'checkRedirectChain',
      ].every((name) => typeof pair.requestPolicy?.[name as keyof NetworkPolicy] === 'function') ||
      typeof pair.destinationPolicy?.checkDestination !== 'function' ||
      typeof pair.destinationPolicy.checkResolvedAddresses !== 'function'
    ) {
      throw new NetworkPolicyError(
        'ENGINE_UNSUPPORTED',
        'Invalid immutable gateway policy capability'
      );
    }
    const requestPolicy = new SessionHostPolicy(pair.requestPolicy, this.hosts.rules());
    const checkDestination = pair.destinationPolicy.checkDestination.bind(pair.destinationPolicy);
    const checkResolvedAddresses = pair.destinationPolicy.checkResolvedAddresses.bind(
      pair.destinationPolicy
    );
    const hosts = this.hosts;
    Object.freeze(requestPolicy);
    return Object.freeze({
      requestPolicy,
      coverage: 'tcp-destination-only',
      destinationPolicy: Object.freeze({
        async checkDestination({ hostname, port }: Readonly<{ hostname: string; port: number }>) {
          allowedPorts(port);
          const normalized = hostname.toLowerCase();
          hosts.check(normalized);
          await checkDestination({ hostname: normalized, port });
        },
        checkResolvedAddresses,
      }),
    });
  }
}

/**
 * A bare allow/block entry expands to its subtree only when it names a bounded
 * domain: on the pinned public-suffix list (tldts, private section in force,
 * same machinery as the cookie-domain relation), not an IP literal, no port,
 * no trailing dot. This is what keeps the smart default from ever widening
 * across sites: "github.io" is a public suffix, so it stays exact-only and
 * can never cover a sibling tenant; "badexample.com" never matches
 * "example.com" (the match is label-boundary, not a raw endsWith).
 */
function subtreeExpandable(host: string): boolean {
  return usableHost(host).ok;
}

/** Single immutable host predicate shared by request and destination views. */
/** URLs put IPv6 addresses in brackets, and connections do not. */
const withoutBrackets = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');

class HostRules {
  private readonly allowedExact = new Set<string>();
  private readonly allowedSuffixes = new Set<string>();
  private readonly blockedExact = new Set<string>();
  private readonly blockedSuffixes = new Set<string>();
  private readonly hasAllowList: boolean;

  constructor(rules: SessionHostRules) {
    for (const host of rules.allowedHosts ?? []) {
      this.add(this.allowedExact, this.allowedSuffixes, host);
    }
    for (const host of rules.blockedHosts ?? []) {
      this.add(this.blockedExact, this.blockedSuffixes, host);
    }
    this.hasAllowList = this.allowedExact.size > 0 || this.allowedSuffixes.size > 0;
  }

  /** Bare bounded domain → exact + subtree; dot entry → subtree only; anything
   * unbounded (IP, public suffix, unlisted name) → exact only. */
  private add(exact: Set<string>, suffixes: Set<string>, host: string): void {
    // Trailing dots are normalized so the entry matches the same dot-free
    // hostnames the shared matcher (hostMatchesPattern) accepts.
    const normalized = withoutBrackets(host.toLowerCase().replace(/\.+$/, ''));
    if (normalized.startsWith('.')) {
      suffixes.add(normalized);
    } else if (subtreeExpandable(normalized)) {
      exact.add(normalized);
      suffixes.add(`.${normalized}`);
    } else {
      exact.add(normalized);
    }
  }

  check(requested: string): void {
    const hostname = withoutBrackets(canonicalHostname(requested));
    if (this.blockedExact.has(hostname) || this.matchesSuffix(this.blockedSuffixes, hostname)) {
      throw new NetworkPolicyError(
        'POLICY_DENIED',
        `Host ${hostname} is blocked by the session policy`,
        false,
        { hostname, rule: 'sessionBlockedHosts' }
      );
    }

    if (this.hasAllowList) {
      const allowed =
        this.allowedExact.has(hostname) || this.matchesSuffix(this.allowedSuffixes, hostname);
      if (!allowed) {
        throw new NetworkPolicyError(
          'POLICY_DENIED',
          `Host ${hostname} is not in the session allow-list`,
          false,
          { hostname, rule: 'sessionAllowedHosts' }
        );
      }
    }
  }

  rules(): SessionHostRules {
    return {
      allowedHosts: [...this.allowedExact, ...this.allowedSuffixes],
      blockedHosts: [...this.blockedExact, ...this.blockedSuffixes],
    };
  }

  private matchesSuffix(suffixes: Set<string>, hostname: string): boolean {
    for (const suffix of suffixes) {
      if (hostname.endsWith(suffix)) {
        return true;
      }
    }
    return false;
  }
}

function assertGatewayBuiltin(value: object, prototype: object): void {
  if (
    Object.getPrototypeOf(value) !== prototype ||
    Object.getOwnPropertyNames(prototype).some((name) => Object.hasOwn(value, name))
  ) {
    throw new NetworkPolicyError(
      'ENGINE_UNSUPPORTED',
      'Custom policy requires an explicit immutable gateway adapter'
    );
  }
}

function portGate(input: readonly number[] = [443]): (port: number) => void {
  if (
    !Array.isArray(input) ||
    input.length < 1 ||
    input.length > 64 ||
    Array.from(input).some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65535) ||
    new Set(input).size !== input.length
  ) {
    throw new NetworkPolicyError('INVALID_REQUEST', 'Invalid gateway port allowlist');
  }
  const ports = new Set(input);
  return (port) => {
    if (!ports.has(port))
      throw new NetworkPolicyError('POLICY_DENIED', 'Destination port is not allowed');
  };
}
