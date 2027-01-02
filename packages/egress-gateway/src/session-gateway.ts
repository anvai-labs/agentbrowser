/**
 * ADR-035: the only way out for one session's browser. A proxy on loopback that asks the policy
 * about every destination, resolves each name once, and connects to an address that was checked.
 * It knows nothing about the browser, and the browser nothing about the policy.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  createServer,
  type IncomingMessage,
  request as requestUpstream,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Duplex, pipeline } from 'node:stream';
import { type EgressProxy, EngineError, type RequestPolicy } from '@agentbrowser/engine';
import type { DestinationPolicy } from '@agentbrowser/policy';
import {
  isNavigationFailureReason,
  isScopeDenialCode,
  type NavigationFailureReason,
  refusalRule,
  type ScopeDenialCode,
} from '@agentbrowser/protocol';
import {
  ConnectionAuthority,
  ConnectionBudget,
  type ConnectionDestination,
  type ConnectionLease,
  type SessionTcpAdmission,
} from './connection-authority.js';
import type { UpstreamProxy } from './upstream-proxy.js';

/** Browsers keep many connections open, so downloads and pages do not share limits. */
const MAX_SESSION_CONNECTIONS = 256;
const MAX_RUNTIME_CONNECTIONS = 2_048;
const IDLE_MS = 10 * 60_000;
/** Pages may hold a connection open for days. Ending the session ends it earlier. */
const LIFETIME_MS = 7 * 24 * 60 * 60_000;
const MAX_FAILURES = 256;
const FAILURE_HEADER = 'x-agentbrowser-failure';
const DRAIN_MS = 2_000;
const STRANGER_MS = 30_000;
/** For the end of the data, when the server is gone and the browser reads slowly. */
const FLUSH_MS = 60_000;
/** At a time for each session. One with slow names delays only itself. */
const MAX_LOOKUPS = 8;
/** Large cookies are sent in headers. */
const MAX_HEADER_BYTES = 64 * 1024;

export interface GatewayRefusal {
  readonly hostname: string;
  readonly port: number;
  readonly error: EngineError;
}

export type GatewayFailure =
  | { readonly blocked: true; readonly rule?: string; readonly scope?: ScopeDenialCode }
  | { readonly blocked: false; readonly reason: NavigationFailureReason };

export interface SessionGatewayOptions {
  /** For requests that the gateway can read: plain HTTP. */
  readonly requestPolicy: RequestPolicy;
  /** For tunnels, of which only host and port are known. */
  readonly destinationPolicy: DestinationPolicy;
  /** Shared by all sessions of one service. */
  readonly budget?: ConnectionBudget;
  readonly maxConnections?: number;
  readonly idleMs?: number;
  /** How long a connection may stay open without the credentials. */
  readonly strangerMs?: number;
  readonly onRefusal?: (refusal: GatewayRefusal) => void;
  /** The gateway stopped without being asked to. The session has no network from then on. */
  readonly onFailure?: (error: Error) => void;
  readonly upstream?: UpstreamProxy;
  readonly resolve?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export const gatewayBudget = (): ConnectionBudget => new ConnectionBudget(MAX_RUNTIME_CONNECTIONS);

export class SessionGateway {
  /** What the browser needs, and all that it gets to know. */
  readonly proxy: {
    readonly server: string;
    readonly username: string;
    readonly password: string;
    /** An address that the gateway answers itself, once, so that a browser can log in with it. */
    readonly greeting: string;
  };
  private greeted = false;
  /** Tells the gateway's own answers from those of sites, which may copy everything else. */
  private readonly mark = randomBytes(16).toString('hex');
  readonly port: number;
  private readonly leases = new Set<ConnectionLease>();
  private readonly clients = new Set<Duplex>();
  private readonly strangers = new WeakMap<Duplex, NodeJS.Timeout>();
  private readonly tunnels: ConnectionAuthority;
  private readonly requests: ConnectionAuthority;
  private readonly credentials: Buffer;
  private readonly idleMs: number;
  private readonly admission: SessionTcpAdmission;
  private rechecks = 0;
  /** Where the latest attempt failed, so that the session can be told why. */
  private readonly failures = new Map<string, GatewayFailure>();
  private markEnded: () => void = () => {};
  private readonly ended = new Promise<void>((resolve) => {
    this.markEnded = resolve;
  });
  private closing: Promise<void> | undefined;

