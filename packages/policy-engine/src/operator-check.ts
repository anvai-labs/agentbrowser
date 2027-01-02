import type { PolicyDecision } from '@agentbrowser/protocol';
import {
  type AuthorizationRequest,
  type Authorizer,
  asksOperator,
  isDefaultCapability,
  isDefaultRefusal,
} from './authorizer.js';
import { type PolicyCheckAnswer, type PolicyCheckRequest, policyCheck } from './check.js';

/** When a person is asked (ADR-036). */
export interface OperatorAnswers {
  /** Actions that need an approval wait for the operator. */
  readonly approvals: boolean;
  /** What the rules say nothing about and could do harm: `local` asks as well, `hosted` refuses. */
  readonly onRisk: 'ask' | 'refuse' | undefined;
  /** A sign-in can be copied at all. */
  readonly handoff: boolean;
}

const ON_RISK: ReadonlySet<string> = new Set(['downloads', 'serviceWorkers', 'cookie.export']);
/** Whether the `local` profile asks, because the rules say nothing and it could do harm. */
export const asksOnRisk = (action: string, decision: PolicyDecision): boolean =>
  ON_RISK.has(action) && decision.allowed && isDefaultCapability(decision);
/** Nobody can know what these will touch, so each one is asked about. */
const ALWAYS: ReadonlySet<string | undefined> = new Set(['clickAt', 'uploadAt']);
/** Longer names do not exist, and nobody is asked about them. */
const MAX_HOST = 253;

/** Who is asked is added below: here nobody knows yet whether anybody can be. */
const unmarked = (entry: PolicyCheckAnswer[number]): PolicyCheckAnswer[number] => {
  if (entry.answer.kind !== 'decision') return entry;
  const { approval, ...decision } = entry.answer.decision;
  return approval ? { ...entry, answer: { kind: 'decision', decision } } : entry;
};

/** The same rules, as if the operator had said yes to every address that can be asked about. */
const supposing = (authorizer: Authorizer, onRisk: boolean): Authorizer => ({
  version: authorizer.version,
  decide(request: AuthorizationRequest): PolicyDecision {
    const decision = authorizer.decide(request);
    const address = request.action === 'request.loopback' || request.action === 'request.private';
    const lifted = asksOperator(decision) || (onRisk && address && isDefaultRefusal(decision));
    return lifted ? { ...decision, allowed: true } : decision;
  },
});

/**
 * `policyCheck`, and where the operator has the last word. `allowed` stays what the rules say
 * without them, so a refusal with `approval` can still become a yes.
 */
export function operatorCheck(
  authorizer: Authorizer,
  request: PolicyCheckRequest,
  { approvals, onRisk: risk, handoff }: OperatorAnswers
): PolicyCheckAnswer {
  const onRisk = risk === 'ask';
  const raw = policyCheck(authorizer, request);
  const answers = raw.map(unmarked);
  const { action } = request;
  const allows = (asked: PolicyCheckAnswer[number] | undefined): boolean =>
    asked?.answer.kind === 'decision' && asked.answer.decision.allowed;
  const mark = (asks: (decision: PolicyDecision, index: number) => boolean): PolicyCheckAnswer =>
    answers.map((entry, index) =>
      entry.answer.kind === 'decision' && asks(entry.answer.decision, index)
        ? {
            ...entry,
            answer: {
              kind: 'decision',
              decision: { ...entry.answer.decision, approval: 'operator' },
            },
          }
        : entry
    );

  if (action === 'act' || action === 'act.unattended') {
    const [attended] = policyCheck(authorizer, { ...request, action: 'act' });
    const [unattended] = policyCheck(authorizer, { ...request, action: 'act.unattended' });
    const subject = request.context?.action;
    if (risk === 'refuse' && allows(attended)) {
      const { effect = 'unknown', matchedRule } = request.context ?? {};
      const unruled = subject === 'upload' && effect === 'unknown' && matchedRule === undefined;
      const needsApproval = ALWAYS.has(subject) || !allows(unattended);
      if ((unruled && allows(unattended)) || (needsApproval && !approvals))
        return answers.map((entry) => ({
          ...entry,
          answer: {
            kind: 'decision',
            decision: {
              allowed: false,
              reason: unruled
                ? 'the hosted profile refuses this unless an approval rule says what it does'
                : 'the hosted profile refuses this, because it needs an approval and nobody can be asked',
              ruleMatched: 'profile.hosted',
            },
          },
        }));
    }
    const risky = ALWAYS.has(subject) || (onRisk && subject === 'upload');
    const asks = approvals && allows(attended) && (risky || !allows(unattended));
    return mark(() => asks);
  }
  // The operator decides each copy of their sign-in, whatever else is set.
  if (action === 'cookie.handoff') return mark(({ allowed }) => handoff && allowed);
  if (!approvals) return answers;
  if (!action.startsWith('request'))
    return mark((decision, index) => {
      const rule = raw[index]?.answer;
      return (
        (rule?.kind === 'decision' && asksOperator(rule.decision)) ||
        (onRisk && asksOnRisk(action, decision))
      );
    });
  if ((request.target?.length ?? 0) > MAX_HOST) return answers;
  const willing = (all: boolean) => supposing(authorizer, onRisk && all);
  const supposed = policyCheck(willing(action === 'request'), request);
  // The narrower questions are about one rule, and others decide as well.
  const opens =
    action === 'request' ||
    policyCheck(willing(true), { ...request, action: 'request' }).some(allows);
  return mark(({ allowed }, index) => !allowed && opens && allows(supposed[index]));
}
