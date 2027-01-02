import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP, Socket } from 'node:net';
import {
  classifyNavigationFailure,
  EngineError,
  type ProtocolErrorCode,
  type RequestPolicy,
} from '@agentbrowser/engine';
import { type DestinationPolicy, isLoopbackName } from '@agentbrowser/policy';
import {
  ErrorCode,
  isNavigationFailureReason,
  isScopeDenialCode,
  type NavigationFailureReason,
  refusalRule,
  type ScopeDenialCode,
} from '@agentbrowser/protocol';
import { isNearby, openTunnel, type UpstreamProxy } from './upstream-proxy.js';

// Internal TCP ownership primitive.
// No browser, HTTP, TLS, redirects, proxy or session integration lives here.
const MAX_TIMER_MS = 2_147_483_647;
/** How long an address may stay silent while there are others to try. */
const PATIENCE_MS = 1_000;
/** The proxy connects as well, and may be far away. */
const UPSTREAM_PATIENCE_MS = 3_000;
/** All are checked, and the first few are tried. */
const MAX_ANSWERS = 256;
const codes = new Set<string>(Object.values(ErrorCode));
type Stage = 'admission' | 'policy' | 'dns' | 'addressPolicy' | 'tcp' | 'lease';
/** Without an address, only an upstream proxy knows where the connection goes. */
type Endpoint = Readonly<{ address?: string; port: number }>;
export type ConnectionDestination = Readonly<
  | { kind: 'request'; url: string; hostname: string; port: number }
  | { kind: 'tunnel'; hostname: string; port: number }
>;
export interface ConnectionLease {
  readonly id: string;
  readonly socket: Socket;
  readonly destination: ConnectionDestination;
  readonly endpoint: Endpoint;
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
  close(): void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function error(
  code: ProtocolErrorCode,
  stage: Stage,
  reason: string,
  scope?: ScopeDenialCode,
  known: { rule?: string; failure?: NavigationFailureReason } = {}
): EngineError {
  return new EngineError(code, 'Connection failed', false, {
    stage,
    reason,
    ...(scope !== undefined ? { scope } : {}),
    ...known,
  });
}

// Preserve explicit protocol codes and closed-union scope reasons, never raw
// callback messages or arbitrary details that can contain secrets.
function safeFailure(cause: unknown, stage: Stage, reason: string): EngineError {
  const candidate =
    cause && typeof cause === 'object'
      ? (cause as { code?: unknown; details?: { scope?: unknown } })
      : undefined;
  const code = candidate?.code;
  const scope = candidate?.details?.scope;
  const known = (cause as { details?: { failure?: unknown } } | undefined)?.details?.failure;
  const failure = isNavigationFailureReason(known)
    ? known
    : classifyNavigationFailure(cause, stage === 'dns' ? 'dns' : 'transport');
  return error(
    typeof code === 'string' && codes.has(code) ? (code as ProtocolErrorCode) : 'INTERNAL',
    stage,
    reason,
    isScopeDenialCode(scope) ? scope : undefined,
    {
      ...refusalRule(candidate?.details),
      ...(failure !== 'engine_error' ? { failure } : {}),
    }
  );
}

const familyName = ({ family }: { family: 4 | 6 }) => (family === 4 ? 'ipv4' : 'ipv6');

function positiveInteger(value: number, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw error('INVALID_REQUEST', 'admission', name);
  }
  return value;
}

function literal(input: unknown): { address: string; family: 4 | 6 } | undefined {
  if (typeof input !== 'string' || input.includes('%')) return undefined;
  const family = isIP(input);
  if (family !== 4 && family !== 6) return undefined;
  return {
    address: family === 6 ? new URL(`http://[${input}]/`).hostname.slice(1, -1) : input,
    family,
  };
}

