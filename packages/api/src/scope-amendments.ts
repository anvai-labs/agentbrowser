/**
 * ADR-028, ADR-029 and ADR-036: widening the scope of a session that is running, by the operator's
 * own request or by one approval of exactly this change. It is on record before it takes effect.
 */
import { createHash } from 'node:crypto';
import { hostMatchesPattern } from '@agentbrowser/core';
import type { GrantService } from '@agentbrowser/grants';
import type { EngagementScopePolicy } from '@agentbrowser/policy';
import {
  type EngagementScopeStatus,
  SCOPE_HOST_PATTERN,
  type ScopeAssetAmendment,
  type ScopeBudgetTopup,
} from '@agentbrowser/protocol';
import { oneUse } from './action-grants.js';
import type { Refusal } from './ask-operator.js';
import type { EngagementLedger } from './engagement-ledger.js';

/** What a grant can show. Nothing is left out of a question, so longer ones cannot be asked. */
const MAX_FACTS = 1024;

interface Planned {
  readonly revision: number;
  readonly afterSha256: string;
  readonly assets?: ScopeAssetAmendment['assetHosts'];
}

export const SCOPE_CHANGES = ['scope.budget', 'scope.amendment'] as const;

export interface ScopeChange {
  readonly expectedRevision: number;
  /** Starts the names of its two records. */
  readonly record: (typeof SCOPE_CHANGES)[number];
  facts(now: EngagementScopeStatus, next: Planned): string;
  /** Calls `commit` once the change is known to be valid, and makes it if that returns. */
  apply(
    scope: EngagementScopePolicy,
    commit: (next: Planned) => Promise<void>
  ): Promise<EngagementScopeStatus>;
}

const HOST = new RegExp(SCOPE_HOST_PATTERN);

/** The agent chose these names when it opened the session, in any form, so only hosts are repeated. */
function programs({ allowedHosts }: EngagementScopeStatus): string {
  const shown = allowedHosts.filter((name) => name.length <= 253 && HOST.test(name)).slice(0, 3);
  const others = allowedHosts.length - shown.length;
  const more = others > 0 ? [`${others} more that are not shown`] : [];
  return `for the scope of ${[...shown, ...more].join(', ')}`;
}

/** What is allowed there, never what the agent calls it. */
const MEANS = {
  asset: 'load files such as scripts, styles and images from',
  resource: 'send data to and load anything from',
} as const;

/** How far a name reaches, as the rules for hosts see it. */
function reach(host: string): string {
  if (host.startsWith('.')) return `every name that ends in ${host}`;
  return hostMatchesPattern(`a.${host}`, host) ? `${host} and all names under it` : host;
}

export const budgetChange = ({
  requestBudget,
  expectedRevision,
}: ScopeBudgetTopup): ScopeChange => ({
  expectedRevision,
  record: 'scope.budget',
  facts: (now) =>
    `raise the request budget from ${now.budget?.limit} to ${requestBudget} requests, ${now.budget?.spent} used so far, ${programs(now)}`,
  apply: (scope, commit) => scope.topUpBudget(requestBudget, expectedRevision, commit),
});

export const assetChange = ({
  assetHosts,
  expectedRevision,
}: ScopeAssetAmendment): ScopeChange => ({
  expectedRevision,
  record: 'scope.amendment',
  facts: (now, { assets = [] }) => {
    const known = new Set(now.assetHosts?.map(({ host }) => host));
    const added = assets.filter(({ host }) => !known.has(host));
    const kinds = (['resource', 'asset'] as const).flatMap((kind) => {
      const hosts = added.filter((entry) => entry.class === kind).map(({ host }) => reach(host));
      return hosts.length > 0 ? [`${MEANS[kind]} ${hosts.join(', ')}`] : [];
    });
    return `let pages ${kinds.join('; and ')}; ${programs(now)}`;
  },
  apply: (scope, commit) => scope.appendAssets(assetHosts, expectedRevision, commit),
});

/** Who allows a change. It is called last, when nothing but the record is missing. */
export type Authorize = (
  change: ScopeChange,
  next: Planned,
  now: EngagementScopeStatus
) => Readonly<Record<string, unknown>>;

export const byOperator: Authorize = () => ({ authorizedBy: 'human-operator' });

export const byGrant =
  (
    grants: GrantService,
    session: { tenant: string; sessionId: string; chain: string },
    refuse: Refusal,
    tooLong: () => Error
  ): Authorize =>
  (change, next, now) => {
    const facts = change.facts(now, next);
    if (facts.length > MAX_FACTS) throw tooLong();
    // The result is what is approved, so an approval cannot fit another change or another moment.
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([change.record, next.revision, next.afterSha256]))
      .digest('hex');
    const grant = oneUse(
      grants,
      { ...session, action: change.record, resource: { kind: 'action', fingerprint } },
      {
        summary: { facts },
        what: 'this change of the scope',
        again: 'send the same request again',
        refuse,
      }
    );
    return { authorizedBy: 'grant', grantId: grant.use() };
  };

export interface ScopeAmendment {
  readonly scope: EngagementScopePolicy;
  readonly ledger: EngagementLedger;
  readonly change: ScopeChange;
  readonly authorize: Authorize;
  readonly evidence: Readonly<Record<string, unknown>>;
  /** Throws once the session has ended. */
  readonly current: () => void;
  readonly notRecorded: () => Error;
}

export async function amendScope(amendment: ScopeAmendment): Promise<EngagementScopeStatus> {
  const { scope, ledger, change, authorize, current } = amendment;
  let evidence: Record<string, unknown> | undefined;
  try {
    const status = await change.apply(scope, async (next) => {
      const authority = authorize(change, next, scope.status());
      evidence = {
        expectedRevision: change.expectedRevision,
        ...next,
        ...authority,
        ...amendment.evidence,
      };
      await ledger.appendCritical(`${change.record}.authorized`, evidence);
      current();
    });
    if (evidence) await ledger.appendCritical(`${change.record}.completed`, evidence);
    current();
    return status;
  } catch (error) {
    if (evidence !== undefined || ledger.state !== 'open') scope.stop('amendment incomplete');
    if (evidence !== undefined && !(error instanceof Error && 'code' in error))
      throw amendment.notRecorded();
    throw error;
  }
}
