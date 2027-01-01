/**
 * Page actions that a human decides (ADR-036). Where this is configured it replaces the
 * approval token, which the agent that wants the action can hand back by itself.
 */
import {
  type AccessSubject,
  GrantError,
  type GrantService,
  type GrantSummary,
} from '@agentbrowser/grants';

export interface ActionToDescribe {
  readonly action: string;
  readonly effect: string;
  readonly url: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly element?: { readonly role?: string; readonly name?: string } | undefined;
  /** Removes registered secrets. Applied before anything is shortened. */
  readonly redact: (text: string) => string;
  /** Whether a value names a stored secret that will be used in its place. */
  readonly isSecret: (value: string) => boolean;
}

const clip = (text: string, length: number): string =>
  text.length > length ? `${text.slice(0, length)}...` : text;

/** Line breaks, control characters, direction marks and blanks could make page text look like ours. */
const plain = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\p{Z}\u115f\u1160\u2800\u3164\uffa0]+/gu, ' ').trim();

/** Query strings and fragments often hold secrets, so they are mentioned, not shown. */
function place(raw: string, redact: (text: string) => string, base?: string): string {
  try {
    const url = new URL(redact(raw), base);
    const rest = url.search || url.hash ? ' (with parameters that are not shown)' : '';
    return `${clip(url.origin === 'null' ? url.protocol : url.origin + url.pathname, 300)}${rest}`;
  } catch {
    return 'an address that cannot be read';
  }
}

const KEY =
  /^(?:(?:Alt|Control|ControlOrMeta|Meta|Shift)\+)*(?:[\x21-\x7e]|Arrow(?:Down|Left|Right|Up)|Backspace|Delete|End|Enter|Escape|F\d{1,2}|Home|Insert|Page(?:Down|Up)|Space|Tab)$/;

type Describe = (value: unknown, input: ActionToDescribe) => string;
const text =
  (label: string): Describe =>
  (value, { isSecret }) =>
    isSecret(String(value))
      ? `${label} from a stored secret`
      : `${label} of ${String(value).length} characters`;
const exact =
  (label: string): Describe =>
  (value) =>
    `${label} ${clip(plain(String(value)), 40)}`;
const count =
  (label: string): Describe =>
  (value) =>
    `${Array.isArray(value) ? value.length : 1} ${label}`;

/**
 * Everything that may be named in the facts, most important first. The agent chooses the
 * parameters, so a name that is not listed here is counted and never repeated.
 */
const PARAMETERS: readonly (readonly [string, Describe])[] = [
  ['method', exact('method')],
  ['url', (value, { url, redact }) => `address ${place(String(value), redact, url)}`],
  ['key', (value) => (KEY.test(String(value)) ? `key ${value}` : 'a key that is not recognized')],
  ['value', text('text')],
  ['text', text('text')],
  ['promptText', text('dialog text')],
  ['body', text('body')],
  ['headers', count('headers')],
  ['values', count('chosen values')],
  ['paths', count('files')],
  [
    'at',
    (value) => {
      const { x, y } = value as { x?: unknown; y?: unknown };
      return `at ${Number(x)}, ${Number(y)}`;
    },
  ],
  ['button', exact('button')],
  ['modifiers', (value) => `modifiers ${clip(plain([value].flat().join('+')), 40)}`],
  ['clickCount', exact('click count')],
  ['count', exact('times')],
  ['direction', exact('direction')],
  ['amount', exact('amount')],
  ['deltaX', exact('sideways')],
  ['deltaY', exact('down')],
  ['delay', exact('delay')],
  ['sensitive', () => 'marked sensitive'],
  ['expectValue', () => 'checks the result'],
  ['sha256', () => 'checks the file'],
  ['mimeType', () => 'sets the file type'],
  ['condition', () => 'waits for a condition'],
];

/** What the human reads. Typed text and request bodies are measured, never quoted. */
export function describeAction(input: ActionToDescribe): GrantSummary {
  const { action, effect, url, parameters, element, redact } = input;
  const { type: _type, target, ref: _ref, ...given } = parameters;
  const names = new Set(Object.keys(given).filter((name) => given[name] !== undefined));
  const details = PARAMETERS.filter(([name]) => names.delete(name)).map(([name, describe]) =>
    describe(given[name], input)
  );
  if (names.size > 0) details.push(`${names.size} more settings that AgentBrowser does not know`);
  if (action === 'press' && target === undefined)
    details.push('goes to whatever has the focus at that moment');
  if (given.at !== undefined) details.push('hits whatever is there at that moment');
  const facts = [`${action} (${effect}) on ${place(url, redact)}`, details.join(', ')];
  const pageText = clip(
    plain(redact([element?.role, element?.name].filter(Boolean).join(' '))),
    200
  );
  return { facts: facts.filter(Boolean).join(': '), ...(pageText ? { pageText } : {}) };
}

export type ActionRefusal = (
  code: 'APPROVAL_REQUIRED' | 'POLICY_DENIED' | 'QUOTA_EXCEEDED',
  message: string,
  details: Record<string, unknown>
) => Error;

export interface PendingAction {
  readonly tenant: string;
  readonly sessionId: string;
  readonly chain: string;
  readonly fingerprint: string;
  readonly summary: GrantSummary;
  readonly refuse: ActionRefusal;
}

/** Passes only while a human's one-time approval of exactly this action is available. */
export function actionGrant(grants: GrantService, pending: PendingAction) {
  const { tenant, sessionId, chain, fingerprint, summary, refuse } = pending;
  const subject: AccessSubject = {
    tenant,
    sessionId,
    chain,
    action: 'act',
    resource: { kind: 'action', fingerprint },
  };
  const ask = (): never => {
    const { id, status } = openRequest();
    if (status === 'denied')
      throw refuse('POLICY_DENIED', 'The operator denied this action.', { requestId: id });
    throw refuse(
      'APPROVAL_REQUIRED',
      // In the text too: a plan reports only the message of the step that stopped it.
      `The operator must approve this action (request ${id}). Once they have, send the same action again. A controlled session needs a new operation id for that.`,
      { requestId: id }
    );
  };
  const openRequest = () => {
    try {
      return grants.request(subject, summary);
    } catch (error) {
      if (error instanceof GrantError && error.code === 'QUOTA_EXCEEDED')
        throw refuse('QUOTA_EXCEEDED', error.message, {});
      throw error;
    }
  };
  return {
    check(): void {
      if (!grants.find(subject)) ask();
    },
    use(): string {
      return (grants.take(subject) ?? ask()).id;
    },
  };
}
