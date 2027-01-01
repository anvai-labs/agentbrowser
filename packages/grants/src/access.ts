/** What one layer says about one access. */
export type Verdict = 'allow' | 'ask' | 'deny';

/**
 * ADR-036 section 1, the only place this rule is written. Any deny wins. Otherwise
 * any ask needs a grant. Otherwise allow. No layer at all is a deny.
 *
 * `takeGrant` runs only when a grant is what decides, because taking one may use it up.
 */
export function resolveAccess(verdicts: readonly Verdict[], takeGrant: () => boolean): Verdict {
  if (verdicts.length === 0 || verdicts.includes('deny')) return 'deny';
  if (!verdicts.every((verdict) => verdict === 'allow')) return takeGrant() ? 'allow' : 'ask';
  return 'allow';
}