function destinationOf(
  input: ConnectionDestination,
  mode: 'request' | 'tunnel'
): ConnectionDestination {
  try {
    if (input.kind !== mode) throw new Error('Wrong authorization mode');
    if (input.kind === 'tunnel') {
      if (
        'url' in input ||
        !Number.isSafeInteger(input.port) ||
        input.port < 1 ||
        input.port > 65535
      )
        throw new Error('Invalid tunnel destination');
      // A dot at the end names the same host, so the policy does not have to know both.
      const hostname = input.hostname.replace(/(?<=[a-z_-])\.$/i, '');
      // No WHATWG URL parser for tunnel DNS names: it accepts legacy numeric
      // hosts and would fabricate request semantics. IP syntax uses native net.
      const ip = literal(hostname);
      if (
        !ip &&
        (hostname.length > 253 ||
          !hostname
            .split('.')
            // Underscores are not for host names, but real sites have them.
            .every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label)) ||
          /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(hostname.split('.').at(-1) ?? ''))
      ) {
        throw new Error('Invalid tunnel hostname');
      }
      return Object.freeze({
        kind: 'tunnel',
        hostname: ip?.address ?? hostname.toLowerCase(),
        port: input.port,
      });
    }
    const url = new URL(input.url);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (
      /[[\]]/.test(input.hostname) &&
      !(
        input.hostname.startsWith('[') &&
        input.hostname.endsWith(']') &&
        isIP(input.hostname.slice(1, -1)) === 6
      )
    ) {
      throw new Error('Invalid hostname brackets');
    }
    const suppliedHost = input.hostname.replace(/^\[|\]$/g, '');
    const normalized = literal(suppliedHost)?.address ?? suppliedHost.toLowerCase();
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      normalized !== hostname ||
      !Number.isInteger(input.port) ||
      input.port !== port ||
      port < 1 ||
      port > 65_535
    )
      throw new Error('Invalid destination');
    return Object.freeze({
      kind: 'request',
      url: url.href,
      // The same host, in the one spelling that the rules for names know.
      hostname: hostname.replace(/\.+$/, ''),
      port,
    });
  } catch {
    throw error('INVALID_REQUEST', 'admission', 'invalidDestination');
  }
}

/** One budget per service runtime, shared across all session generations. */
export class ConnectionBudget {
  private count = 0;
  private readonly limit: number;
  constructor(limit = 32) {
    this.limit = positiveInteger(limit, 'maxRuntimeConnections');
  }
  get inUse(): number {
    return this.count;
  }
  reserve(): () => void {
    return this.#reserve();
  }
  #reserve(): () => void {
    if (this.count >= this.limit) throw error('QUOTA_EXCEEDED', 'admission', 'runtimeCapacity');
    this.count += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.count -= 1;
      }
    };
  }

  createSessionScope(limit = 8, signal?: AbortSignal): SessionTcpAdmission {
    positiveInteger(limit, 'maxSessionConnections', 8);
    positiveInteger(this.limit, 'maxRuntimeConnections', 32);
    let count = 0;
    let closed = false;
    const close = () => {
      closed = true;
      signal?.removeEventListener('abort', close);
    };
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted) close();
    return Object.freeze({
      get inUse() {
        return count;
      },
      reserve: () => {
        if (closed || signal?.aborted) {
          close();
          throw error('SESSION_NOT_FOUND', 'admission', 'sessionAdmissionClosed');
        }
        if (count >= limit) throw error('QUOTA_EXCEEDED', 'admission', 'sessionCapacity');
        const releaseRuntime = this.#reserve();
        count++;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          count--;
          releaseRuntime();
        };
      },
      closeAdmission: close,
    });
  }
}

export interface SessionTcpAdmission {
  readonly inUse: number;
  reserve(): () => void;
  closeAdmission(): void;
}

type AuthorityOptions = (
  | { mode?: 'request'; policy: RequestPolicy }
  | { mode: 'tunnel'; policy: DestinationPolicy }
) & {
  // The trusted composition root supplies a fixed effective policy snapshot.
  // Capturing bound methods does not freeze arbitrary callback closure state.
  admission: SessionTcpAdmission;
  maxConnections?: number;
  maxDnsAnswers?: number;
  setupTimeoutMs?: number;
};
interface Dependencies {
  /** The signal says that nobody waits for the answer any more. */
  resolve(
    hostname: string,
    signal: AbortSignal
  ): Promise<Array<{ address: string; family: number }>>;
  // Trusted, synchronous construction of an unconnected socket; not a caller port.
  createSocket(): Socket;
  /** For everything that is not nearby. */
  upstream: UpstreamProxy | undefined;
}
interface ConnectOptions {
  signal?: AbortSignal;
  deadline: number;
}
interface AttemptOptions {
  destination: ConnectionDestination;
  caller: ConnectOptions;
  setupTimeoutMs: number;
  maxDnsAnswers: number;
  authorize(destination: ConnectionDestination): Promise<void>;
  checkAddresses: NonNullable<RequestPolicy['checkResolvedAddresses']>;
  dependencies: Dependencies;
  drained(): void;
}

