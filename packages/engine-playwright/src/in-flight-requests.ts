import type { BrowserContext, Frame, Page, Request } from 'playwright';

/**
 * A routed context's requests that could still change its cookies (ADR-033 live
 * reseed). A request counts while either side can still store a Set-Cookie:
 *
 * - ours: until the route handler returns. A Node-side fetch keeps running, and
 *   writes to the jar, after the page that asked for it is gone.
 * - the browser's: until the response completes, for every redirect hop.
 *
 * Chromium reports neither a finish nor a failure for a request whose document
 * went away, so that ends the browser's side too, but only when it is safe:
 * once the headers arrived (the browser stores cookies first), or when our
 * handler answered without handing the request to the browser's network stack.
 * Anything else counts until its page closes: refusing a reseed is recoverable,
 * an old login on the new jar is not.
 *
 * Known gap: WebKit reports a `keepalive` POST as failed when its page navigates,
 * though it is still running, so that response can still store a cookie.
 */
export class InFlightRequests {
  readonly requests = new Set<Request>();
  /** Requests the browser's own network stack sends. */
  private readonly native = new WeakSet<Request>();
  private readonly documents = new Map<Frame, Set<DocumentWaiter>>();

  constructor(context: BrowserContext) {
    context.on('page', (page) => this.watch(page));
    // The browser follows redirects itself; only the first hop is routed.
    context.on('request', (request) => {
      if (request.redirectedFrom() === null) return;
      this.markNative(request);
      void this.during(request, async () => {});
    });
  }

  /** Counts `request` from now until `handle` returned and the browser is done with it. */
  async during(request: Request, handle: () => Promise<void>): Promise<void> {
    // Only real Playwright requests carry the settle chain; handler-level
    // test stubs (and any odd request shape) are not network to await.
    if (typeof request.response !== 'function') return handle();
    this.requests.add(request);
    const document = this.documentOf(request);
    const completed = request
      .response()
      .then((response) =>
        response === null ? null : Promise.race([response.finished(), document.gone])
      )
      .catch(() => {});
    try {
      await handle();
    } finally {
      const done = this.native.has(request) ? completed : Promise.race([completed, document.gone]);
      void done.then(() => {
        document.forget();
        this.requests.delete(request);
      });
    }
  }

  /** The handler is about to hand this request to the browser's own network stack. */
  markNative(request: Request): void {
    this.native.add(request);
  }

  private documentOf(request: Request): { gone: Promise<void>; forget: () => void } {
    let frame: Frame;
    try {
      frame = request.frame();
    } catch {
      // A service worker's request, or a navigation whose frame is not known yet.
      return { gone: new Promise(() => {}), forget: () => {} };
    }
    let settle = () => {};
    const gone = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const waiter: DocumentWaiter = {
      settle,
      ...(request.isNavigationRequest() ? { ownUrl: withoutHash(request.url()) } : {}),
    };
    const waiters = this.documents.get(frame) ?? new Set();
    this.documents.set(frame, waiters.add(waiter));
    return {
      gone,
      forget: () => {
        waiters.delete(waiter);
        if (waiters.size === 0 && this.documents.get(frame) === waiters)
          this.documents.delete(frame);
      },
    };
  }

  private watch(page: Page): void {
    const detached = (frame: Frame) => {
      for (const waiter of this.documents.get(frame) ?? []) waiter.settle();
    };
    page.on('framenavigated', (frame) => {
      for (const waiter of this.documents.get(frame) ?? []) {
        // A navigation's own commit starts its document; the next one ends it.
        if (waiter.ownUrl === withoutHash(frame.url())) waiter.ownUrl = undefined;
        else waiter.settle();
      }
    });
    page.on('framedetached', detached);
    page.on('close', () => {
      for (const frame of page.frames()) detached(frame);
    });
  }
}

interface DocumentWaiter {
  readonly settle: () => void;
  /** Set while a navigation request has not committed its own document. */
  ownUrl?: string | undefined;
}

const withoutHash = (url: string): string => url.split('#', 1)[0] ?? url;
