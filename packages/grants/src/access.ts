/** What one layer says about one access. */
export type Verdict = 'allow' | 'ask' | 'deny';

/**
 * ADR-036 section 1, the only place this rule is written. Any deny wins. Otherwise
 * any ask needs a grant. Otherwise allow. No layer at all is a deny.
 *
 * `takeGrant` runs only when a grant is what decides, because taking one may use it up.
 */
export function resolveAccess(verdicts: readonly Verdict[], takeGrant: () => boolean): Verdict {
  if (verdicts.length === 0) return 'deny';
  let asks = false;
  for (const verdict of verdicts) {
    if (verdict === 'ask') asks = true;
    // Not only 'deny': a value that is none of the three must not become a question.
    else if (verdict !== 'allow') return 'deny';
  }
  if (asks) return takeGrant() ? 'allow' : 'ask';
  return 'allow';
}