/** One instance is one revocable session generation; it never reopens. */
export class ConnectionAuthority {
  private readonly attempts = new Set<ConnectionAttempt>();
  private readonly drain = deferred<void>();
  private readonly maxConnections: number;
  private readonly maxDnsAnswers: number;
  private readonly setupTimeoutMs: number;
  private readonly admission: SessionTcpAdmission;
  private readonly mode: 'request' | 'tunnel';
  private readonly authorize: AttemptOptions['authorize'];
  private readonly checkAddresses: NonNullable<RequestPolicy['checkResolvedAddresses']>;
  private readonly dependencies: Dependencies;
  private revoked: EngineError | undefined;
  readonly closed = this.drain.promise;

  constructor(options: AuthorityOptions, dependencies: Partial<Dependencies> = {}) {
    if (
      (options.mode !== undefined && options.mode !== 'request' && options.mode !== 'tunnel') ||
      typeof options.policy?.checkResolvedAddresses !== 'function' ||
      (options.mode === 'tunnel'
        ? typeof options.policy.checkDestination !== 'function'
        : typeof options.policy.checkRequest !== 'function')
    ) {
      throw error('ENGINE_UNSUPPORTED', 'admission', 'strictPolicyRequired');
    }
    this.maxConnections = positiveInteger(options.maxConnections ?? 8, 'maxConnections');
    this.maxDnsAnswers = positiveInteger(options.maxDnsAnswers ?? 16, 'maxDnsAnswers', 16);
    this.setupTimeoutMs = positiveInteger(
      options.setupTimeoutMs ?? 10_000,
      'setupTimeoutMs',
      10_000
    );
    this.admission = options.admission;
    this.mode = options.mode ?? 'request';
    if (options.mode === 'tunnel') {
      const check = options.policy.checkDestination.bind(options.policy);
      this.authorize = async (destination) => {
        if (destination.kind !== 'tunnel')
          throw error('INVALID_REQUEST', 'admission', 'modeMismatch');
        await check({ hostname: destination.hostname, port: destination.port });
      };
    } else {
      const check = options.policy.checkRequest.bind(options.policy);
      this.authorize = async (destination) => {
        if (destination.kind !== 'request')
          throw error('INVALID_REQUEST', 'admission', 'modeMismatch');
        await check({ hostname: new URL(destination.url).hostname, url: destination.url });
      };
    }
    this.checkAddresses = options.policy.checkResolvedAddresses.bind(options.policy);
    this.dependencies = Object.freeze({
      resolve: dependencies.resolve ?? ((hostname: string) => lookup(hostname, { all: true })),
      createSocket: dependencies.createSocket ?? (() => new Socket()),
      upstream: dependencies.upstream,
    });
  }

  async connect(input: ConnectionDestination, caller: ConnectOptions): Promise<ConnectionLease> {
    if (this.revoked) throw this.revoked;
    if (caller.signal?.aborted)
      throw safeFailure(caller.signal.reason, 'admission', 'callerCancelled');
    if (!Number.isFinite(caller.deadline) || caller.deadline - performance.now() > MAX_TIMER_MS) {
      throw error('INVALID_REQUEST', 'admission', 'invalidDeadline');
    }
    if (caller.deadline <= performance.now())
      throw error('ACTION_TIMEOUT', 'admission', 'deadline');
    const destination = destinationOf(input, this.mode);
    if (this.attempts.size >= this.maxConnections)
      throw error('QUOTA_EXCEEDED', 'admission', 'authorityCapacity');
    const release = this.admission.reserve();
    const attempt = new ConnectionAttempt({
      destination,
      caller: { ...caller },
      setupTimeoutMs: this.setupTimeoutMs,
      maxDnsAnswers: this.maxDnsAnswers,
      authorize: this.authorize,
      checkAddresses: this.checkAddresses,
      dependencies: this.dependencies,
      drained: () => {
        release();
        this.attempts.delete(attempt);
        this.checkDrained();
      },
    });
    this.attempts.add(attempt);
    attempt.start();
    const lease = await attempt.ready;
    // Cancellation can occur after synchronous connect/verification but before
    // this continuation hands the lease to its caller.
    attempt.assertActive();
    return lease;
  }

  revoke(reason?: unknown): void {
    if (this.revoked) return;
    this.revoked = safeFailure(reason, 'admission', 'authorityRevoked');
    for (const attempt of this.attempts) attempt.stop(this.revoked);
    this.checkDrained();
  }

  private checkDrained(): void {
    if (this.revoked && this.attempts.size === 0) this.drain.resolve();
  }
}

