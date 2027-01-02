/**
 * ADR-036 and ADR-037: what one session may do after the operator said yes once.
 * Sites are origins that the service read from the browser or the request, never page text.
 */
import type {
  AccessSubject,
  GrantResource,
  GrantService,
  GrantSummary,
} from '@agentbrowser/grants';
import { HOSTED_RULE } from '@agentbrowser/policy-engine';
import { clip, oneUse, plain } from './action-grants.js';
import { askOperator, type Refusal } from './ask-operator.js';

export interface SessionOwner {
  readonly tenant: string;
  readonly sessionId: string;
  readonly chain: string;
}

/** Not a session: a new one has no id to ask about before it exists. */
const NEW_SESSION = 'new session';
const ALL_SITES = 'all sites';

const siteOf = (url: string): string => {
  const { origin, protocol } = new URL(url);
  // Blank and generated pages have no site. They are not the same as any real one.
  return origin === 'null' ? protocol : origin;
};

const listed = (names: readonly string[], shown: number): string =>
  [
    ...names.slice(0, shown).map((name) => clip(plain(name), 60)),
    ...(names.length > shown ? [`${names.length - shown} more`] : []),
  ].join(', ');

/** What to do about risky things that no rule speaks about: the `local` or the `hosted` profile. */
export type OnRisk = 'ask' | 'refuse';

export class SiteAccess {
  constructor(
    /** Absent where nobody can be asked. */
    private readonly grants: GrantService | undefined,
    private readonly owner: SessionOwner,
    private readonly refuse: Refusal,
    private signedIn: boolean,
    /** For changes and uploads that no rule speaks about. */
    readonly onRisk: OnRisk | undefined
  ) {}

  /** A password was, or may have been, typed. It can sign in to other sites too. */
  noteSignIn(): void {
    this.signedIn = true;
  }

  change(url: string): void {
    if (!this.signedIn) return;
    const site = siteOf(url);
    this.refuseUnruled(`changing things on ${site}, where this session may be signed in`);
    this.need('change', site, {
      facts: `click, type and change things on ${site}, where this session may be signed in`,
    });
  }

  upload(url: string, files: readonly string[]): void {
    const site = siteOf(url);
    this.refuseUnruled(`attaching files to pages of ${site}`);
    const names = files.map((file) => file.split(/[\\/]/).at(-1) ?? '');
    this.need('upload', site, {
      facts: `attach files to pages of ${site}: now ${listed(names, 3)}, later any file that it may read`,
    });
  }

  download(url: string): void {
    const site = siteOf(url);
    this.need('download', site, { facts: `download files from ${site}` });
  }

  /** Asked for each program, by its content. */
  program({ sha256: fingerprint, size }: { sha256: string; size: number }, name: string): void {
    const subject = this.subject('download.program', { kind: 'action', fingerprint });
    if (this.grants?.take(subject)) return;
    const pageText = clip(plain(name), 200);
    this.ask(subject, 'this program', 'download it again', {
      facts: `keep a downloaded program: ${size} bytes, SHA-256 ${fingerprint}`,
      ...(pageText ? { pageText } : {}),
    });
  }

  exportCookies(domains: readonly string[]): void {
    const names = [...new Set(domains)].sort();
    this.need('cookie.export', ALL_SITES, {
      facts: `read all cookies of this session, which can sign in as you: now for ${listed(names, 8) || 'no site'}`,
    });
  }

  private refuseUnruled(what: string): void {
    if (this.onRisk === 'refuse')
      throw this.refuse(
        'POLICY_DENIED',
        `The hosted profile refuses ${what}, unless an approval rule says what the action does.`,
        { rule: HOSTED_RULE, review: undefined }
      );
  }

  private need(action: string, site: string, summary: GrantSummary): void {
    const subject = this.subject(action, { kind: 'site', site });
    if (!this.grants?.find(subject))
      this.ask(subject, 'this', 'send only this request or step again', summary);
  }

  private subject(action: string, resource: GrantResource): AccessSubject {
    return { ...this.owner, action, resource };
  }

  private ask(subject: AccessSubject, what: string, again: string, summary: GrantSummary): never {
    if (!this.grants) throw this.refuse('POLICY_DENIED', `Nobody can approve ${what}.`, {});
    return askOperator(this.grants, subject, { summary, what, again, refuse: this.refuse });
  }
}

const MODIFIERS = /^(?:(?:Shift|Control|ControlOrMeta|Alt|Meta)\+)*/;
const TYPES_NOTHING =
  /^(?:Tab|Enter|Escape|Space| |Backspace|Delete|Home|End|Page(?:Up|Down)|Arrow\w+|F\d+|Shift|Control|ControlOrMeta|Alt|Meta|CapsLock)$/;
