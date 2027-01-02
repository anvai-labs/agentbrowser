/**
 * Every downloaded file passes here before anything can reference it. The
 * operator supplies the inspectors (a virus scanner, a hook); an agent cannot
 * see, choose or skip them. Anything but a clean verdict refuses the file,
 * including an inspector that fails, hangs or answers nonsense.
 */
import type { FileContent } from '@agentbrowser/engine';
import type { DownloadRefusalRule } from '@agentbrowser/protocol';

export interface DownloadSubject {
  /** Each reading starts anew and belongs to its reader. */
  readonly content: Pick<FileContent, 'size' | 'read'>;
  readonly sha256: string;
  readonly contentType: string;
  readonly filename?: string;
  /** Where a download by URL was requested from. Unknown for a file the page started. */
  readonly sourceOrigin?: string;
  readonly sessionId: string;
  readonly tenantId?: string;
}

export type UnscannableReason = 'too-large' | 'encrypted' | 'unreadable';

export type DownloadVerdict =
  | { readonly verdict: 'clean' }
  | { readonly verdict: 'infected'; readonly signature: string }
  | { readonly verdict: 'unscannable'; readonly reason: UnscannableReason };

export interface DownloadInspector {
  /** Shown in refusals; no secrets. */
  readonly name: string;
  /** `signal` aborts when the answer is no longer wanted, also after a late one. */
  inspect(subject: DownloadSubject, signal: AbortSignal): Promise<DownloadVerdict>;
}

export interface DownloadRefusal {
  readonly rule: DownloadRefusalRule;
  readonly inspector: string;
  readonly sha256: string;
  /** What the scanner calls the threat, or why it could not read the file. */
  readonly finding?: string;
}

/** `none`: no inspector is configured. `clean`: every inspector said so, which is not proof of safety. */
export type DownloadScan = 'none' | 'clean';

export interface DownloadInspectionOptions {
  /** For all inspectors together, and a tenth of a second more for each MiB. */
  readonly timeoutMs?: number;
  /** For fetching and inspecting one file: below the 30 s at which the SDK and CLI stop waiting. */
  readonly totalMs?: number;
  /** Files fetched and inspected at once: overall, for one tenant and for one session. */
  readonly maxConcurrent?: number;
  readonly maxConcurrentPerTenant?: number;
  readonly maxConcurrentPerSession?: number;
}

/** One file's place among those in progress. */
export interface InspectionSlot {
  readonly expiresAt: number;
  /** Keeps the place taken until `work` ends, even when nobody waits for its answer. */
  hold(work: Promise<unknown>): void;
}

/** A slow scanner still reads this many bytes in a millisecond. */
const SCANNED_PER_MS = (10 * 1024 * 1024) / 1000;
const UNSCANNABLE: readonly UnscannableReason[] = ['too-large', 'encrypted', 'unreadable'];
/** Threat names as scanners write them; no spaces, so a file cannot smuggle a sentence in. */
const SIGNATURE = /^[\w.:/()+-]{1,100}$/;

export class DownloadInspection {
  private readonly inspectors: readonly DownloadInspector[];
  private readonly timeoutMs: number;
  private readonly totalMs: number;
  private readonly limits: { all: number; tenant: number; session: number };
  private readonly active = new Set<{ sessionId: string; tenantId: string | undefined }>();

  constructor(
    inspectors: readonly DownloadInspector[] = [],
    options: DownloadInspectionOptions = {}
  ) {
    this.inspectors = [...inspectors];
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.totalMs = options.totalMs ?? 28_000;
    this.limits = {
      all: options.maxConcurrent ?? 8,
      tenant: options.maxConcurrentPerTenant ?? 4,
      session: options.maxConcurrentPerSession ?? 2,
    };
  }

