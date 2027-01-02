import type { PolicyDecision } from '@agentbrowser/protocol';
import {
  type AuthorizationRequest,
  type Authorizer,
  isDefaultCapability,
  isDefaultRefusal,
} from './authorizer.js';
import { type PolicyCheckAnswer, type PolicyCheckRequest, policyCheck } from './check.js';

/** When a person is asked (ADR-036). */
export interface OperatorAnswers {
  /** Actions that need an approval wait for the operator. */
  readonly approvals: boolean;
  /** So does what the rules say nothing about and could do harm: the `local` profile. */
  readonly onRisk: boolean;
  /** A sign-in can be copied at all. */
  readonly handoff: boolean;
}

const ON_RISK: ReadonlySet<string> = new Set(['downloads', 'serviceWorkers', 'cookie.export']);
/** Nobody can know what these will touch, so each one is asked about. */
const ALWAYS: ReadonlySet<string | undefined> = new Set(['clickAt', 'uploadAt']);
/** Longer names do not exist, and nobody is asked about them. */
const MAX_HOST = 253;

/** The same rules, as if the operator had said yes to every address that can be asked about. */
const supposing = (authorizer: Authorizer): Authorizer => ({
  version: authorizer.version,
  decide(request: AuthorizationRequest): PolicyDecision {
    const decision = authorizer.decide(request);
    const address = request.action === 'request.loopback' || request.action === 'request.private';
    return address && isDefaultRefusal(decision) ? { ...decision, allowed: true } : decision;
  },
});

/**
 * `policyCheck`, and where the operator has the last word. `allowed` stays what the rules say
 * without them, so a refusal with `approval` can still become a yes.
 */
export function operatorCheck(
  authorizer: Authorizer,
  request: PolicyCheckRequest,
  { approvals, onRisk, handoff }: OperatorAnswers
): PolicyCheckAnswer {
  const answers = policyCheck(authorizer, request);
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
    const risky = ALWAYS.has(subject) || (onRisk && subject === 'upload');
    const asks = approvals && allows(attended) && (risky || !allows(unattended));
    return mark(() => asks);
  }
  // The operator decides each copy of their sign-in, whatever else is set.
  if (action === 'cookie.handoff') return mark(({ allowed }) => handoff && allowed);
  if (!onRisk) return answers;
  if (ON_RISK.has(action))
    return mark((decision) => decision.allowed && isDefaultCapability(decision));
  // The narrower questions are about one rule, and others decide as well.
  if (action !== 'request' || (request.target?.length ?? 0) > MAX_HOST) return answers;
  const supposed = policyCheck(supposing(authorizer), request);
  return mark(({ allowed }, index) => !allowed && allows(supposed[index]));
}