const SHORTCUT = /^(?:Control|ControlOrMeta|Meta)\+(?:Key)?[acxyz]$/i;

/** Pressing it may put text in a field. Every key that is not known to be harmless may. */
export const mayType = (key: string): boolean =>
  !SHORTCUT.test(key) && !TYPES_NOTHING.test(key.replace(MODIFIERS, ''));

/** Not containers, text or pictures: a click on those presses whatever control is there. */
const CONTROLS =
  /^(?:button|link|checkbox|radio|switch|combobox|listbox|option|tab|slider|spinbutton|textbox|searchbox|menuitem(?:checkbox|radio)?|treeitem)$/;

/**
 * What one answer for a site covers: using the very control that the rules were applied to,
 * as `exactTarget` makes sure. Otherwise a rule for "Pay now" could be passed by pointing near it.
 */
export const isOrdinary = (
  { action, value }: { action: string; value?: unknown },
  element: { readonly role?: string } | undefined
): boolean =>
  CONTROLS.test(element?.role ?? '') &&
  (['click', 'dblclick', 'fill', 'clear', 'check', 'uncheck', 'select'].includes(action) ||
    // A line break is the Enter key.
    (action === 'typeText' && !/[\r\n]/.test(String(value))));

/** Input that can work a control on the page. Without an element, some keys only move about. */
export const worksControls = ({
  action,
  key,
  target,
}: {
  action: string;
  key?: string | undefined;
  target?: unknown;
}): boolean =>
  action === 'press'
    ? target !== undefined || !/^(?:Shift\+)?(?:Tab|Escape|PageUp|PageDown)$/.test(key ?? '')
    : /^(?:click|dblclick|clickAt|check|uncheck|select|fill|typeText|clear|upload|uploadAt)$/.test(
        action
      );

/** One action at a time for each page, except those that another one may be waiting for. */
export const takesTurn = (action: string | undefined): boolean =>
  !['wait', 'acceptDialog', 'dismissDialog'].includes(action ?? '');

/**
 * ADR-025 section 5: a session that holds the operator's own sign-in asks for every site, and
 * an answer is short. Actions with a known high risk are not covered: they ask one by one.
 */
const AS_OPERATOR = { uses: 100, lifetimeMs: 30 * 60 * 1000 };

export function actingAsOperator(
  grants: GrantService,
  owner: SessionOwner,
  url: string,
  refuse: Refusal
) {
  const site = siteOf(url);
  const { uses, lifetimeMs } = AS_OPERATOR;
  return oneUse(
    grants,
    { ...owner, action: 'act.signed-in', resource: { kind: 'site', site } },
    {
      summary: {
        facts: `click, type (stored secrets too) and change things on ${site}, signed in as you: up to ${uses} times within ${lifetimeMs / 60_000} minutes`,
      },
      limits: AS_OPERATOR,
      what: 'acting as them on this site',
      again: 'send only this request or step again',
      refuse,
    }
  );
}

/** Cookies were given to the session, or a person uses or used its browser. */
export const mayArriveSignedIn = (request: {
  readonly cookies?: readonly unknown[] | undefined;
  readonly cdpAttach?: boolean | undefined;
  readonly controlMode?: string | undefined;
}): boolean =>
  (request.cookies?.length ?? 0) > 0 ||
  request.cdpAttach === true ||
  request.controlMode === 'delegated';

/** What a session can only get when it is made, as the operator reads it. */
const AT_CREATION = {
  serviceWorkers: {
    facts: 'open one new session in which sites may run service workers, outside some checks',
    what: 'service workers',
  },
  'cdp.attach': {
    facts: 'open one new session in your own browser, with everything that it is signed in to',
    what: 'attaching to their browser',
  },
  'cookie.seed': {
    facts: 'open one new session with cookies that the agent brings along',
    what: 'a session with cookies',
  },
  'session.headed': {
    facts: 'open one new session with a visible browser window',
    what: 'a visible window',
  },
} as const;
export type CreationQuestion = keyof typeof AT_CREATION;

/** Each new session asks again. */
export function askForNewSession(
  grants: GrantService,
  owner: Omit<SessionOwner, 'sessionId'>,
  action: CreationQuestion,
  refuse: Refusal,
  /** `take` uses the approval up. Call it once the session exists. */
  how: 'find' | 'take'
): void {
  const subject: AccessSubject = {
    ...owner,
    sessionId: NEW_SESSION,
    action,
    resource: { kind: 'action', fingerprint: action },
  };
  if (grants[how](subject)) return;
  const { facts, what } = AT_CREATION[action];
  askOperator(grants, subject, {
    summary: { facts },
    what,
    again: 'create the session again',
    refuse,
  });
}