  static async start(options: SessionGatewayOptions): Promise<SessionGateway> {
    const server = createServer({
      maxHeaderSize: MAX_HEADER_BYTES,
      // Uploads may take long. The headers still have to arrive in time, which Node forgets
      // unless it is told.
      requestTimeout: 0,
      headersTimeout: 60_000,
      keepAliveTimeout: 60_000,
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    return new SessionGateway(server, options);
  }

  private constructor(
    private readonly server: Server,
    private readonly options: SessionGatewayOptions
  ) {
    const password = randomBytes(32).toString('base64url');
    this.port = (server.address() as AddressInfo).port;
    this.proxy = Object.freeze({
      server: `http://127.0.0.1:${this.port}`,
      username: 'session',
      password,
      greeting: `http://${randomBytes(16).toString('hex')}.invalid/`,
    });
    this.credentials = digest(
      `Basic ${Buffer.from(`${this.proxy.username}:${password}`).toString('base64')}`
    );
    this.idleMs = options.idleMs ?? IDLE_MS;
    const limit = options.maxConnections ?? MAX_SESSION_CONNECTIONS;
    this.admission = admissionFor(options.budget ?? gatewayBudget(), limit);
    const shared = { admission: this.admission, maxConnections: limit };
    const resolve = limitedLookups(
      options.resolve ?? ((hostname) => lookup(hostname, { all: true }))
    );
    const dependencies = { resolve, upstream: options.upstream };
    this.tunnels = new ConnectionAuthority(
      { mode: 'tunnel', policy: options.destinationPolicy, ...shared },
      dependencies
    );
    this.requests = new ConnectionAuthority(
      { policy: options.requestPolicy, ...shared },
      dependencies
    );
    server.maxConnections = limit * 2;
    server.on('connection', (socket) => this.track(socket));
    // Whatever a server or a browser sends, it must not end the service.
    server.on('request', (request, response) => {
      this.forward(request, response).catch(() => answer(response, 502));
    });
    server.on('connect', (request, client, head) => {
      this.tunnel(request, client, head).catch(() => client.destroy());
    });
    // Browsers open a tunnel for WebSockets, so nobody has a reason to upgrade here.
    server.on('upgrade', (request, client) => refuse(client, this.knows(request) ? 501 : 407));
    server.on('clientError', (_error, client) => refuse(client as Duplex, 400));
    // Too many open files, say: later connections may succeed.
    server.on('error', (error) => {
      if (!server.listening) this.fail(error);
    });
    server.on('close', () => this.fail(new Error('The gateway listener closed')));
  }

  /** Connections that are open or being opened. */
  get connections(): number {
    return this.admission.inUse;
  }

  /** Why the latest connection there failed, if it did. */
  failureOf(hostname: string, port: number): GatewayFailure | undefined {
    return this.failures.get(placeOf(hostname, port));
  }

  /** What a browser gets to work with. */
  forBrowser(): EgressProxy {
    return {
      ...this.proxy,
      failureOf: (hostname, port) => this.failureOf(hostname, port),
      failureIn: (headers) => {
        const [mark, failure] = (headers[FAILURE_HEADER] ?? '').split(' ');
        return mark === this.mark && failure ? JSON.parse(decodeURIComponent(failure)) : undefined;
      },
    };
  }

  private noteFailure({ hostname, port }: ConnectionDestination, cause: unknown): GatewayFailure {
    const error = cause instanceof EngineError ? cause : undefined;
    const refused = error?.code === 'POLICY_DENIED';
    const { failure: reason, scope } = error?.details ?? {};
    const failure: GatewayFailure = refused
      ? {
          blocked: true,
          ...refusalRule(error.details),
          ...(isScopeDenialCode(scope) ? { scope } : {}),
        }
      : { blocked: false, reason: isNavigationFailureReason(reason) ? reason : 'engine_error' };
    this.failures.set(placeOf(hostname, port), failure);
    const [oldest] = this.failures.keys();
    if (this.failures.size > MAX_FAILURES && oldest !== undefined) this.failures.delete(oldest);
    if (refused) this.options.onRefusal?.({ hostname, port, error });
    return failure;
  }

  /** Asks the policy again about every connection and cuts those it no longer allows. */
  async recheck(): Promise<void> {
    // Those being opened are asked about again once they are open.
    this.rechecks += 1;
    await Promise.all([...this.leases].map((lease) => this.assertAllowed(lease).catch(() => {})));
  }

  private async assertAllowed(lease: ConnectionLease): Promise<void> {
    const { destination, endpoint } = lease;
    const { hostname, port } = destination;
    const { requestPolicy, destinationPolicy } = this.options;
    try {
      if (destination.kind === 'request')
        await requestPolicy.checkRequest({
          hostname: new URL(destination.url).hostname,
          url: destination.url,
        });
      else await destinationPolicy.checkDestination({ hostname, port });
      const policy = destination.kind === 'request' ? requestPolicy : destinationPolicy;
      if (endpoint.address !== undefined)
        await policy.checkResolvedAddresses?.([endpoint.address], { hostname, port });
    } catch (cause) {
      this.noteFailure(destination, cause);
      lease.close();
      throw cause;
    }
  }

  /** Once it has ended, asked to or not. */
  get closed(): Promise<void> {
    return this.ended;
  }

  /** Ends every connection. Resolves when none is left. */
  close(): Promise<void> {
    this.closing ??= this.end().finally(() => this.markEnded());
    return this.closing;
  }

  private async end(): Promise<void> {
    const stopped = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.tunnels.revoke();
    this.requests.revoke();
    for (const client of this.clients) client.destroy();
    const drained = Promise.all([stopped, this.tunnels.closed, this.requests.closed]);
    // A name lookup cannot be cancelled. It opens nothing any more, so nobody has to wait for it.
    const patience = new Promise<void>((resolve) => setTimeout(resolve, DRAIN_MS).unref());
    await Promise.race([drained, patience]);
  }

  private fail(error: Error): void {
    if (this.closing) return;
    void this.close();
    this.options.onFailure?.(error);
  }

  private track(client: Duplex): void {
    this.clients.add(client);
    // Requests that wait in line on one connection each listen for its end.
    client.setMaxListeners(0);
    client.on('error', () => {});
    const stranger = setTimeout(() => client.destroy(), this.options.strangerMs ?? STRANGER_MS);
    this.strangers.set(client, stranger);
    client.once('close', () => {
      clearTimeout(stranger);
      this.clients.delete(client);
    });
  }

  private knows(request: IncomingMessage): boolean {
    const given = digest(request.headers['proxy-authorization'] ?? '');
    if (!timingSafeEqual(given, this.credentials)) return false;
    clearTimeout(this.strangers.get(request.socket));
    return true;
  }

  private async connect(
    authority: ConnectionAuthority,
    destination: ConnectionDestination,
    client: Duplex
  ): Promise<ConnectionLease> {
    const gone = new AbortController();
    const leave = () => gone.abort();
    client.once('close', leave);
    const { rechecks } = this;
    this.failures.delete(placeOf(destination.hostname, destination.port));
    try {
      const lease = await authority.connect(destination, {
        deadline: performance.now() + LIFETIME_MS,
        signal: gone.signal,
      });
      this.leases.add(lease);
      void lease.closed.then(() => {
        this.leases.delete(lease);
        client.removeListener('close', leave);
      });
      if (rechecks !== this.rechecks) await this.assertAllowed(lease);
      if (lease.signal.aborted) throw lease.signal.reason;
      lease.socket.setNoDelay(true);
      lease.socket.setTimeout(this.idleMs, () => lease.close());
      return lease;
    } catch (cause) {
      client.removeListener('close', leave);
      throw new ConnectionFailure(cause, this.noteFailure(destination, cause));
    }
  }

  private async tunnel(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    if (!this.knows(request)) return refuse(client, 407);
    const destination = authorityOf(request.url ?? '');
    if (!destination) return refuse(client, 400);
    const stopWatching = noticeEnd(client);
    try {
      const lease = await this.connect(this.tunnels, { kind: 'tunnel', ...destination }, client);
      stopWatching();
      const upstream = lease.socket;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      void lease.closed.then(() => {
        // `pipe` has ended the client if the server sent all it had. That may still be on its way.
        if (!client.writableEnded || client.writableFinished) return void client.destroy();
        const patience = setTimeout(() => client.destroy(), FLUSH_MS);
        client.once('close', () => clearTimeout(patience));
        client.once('finish', () => client.destroy());
      });
      client.once('close', () => lease.close());
    } catch (cause) {
      if (!(cause instanceof ConnectionFailure)) return refuse(client, 502);
      // Who sends requests through a tunnel without a browser takes this for an answer of the site,
      // unless it is marked. A page cannot read it.
      const failure = encodeURIComponent(JSON.stringify(cause.failure));
      refuse(client, statusOf(cause.cause), `${FAILURE_HEADER}: ${this.mark} ${failure}\r\n`);
    }
  }

  private async forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.knows(request)) return answer(response, 407);
    const url = URL.canParse(request.url ?? '') ? new URL(request.url ?? '') : undefined;
    // TLS is never ended here, so an https address in the clear is a mistake.
    if (url?.protocol !== 'http:' || url.username || url.password) return answer(response, 400);
    if (hidesFraming(request)) return answer(response, 400);
    url.hash = '';
    if (url.href === this.proxy.greeting && !this.greeted) {
      this.greeted = true;
      return answer(response, 200);
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port || 80);
    let lease: ConnectionLease;
    try {
      lease = await this.connect(
        this.requests,
        { kind: 'request', url: url.href, hostname, port },
        request.socket
      );
    } catch (cause) {
      return hangUp(response, statusOf(cause instanceof ConnectionFailure ? cause.cause : cause));
    }
    // One connection for each request: the next one may be for another host, and is decided anew.
    const upstream = requestUpstream({
      createConnection: () => lease.socket,
      method: request.method,
      path: url.href.slice(url.origin.length),
      // What was decided on, whatever the browser says in its own header.
      headers: [
        ...endToEnd(request.rawHeaders, ['host']),
        ...(request.headers['transfer-encoding'] ? ['Transfer-Encoding', 'chunked'] : []),
        ...['Host', url.host, 'Connection', 'close'],
      ],
      maxHeaderSize: MAX_HEADER_BYTES,
      setHost: false,
    });
    let answered: IncomingMessage | undefined;
    upstream.on('response', (found) => {
      answered = found;
      const status = found.statusCode ?? 0;
      try {
        // Node reads more from a server than it is willing to send on.
        if (status < 200 || status > 599) throw new Error('Invalid status');
        // The browser repeats a request when a connection that it used before ends without an answer.
        // So it uses each one once: some requests must not arrive twice.
        response.writeHead(status, [...endToEnd(found.rawHeaders), 'Connection', 'close']);
      } catch {
        lease.close();
        return hangUp(response, 502);
      }
      if (request.method === 'HEAD' || status === 204 || status === 304) {
        // These have no body, whatever the server sends after them.
        response.end();
        return lease.close();
      }
      pipeline(found, response, () => lease.close());
    });
    upstream.on('upgrade', () => {
      lease.close();
      hangUp(response, 502);
    });
    upstream.on('error', () => {
      lease.close();
      // A complete answer stands, whatever the server sent after it.
      if (!answered?.complete) hangUp(response, 502);
    });
    response.once('close', () => lease.close());
    request.pipe(upstream);
  }
}

class ConnectionFailure extends Error {
  constructor(
    override readonly cause: unknown,
    readonly failure: GatewayFailure
  ) {
    super('Connection failed');
  }
}

/** A server would read the body as another request, which nobody has decided on. */
const hidesFraming = ({ headers }: IncomingMessage): boolean =>
  /(?:^|,)\s*(?:content-length|transfer-encoding|host)\s*(?:,|$)/i.test(headers.connection ?? '');

/** Nobody reads from a browser that waits for its tunnel, so nobody would see that it has left. */
function noticeEnd(client: Duplex): () => void {
  const look = () => {
    // Anything that it has sent already stays there for the tunnel.
    if (client.readableLength === 0) client.read();
  };
  const leave = () => client.destroy();
  client.on('readable', look);
  client.once('end', leave);
  return () => {
    client.removeListener('readable', look);
    client.removeListener('end', leave);
  };
}

type Resolve = NonNullable<SessionGatewayOptions['resolve']>;

/**
 * A lookup cannot be cancelled, so those that nobody waits for any more still count here, but no
 * longer as connections.
 */
function limitedLookups(resolve: Resolve) {
  let running = 0;
  const waiting: Array<() => void> = [];
  const finished = () => {
    running -= 1;
    waiting.shift()?.();
  };
  return (hostname: string, signal: AbortSignal): ReturnType<Resolve> =>
    new Promise((found, failed) => {
      const start = () => {
        signal.removeEventListener('abort', leave);
        running += 1;
        signal.addEventListener('abort', gone, { once: true });
        resolve(hostname)
          .then(found, failed)
          .finally(() => {
            signal.removeEventListener('abort', gone);
            finished();
          });
      };
      const gone = () => failed(signal.reason);
      const leave = () => {
        waiting.splice(waiting.indexOf(start), 1);
        gone();
      };
      if (signal.aborted) return gone();
      if (running < MAX_LOOKUPS) return start();
      waiting.push(start);
      signal.addEventListener('abort', leave, { once: true });
    });
}

const placeOf = (hostname: string, port: number): string => `${hostname.toLowerCase()} ${port}`;

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

function admissionFor(budget: ConnectionBudget, limit: number): SessionTcpAdmission {
  let count = 0;
  let closed = false;
  return {
    get inUse() {
      return count;
    },
    reserve: () => {
      if (closed || count >= limit)
        throw new EngineError('QUOTA_EXCEEDED', 'The session has too many connections', false);
      const release = budget.reserve();
      count += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        count -= 1;
        release();
      };
    },
    closeAdmission: () => {
      closed = true;
    },
  };
}

