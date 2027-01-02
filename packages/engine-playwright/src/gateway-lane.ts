/**
 * ADR-035: a session whose connections are made by a proxy outside the browser. Nothing is
 * intercepted here, so requests are only watched, to report them and to explain refusals.
 */
import type { EgressProxy, EngineRequestRecord } from '@agentbrowser/engine';
import type { BrowserContext, Request } from 'playwright';
import type { RequestEventSink } from './index.js';

/** Chromium leaves loopback out of a proxy unless it is told not to. */
export const proxyOptions = ({ server, username, password }: EgressProxy) => ({
  server,
  username,
  password,
  bypass: '<-loopback>',
});

/**
 * Playwright offers the credentials of a proxy to every site that asks for a login. So the browser
 * logs in once, and Playwright forgets them before there is a page. Chromium keeps them apart from
 * those of sites. Should it ever lose them, the session has no network.
 */
export async function logIn(context: BrowserContext, { greeting }: EgressProxy): Promise<void> {
  const page = await context.newPage();
  const answer = await page.goto(greeting);
  if (answer?.status() !== 200) throw new Error('The proxy did not accept the browser');
  await context.setHTTPCredentials(null);
  await page.close();
}

/** How Chromium names a connection that the proxy did not make. */
const NOT_CONNECTED =
  /^net::ERR_(?:TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE|CONNECTION_(?:RESET|CLOSED)|SOCKET_NOT_CONNECTED)$/;

/** For traffic that does not go through a proxy. The flags hold for the whole browser. */
export const PROXY_ONLY_ARGS = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
];

type Outcome = EngineRequestRecord['type'] | 'request.started';

export function watchRequests(
  context: BrowserContext,
  proxy: EgressProxy,
  sink: RequestEventSink
): void {
  const report = (type: Outcome, request: Request, extra: Record<string, unknown>) => {
    const url = parsed(request);
    if (url === undefined) return;
    const timestamp = new Date().toISOString();
    const data = {
      // Never the query: it may carry tokens.
      url: `${url.origin}${url.pathname}`,
      hostname: url.hostname,
      method: request.method(),
      resourceType: request.resourceType(),
      ...extra,
    };
    if (type !== 'request.started') sink.record?.({ type, timestamp, data });
    if (type === 'request.headersInjected') return;
    try {
      sink.emit?.({ type, timestamp, data, playwrightPage: request.frame().page() });
    } catch {
      // A worker, or a frame that is gone: it belongs to no page.
    }
  };
  context.on('request', (request) => report('request.started', request, {}));
  context.on('requestfinished', (request) => {
    void request
      .response()
      .then((response) => report('request.finished', request, { status: response?.status() ?? 0 }))
      .catch(() => {});
  });
  context.on('requestfailed', (request) => {
    const url = parsed(request);
    const failure =
      url && NOT_CONNECTED.test(request.failure()?.errorText ?? '')
        ? proxy.failureOf(url.hostname.replace(/^\[|\]$/g, ''), portOf(url))
        : undefined;
    const { blocked, ...why } = failure?.blocked
      ? { ...failure, reason: 'egress_policy' as const }
      : { blocked: false, reason: failure?.reason ?? ('engine_error' as const) };
    if (failure)
      sink.navigationFailures.set(request, { kind: blocked ? 'blocked' : 'failed', ...why });
    report('request.failed', request, { blocked, ...why });
  });
}

function parsed(request: Request): URL | undefined {
  const url = URL.canParse(request.url()) ? new URL(request.url()) : undefined;
  return url && /^(?:https?|wss?):$/.test(url.protocol) ? url : undefined;
}

const portOf = (url: URL): number =>
  Number(url.port) || (/^(?:https|wss):$/.test(url.protocol) ? 443 : 80);
