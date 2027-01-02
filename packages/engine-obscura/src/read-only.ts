/**
 * A session and its pages without everything that changes a site or takes something from the
 * session. Methods are listed, not hidden, so a new one of the engine is not offered by accident.
 */

import {
  type EgressProxy,
  EngineError,
  type EnginePage,
  type EngineSession,
  type NavigationResult,
} from '@agentbrowser/engine';

export const unsupported = (what: string) =>
  new EngineError('ENGINE_UNSUPPORTED', `Obscura is a read-only preview: ${what}`, false, {
    reason: 'READ_ONLY_ENGINE',
  });

const refuse = (what: string) => async (): Promise<never> => {
  throw unsupported(what);
};

/**
 * Why the proxy did not connect. Obscura names the address that failed, which after a redirect is
 * not the one asked for.
 */
export const explainedBy = (proxy: EgressProxy) => (error: unknown, asked: string) => {
  const message = error instanceof Error ? (error.message.split('\n')[0] ?? '') : '';
  for (const word of [asked, ...message.split(' ')]) {
    const address = word.replace(/:$/, '');
    if (!/^https?:/i.test(address) || !URL.canParse(address)) continue;
    const { hostname, port, protocol } = new URL(address);
    const failure = proxy.failureOf(
      hostname.replace(/^\[|\]$/g, ''),
      Number(port) || (protocol === 'https:' ? 443 : 80)
    );
    if (failure?.blocked)
      return new EngineError('POLICY_DENIED', 'The proxy refused the address', false, {
        reason: 'egress_policy',
        rule: failure.rule,
      });
    if (failure)
      return new EngineError('INTERNAL', 'The proxy did not connect', false, {
        reason: failure.reason,
      });
  }
  return undefined;
};

function readOnlyPage(page: EnginePage): EnginePage {
  const { readDocument, getUrl, getCachedUrl, getTitle, waitForSelector } = page;
  return {
    id: page.id,
    navigate: (request) =>
      page.navigate(request).catch((error): NavigationResult => {
        if (!(error instanceof EngineError) || error.code !== 'POLICY_DENIED') throw error;
        const rule = error.details?.rule;
        return {
          status: 'blocked',
          url: request.url,
          redirectChain: [],
          reason: 'egress_policy',
          ...(typeof rule === 'string' ? { rule } : {}),
        };
      }),
    observe: (request) => page.observe(request),
    resolve: (target) => page.resolve(target),
    extract: (request) => page.extract(request),
    events: () => page.events(),
    close: () => page.close(),
    ...(readDocument ? { readDocument: () => readDocument.call(page) } : {}),
    ...(getUrl ? { getUrl: () => getUrl.call(page) } : {}),
    ...(getCachedUrl ? { getCachedUrl: () => getCachedUrl.call(page) } : {}),
    ...(getTitle ? { getTitle: () => getTitle.call(page) } : {}),
    ...(waitForSelector
      ? { waitForSelector: (...wait) => waitForSelector.call(page, ...wait) }
      : {}),
    act: refuse('it can open and read pages, not act on them.'),
    screenshot: refuse('it takes no screenshots.'),
  };
}

export function readOnlySession(
  session: EngineSession,
  {
    warnings,
    version,
    close,
  }: {
    warnings: readonly string[];
    version: string;
    close: (reason?: string) => Promise<void>;
  }
): EngineSession {
  const pages = new WeakMap<EnginePage, EnginePage>();
  const limited = (page: EnginePage): EnginePage => {
    const known = pages.get(page) ?? readOnlyPage(page);
    pages.set(page, known);
    return known;
  };
  return {
    id: session.id,
    disconnected: session.disconnected,
    ...(session.diagnostics
      ? {
          diagnostics: {
            ...session.diagnostics,
            attachment: 'local_launch',
            browserFamily: 'unknown',
            browserVersion: version,
            launchMode: 'headless',
            resourceModel: 'dedicated_local_browser',
          },
        }
      : {}),
    egressProxied: true,
    warnings: [...(session.warnings ?? []), ...warnings],
    newPage: async (options) => limited(await session.newPage(options)),
    pages: async () => (await session.pages()).map(limited),
    cookies: refuse('it gives out no cookies.'),
    close,
  };
}