class ConnectionAttempt {
  private readonly result = deferred<ConnectionLease>();
  private readonly drain = deferred<void>();
  private readonly controller = new AbortController();
  private readonly setupDeadline: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private socket: Socket | undefined;
  private endpoint: Endpoint | undefined;
  /** Where the socket itself goes: there, or to the upstream proxy. */
  private peer: { address: string; family: 4 | 6 } | undefined;
  private workSettled = false;
  private openSockets = 0;
  private untried: { address: string; family: 4 | 6 }[] = [];
  private patience: ReturnType<typeof setTimeout> | undefined;
  private drained = false;
  private delivered = false;
  private terminal: EngineError | undefined;
  private stage: Stage = 'policy';
  readonly ready = this.result.promise;

  constructor(private readonly options: AttemptOptions) {
    this.setupDeadline = performance.now() + options.setupTimeoutMs;
  }

  start(): void {
    this.options.caller.signal?.addEventListener('abort', this.onAbort, { once: true });
    if (this.options.caller.signal?.aborted) this.onAbort();
    this.schedule();
    void this.run();
  }

  private activeDeadline(): number {
    return this.delivered
      ? this.options.caller.deadline
      : Math.min(this.setupDeadline, this.options.caller.deadline);
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.terminal) return;
    this.timer = setTimeout(
      () => {
        try {
          this.assertActive();
          this.schedule();
        } catch {
          /* stop owns completion */
        }
      },
      Math.max(1, Math.ceil(this.activeDeadline() - performance.now()))
    );
  }

  assertActive(): void {
    if (this.terminal) throw this.terminal;
    if (performance.now() >= this.activeDeadline()) {
      this.stop(error('ACTION_TIMEOUT', this.stage, 'deadline'));
      throw this.terminal;
    }
  }

  private onAbort = (): void => {
    this.stop(safeFailure(this.options.caller.signal?.reason, this.stage, 'callerCancelled'));
  };

  private async external<T>(stage: Stage, action: () => Promise<T>): Promise<T> {
    this.stage = stage;
    this.assertActive();
    try {
      return await action();
    } catch (cause) {
      throw safeFailure(cause, stage, 'callbackFailure');
    }
  }

  private async run(): Promise<void> {
    try {
      const { destination, dependencies } = this.options;
      await this.external('policy', () => this.options.authorize(destination));
      this.assertActive();
      const ip = literal(destination.hostname);
      const { upstream } = dependencies;
      if (upstream?.names === 'proxy' && !ip && !isLoopbackName(destination.hostname)) {
        this.stage = 'tcp';
        this.endpoint = Object.freeze({ port: destination.port });
        return this.open(upstream.hostname, upstream.port);
      }
      const answers = ip
        ? [ip]
        : await this.external('dns', () =>
            dependencies.resolve(destination.hostname, this.controller.signal)
          );
      this.assertActive();
      if (!Array.isArray(answers) || answers.length === 0 || answers.length > MAX_ANSWERS) {
        throw error('POLICY_DENIED', 'dns', 'invalidAnswers');
      }
      const validated = Array.from(answers, (answer) => {
        const parsed = literal(answer?.address);
        if (!parsed || parsed.family !== answer?.family)
          throw error('POLICY_DENIED', 'dns', 'invalidAnswers');
        return Object.freeze(parsed);
      });
      await this.external('addressPolicy', () =>
        this.options.checkAddresses(
          validated.map((entry) => entry.address),
          { hostname: destination.hostname, port: destination.port }
        )
      );
      this.assertActive();
      this.stage = 'tcp';
      this.untried = validated.slice(0, this.options.maxDnsAnswers);
      this.dial();
    } catch (cause) {
      this.stop(
        cause instanceof EngineError ? cause : safeFailure(cause, this.stage, 'transportFailure')
      );
    } finally {
      this.workSettled = true;
      this.checkDrained();
    }
  }

  /** Connects to the next address. All of them passed the policy together. */
  private dial(): void {
    const selected = this.untried.shift();
    if (!selected) throw error('POLICY_DENIED', 'dns', 'invalidAnswers');
    const { port } = this.options.destination;
    const { upstream } = this.options.dependencies;
    this.endpoint = Object.freeze({ address: selected.address, port });
    if (upstream && !isNearby(selected.address)) {
      this.open(upstream.hostname, upstream.port);
    } else {
      this.peer = selected;
      this.open(selected.address, port, selected.family);
    }
  }

  private open(host: string, port: number, family?: 4 | 6): void {
    const socket = this.options.dependencies.createSocket();
    this.socket = socket;
    this.openSockets += 1;
    socket.on('error', this.onError);
    socket.once('close', this.onClose);
    socket.once('connect', this.onConnect);
    this.assertActive();
    if (this.untried.length > 0) this.patience = setTimeout(() => this.dialNext(), PATIENCE_MS);
    socket.connect({
      host,
      port,
      // Any address of the upstream proxy will do.
      ...(family ? { family, autoSelectFamily: false } : { autoSelectFamily: true }),
    });
  }

  /** Gives up on an address that does not answer, if there is another one. */
  private dialNext(): boolean {
    if (this.terminal || this.delivered || this.stage !== 'tcp' || this.untried.length === 0)
      return false;
    clearTimeout(this.patience);
    const last = this.socket;
    last?.removeListener('connect', this.onConnect);
    last?.removeListener('error', this.onError);
    last?.removeListener('close', this.onClose);
    last?.on('error', () => {});
    this.peer = undefined;
    if (last?.closed) this.openSockets -= 1;
    else last?.once('close', this.onAbandoned);
    last?.destroy();
    try {
      this.dial();
    } catch (cause) {
      this.stop(
        cause instanceof EngineError ? cause : safeFailure(cause, 'tcp', 'transportFailure')
      );
    }
    return true;
  }

  private onAbandoned = (): void => {
    this.openSockets -= 1;
    this.checkDrained();
  };

  private onConnect = (): void => {
    try {
      this.assertActive();
      const { socket, endpoint } = this;
      if (!socket || !endpoint) throw error('POLICY_DENIED', 'tcp', 'peerMismatch');
      const { upstream } = this.options.dependencies;
      if (!this.peer && upstream) {
        const host = endpoint.address ?? this.options.destination.hostname;
        clearTimeout(this.patience);
        if (this.untried.length > 0)
          this.patience = setTimeout(() => this.dialNext(), UPSTREAM_PATIENCE_MS);
        openTunnel(socket, upstream, host, endpoint.port).then(
          () => this.deliver(socket, endpoint),
          // A late one is about a socket that was given up.
          (cause) => socket === this.socket && this.onError(cause)
        );
        return;
      }
      this.assertPeer(socket, endpoint);
      this.deliver(socket, endpoint);
    } catch (cause) {
      this.stop(
        cause instanceof EngineError ? cause : safeFailure(cause, 'tcp', 'transportFailure')
      );
    }
  };

  /** The operating system has to have connected where it was told to. */
  private assertPeer(socket: Socket, { port }: Endpoint): void {
    const found = literal(socket.remoteAddress);
    const selected = new BlockList();
    if (this.peer) selected.addAddress(this.peer.address, familyName(this.peer));
    if (!found || socket.remotePort !== port || !selected.check(found.address, familyName(found)))
      throw error('POLICY_DENIED', 'tcp', 'peerMismatch');
  }

  private deliver(socket: Socket, endpoint: Endpoint): void {
    try {
      if (socket !== this.socket) return;
      clearTimeout(this.patience);
      this.assertActive();
      this.delivered = true;
      this.stage = 'lease';
      this.schedule();
      this.result.resolve(
        Object.freeze({
          id: randomUUID(),
          socket,
          endpoint,
          destination: this.options.destination,
          signal: this.controller.signal,
          closed: this.drain.promise,
          close: () => this.stop(error('INTERNAL', 'lease', 'leaseClosed')),
        })
      );
    } catch (cause) {
      this.stop(
        cause instanceof EngineError ? cause : safeFailure(cause, 'tcp', 'transportFailure')
      );
    }
  }

  private onError = (cause: Error): void => {
    if (this.dialNext()) return;
    this.stop(safeFailure(cause, this.stage, 'transportFailure'));
  };

  private onClose = (): void => {
    this.openSockets -= 1;
    if (!this.terminal) this.stop(error('INTERNAL', this.stage, 'socketClosed'));
    this.checkDrained();
  };

  stop(reason: EngineError): void {
    if (!this.terminal) {
      this.terminal = reason;
      clearTimeout(this.timer);
      clearTimeout(this.patience);
      this.options.caller.signal?.removeEventListener('abort', this.onAbort);
      this.result.reject(reason);
      this.controller.abort(reason);
    }
    this.socket?.destroy();
    this.checkDrained();
  }

  private checkDrained(): void {
    if (this.drained || !this.terminal || !this.workSettled || this.openSockets > 0) return;
    this.drained = true;
    this.socket?.removeListener('error', this.onError);
    this.socket?.removeListener('close', this.onClose);
    this.socket?.removeListener('connect', this.onConnect);
    this.options.drained();
    this.drain.resolve();
  }
}
