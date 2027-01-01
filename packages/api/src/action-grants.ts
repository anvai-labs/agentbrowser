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
}

const clip = (text: string, length: number): string =>
  text.length > length ? `${text.slice(0, length)}...` : text;

/** Line breaks, control characters and direction marks could make page text look like ours. */
const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();

/** Query strings and fragments often hold secrets, so they are mentioned, not shown. */
function place(raw: string, base?: string): string {
  try {
    const url = new URL(raw, base);
    const rest = url.search || url.hash ? ' (with parameters that are not shown)' : '';
    return `${clip(url.origin === 'null' ? url.protocol : url.origin + url.pathname, 300)}${rest}`;
  } catch {
    return 'an address that cannot be read';
  }
}

/** What the human reads. Typed text and request bodies are measured, never quoted. */
export function describeAction(input: ActionToDescribe): GrantSummary {
  const { type: _type, target: _target, ref: _ref, ...parameters } = input.parameters;
  const details: string[] = [];
  const others: string[] = [];
  for (const [name, value] of Object.entries(parameters)) {
    if (value === undefined) continue;
    if (name === 'method') details.push(`method ${clip(plain(String(value)), 20)}`);
    else if (name === 'url') details.push(`address ${place(String(value), input.url)}`);
    else if (name === 'key') details.push(`key ${clip(plain(String(value)), 40)}`);
    else if (typeof value === 'number') details.push(`${name} ${value}`);
    else if (typeof value === 'string') details.push(`${name} of ${value.length} characters`);
    else others.push(name);
  }
  if (others.length > 0) details.push(`also sets ${others.join(', ')}`);
  const facts = `${input.action} (${input.effect}) on ${place(input.url)}${details.length > 0 ? `: ${details.join(', ')}` : ''}`;
  const pageText = clip(
    plain([input.element?.role, input.element?.name].filter(Boolean).join(' ')),
    200
  );
  return { facts: clip(facts, 1000), ...(pageText ? { pageText } : {}) };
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
      'The operator must approve this action. Wait for their decision on the request, then send the same action again.',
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
