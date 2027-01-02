import type { PolicyDocument } from '@agentbrowser/protocol';

/**
 * With a file, Cedar alone decides: an approval rule's own `decision` only acts through a policy
 * keyed on `context.matchedRule`. One that nothing reads would be silently ignored, so the
 * document is refused. Exported documents always reference theirs.
 */
export function unreadDecisions(document: PolicyDocument): string | undefined {
  if (document.version !== 'agentbrowser-policy/v1') return undefined;
  const unread = document.approvalRules
    .map((rule, index) => ({ rule, id: rule.id ?? `rule-${index}` }))
    .filter(
      ({ rule, id }) =>
        rule.decision !== undefined &&
        !document.policies.some(
          (policy) =>
            policy.cedar.includes('matchedRule') && policy.cedar.includes(JSON.stringify(id))
        )
    )
    .map(({ id }) => JSON.stringify(id));
  return unread.length === 0
    ? undefined
    : `approval rules ${unread.join(', ')} carry a decision but no policy reads context.matchedRule for them; with a policy file only Cedar decides — add a policy keyed on that id, or drop the decision`;
}