/** `host:port` or `[address]:port`, as a browser sends it with CONNECT. */
function authorityOf(text: string): { hostname: string; port: number } | undefined {
  const [, literal, name, port] =
    /^(?:\[([\da-f:.]+)\]|([^[\]:/?#@\s]+)):(\d{1,5})$/i.exec(text) ?? [];
  const hostname = literal ?? name;
  return hostname === undefined ? undefined : { hostname, port: Number(port) };
}

const HOP_BY_HOP = /^(?:connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade)$/i;

/** Without headers that are only for this connection, such as the gateway's own credentials. */
function endToEnd(raw: readonly string[], without: readonly string[] = []): string[] {
  const pairs = raw.flatMap((name, index) =>
    index % 2 === 0 ? [[name, raw[index + 1] ?? ''] as const] : []
  );
  const named = pairs
    .filter(([name]) => name.toLowerCase() === 'connection')
    .flatMap(([, value]) => value.toLowerCase().split(/\s*,\s*/));
  const dropped = new Set([...named, ...without]);
  return pairs
    .filter(([name]) => !HOP_BY_HOP.test(name) && !dropped.has(name.toLowerCase()))
    .flat();
}

const REASONS: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  403: 'Forbidden',
  407: 'Proxy Authentication Required',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

function statusOf(cause: unknown): number {
  const code = cause instanceof EngineError ? cause.code : undefined;
  if (code === 'POLICY_DENIED') return 403;
  if (code === 'INVALID_REQUEST') return 400;
  if (code === 'QUOTA_EXCEEDED') return 503;
  return code === 'ACTION_TIMEOUT' ? 504 : 502;
}

/** A page has to see a failed connection, as with a tunnel, and not an answer from the site. */
function hangUp(response: ServerResponse, status: number): void {
  // One that still waits for its turn cannot end the connection under the others.
  if (response.socket) response.destroy();
  else answer(response, status);
}

/** The page may read this, so it says nothing about why. */
function answer(response: ServerResponse, status: number): void {
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, {
    'Content-Length': 0,
    ...(status === 407 ? { 'Proxy-Authenticate': 'Basic realm="AgentBrowser"' } : {}),
  });
  response.end();
}

function refuse(client: Duplex, status: number, headers = ''): void {
  if (!client.writable) return void client.destroy();
  const challenge = status === 407 ? 'Proxy-Authenticate: Basic realm="AgentBrowser"\r\n' : '';
  client.end(
    `HTTP/1.1 ${status} ${REASONS[status]}\r\n${challenge}${headers}Content-Length: 0\r\nConnection: close\r\n\r\n`,
    () => client.destroy()
  );
}
