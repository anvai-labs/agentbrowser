/** ADR-025 and ADR-036: the operator allows one copy of their own sign-in into one session. */
import { createHash } from 'node:crypto';
import type { GrantService } from '@agentbrowser/grants';
import { onceGrant } from './action-grants.js';
import type { Refusal } from './ask-operator.js';

/** What a grant can show. Domains are never left out, so more than this cannot be asked for. */
const MAX_FACTS = 1024;

export interface PendingHandoff {
  readonly tenant: string;
  readonly sessionId: string;
  readonly chain: string;
  /** Canonical and sorted. */
  readonly domains: readonly string[];
  /** Cookies found for each domain, without the domains that have none. */
  readonly counts: Readonly<Record<string, number>>;
  readonly refuse: Refusal;
  readonly tooMany: () => Error;
}

export function handoffGrant(grants: GrantService, pending: PendingHandoff) {
  const { tenant, sessionId, chain, domains, counts, refuse } = pending;
  const facts = `copy your own sign-in into this session, for ${domains
    .map((domain) => `${domain} (${counts[domain] ?? 0} cookies)`)
    .join(', ')}`;
  if (facts.length > MAX_FACTS) throw pending.tooMany();
  // Which domains have cookies is part of the question: signing out of one makes it another.
  const asked = domains.map((domain) => [domain, (counts[domain] ?? 0) > 0]);
  const fingerprint = createHash('sha256').update(JSON.stringify(asked)).digest('hex');
  return onceGrant(
    grants,
    {
      tenant,
      sessionId,
      chain,
      action: 'cookie.handoff',
      resource: { kind: 'action', fingerprint },
    },
    {
      summary: { facts },
      what: 'this copy of their sign-in',
      again: 'send the same request again',
      refuse,
    }
  );
}