  /**
   * Runs `work`, which fetches one file and has it inspected, or returns
   * undefined when too many are in progress. Taken before the bytes exist, so
   * waiting files cannot pile up. The slot stays taken until every
   * inspector really ended: one that ignores its signal still holds the file,
   * and if it never ends, later downloads are refused rather than unbounded.
   */
  async reserve<Result>(
    owner: { readonly sessionId: string; readonly tenantId?: string | undefined },
    work: (slot: InspectionSlot) => Promise<Result>,
    { extraMs = 0, large = false }: { readonly extraMs?: number; readonly large?: boolean } = {}
  ): Promise<{ readonly result: Result } | undefined> {
    const held: Promise<unknown>[] = [];
    const slot: InspectionSlot = {
      expiresAt: performance.now() + this.totalMs + extraMs,
      hold: (pending) => void held.push(pending),
    };
    // Small files that nobody inspects need no place.
    if (this.inspectors.length === 0 && !large) return { result: await work(slot) };
    const entry = { sessionId: owner.sessionId, tenantId: owner.tenantId };
    const taken = [...this.active];
    if (
      taken.length >= this.limits.all ||
      taken.filter(({ tenantId }) => tenantId === entry.tenantId).length >= this.limits.tenant ||
      taken.filter(({ sessionId }) => sessionId === entry.sessionId).length >= this.limits.session
    )
      return undefined;
    this.active.add(entry);
    try {
      return { result: await work(slot) };
    } finally {
      void Promise.allSettled(held).then(() => this.active.delete(entry));
    }
  }

  async inspect(
    subject: DownloadSubject,
    session: AbortSignal,
    slot: InspectionSlot
  ): Promise<{ readonly scan: DownloadScan } | { readonly refusal: DownloadRefusal }> {
    if (this.inspectors.length === 0) return { scan: 'none' };
    session.throwIfAborted();
    const stop = new AbortController();
    const onSessionEnd = () => stop.abort();
    session.addEventListener('abort', onSessionEnd, { once: true });
    const wanted = this.timeoutMs + subject.content.size / SCANNED_PER_MS;
    const timeLeft = Math.min(wanted, Math.max(0, slot.expiresAt - performance.now()));
    const timer = setTimeout(() => stop.abort(), timeLeft);
    try {
      for (const inspector of this.inspectors) {
        const refusal = await refusalFrom(inspector, subject, stop.signal, slot);
        session.throwIfAborted();
        if (refusal !== undefined)
          return { refusal: { ...refusal, inspector: inspector.name, sha256: subject.sha256 } };
      }
      return { scan: 'clean' };
    } finally {
      clearTimeout(timer);
      session.removeEventListener('abort', onSessionEnd);
      stop.abort();
    }
  }
}

/** Why this inspector refuses the file; undefined only for a clean verdict. */
async function refusalFrom(
  inspector: DownloadInspector,
  subject: DownloadSubject,
  signal: AbortSignal,
  slot: InspectionSlot
): Promise<Pick<DownloadRefusal, 'rule' | 'finding'> | undefined> {
  const unavailable = { rule: 'download.scanner-unavailable' } as const;
  if (signal.aborted) return unavailable;
  // The race covers an inspector that ignores its signal.
  const stopped = new Promise<undefined>((resolve) => {
    signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  try {
    const inspecting = inspector.inspect(subject, signal);
    slot.hold(inspecting);
    const answer = await Promise.race([inspecting, stopped]);
    switch (answer?.verdict) {
      case 'clean':
        return undefined;
      case 'infected': {
        const signature: unknown = answer.signature;
        const named = typeof signature === 'string' && SIGNATURE.test(signature);
        return { rule: 'download.infected', finding: named ? signature : 'unnamed' };
      }
      case 'unscannable': {
        const reason = UNSCANNABLE.find((known) => known === answer.reason) ?? 'unreadable';
        return { rule: 'download.unscannable', finding: reason };
      }
      default:
        return unavailable;
    }
  } catch {
    return unavailable;
  }
}
