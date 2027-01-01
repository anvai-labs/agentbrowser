import type { BrowserContext, Frame, Page, Request } from 'playwright';

/** How long a request the browser sent, but reported lost, still counts. */
const UNANSWERED_MS = 20_000;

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
 *
 * A request the browser sent and then reported lost may be a `keepalive` or
 * beacon that is still running; nothing tells them apart. It keeps counting for
 * UNANSWERED_MS. A server that answers later than that is the remaining gap.
 */
export class InFlightRequests {
  readonly requests = new Set<Request>();
  /** Requests the browser's own network stack sends. */
  private readonly native = new WeakSet<Request>();
  private readonly documents = new Map<Frame, Set<DocumentWaiter>>();
  /** Navigations of a popup Playwright has not announced yet, so without a frame. */
  private readonly frameless = new Map<Request, DocumentWaiter>();

  constructor(
    context: BrowserContext,
    private readonly unansweredMs = UNANSWERED_MS
  ) {
    context.on('page', (page) => {
      this.watch(page);
      for (const [request, waiter] of this.frameless) this.bind(request, waiter);
    });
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
    const completed = this.completion(request, document.gone);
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

  private async completion(request: Request, documentGone: Promise<void>): Promise<void> {
    const response = await request.response().catch(() => null);
    if (response !== null) {
      // Firefox and WebKit never report the end of a response that has no body.
      if (response.status() === 204 || response.status() === 205) return;
      await Promise.race([response.finished().catch(() => {}), documentGone]);
    } else if (this.native.has(request)) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.unansweredMs).unref());
    }
  }

  private documentOf(request: Request): { gone: Promise<void>; forget: () => void } {
    let settle = () => {};
    const gone = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const waiter: DocumentWaiter = {
      settle,
      ...(request.isNavigationRequest() ? { ownUrl: withoutHash(request.url()) } : {}),
    };
    this.bind(request, waiter);
    return {
      gone,
      forget: () => {
        this.frameless.delete(request);
        if (waiter.frame === undefined) return;
        const waiters = this.documents.get(waiter.frame);
        waiters?.delete(waiter);
        if (waiters?.size === 0) this.documents.delete(waiter.frame);
      },
    };
  }

  private bind(request: Request, waiter: DocumentWaiter): void {
    let frame: Frame;
    try {
      frame = request.frame();
      // Announced already closed: no event will follow.
      if (frame.isDetached() || frame.page().isClosed()) waiter.settle();
    } catch {
      // A service worker's request has no document; a popup's gets one later.
      if (request.isNavigationRequest()) this.frameless.set(request, waiter);
      return;
    }
    this.frameless.delete(request);
    waiter.frame = frame;
    // Announced after its first document committed.
    if (waiter.ownUrl === withoutHash(frame.url())) waiter.ownUrl = undefined;
    this.documents.set(frame, (this.documents.get(frame) ?? new Set()).add(waiter));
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
  frame?: Frame;
  /** Set while a navigation request has not committed its own document. */
  ownUrl?: string | undefined;
}

const withoutHash = (url: string): string => url.split('#', 1)[0] ?? url;
