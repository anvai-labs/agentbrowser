import type { ActionRiskClassification, ApprovalMode, RuledControl } from '@agentbrowser/core';
import type { EgressExceptionContext, EgressExceptions } from '@agentbrowser/policy';
import type { PolicyDecision } from '@agentbrowser/protocol';

/**
 * ADR-024 §5: whether a classified action may run at all (`act`), and whether
 * it may run without an approval token (`act.unattended`).
 */
export type ActAuthorizationRequest = {
  action: 'act' | 'act.unattended';
  /** `tenantId` is bound by the service (TD-15 phase 4), never by a caller. */
  context: ActionRiskClassification & { tenantId?: string };
};

/**
 * ADR-024 §3: exceptions to the floor-default loopback and private blocks,
 * which only these dedicated actions can grant.
 */
export type EgressAuthorizationRequest = {
  action: 'request.loopback' | 'request.private';
  context: EgressExceptionContext;
};

/**
 * Whether the operator refuses a destination outright, public ones included.
 * Only an explicit `forbid` refuses: public egress stays open when no rule
 * speaks about it.
 */
export type RequestAuthorizationRequest = {
  action: 'request';
  context: EgressExceptionContext;
};

/** ADR-024 §1: capabilities a session can ask for, which the operator grants. */
export type CapabilityAction =
  | 'cdp.attach'
  | 'downloads'
  | 'serviceWorkers'
  | 'cookie.seed'
  | 'cookie.export'
  | 'session.headed';

export type CapabilityAuthorizationRequest = {
  action: CapabilityAction;
  context: { tenantId?: string };
};

/**
 * TD-BROWSER-16 phase 6 (ADR-025 section 3): one decision per requested
 * handoff domain. Deny fails the whole handoff; rule ids surface in audit.
 */
export type CookieHandoffAuthorizationRequest = {
  action: 'cookie.handoff';
  context: { domain: string; tenantId?: string };
};

export type AuthorizationRequest =
  | ActAuthorizationRequest
  | RequestAuthorizationRequest
  | EgressAuthorizationRequest
  | CapabilityAuthorizationRequest
  | CookieHandoffAuthorizationRequest;

/**
 * The one seam every operator-chosen decision goes through (TD-BROWSER-15).
 * Decisions are synchronous: implementations pre-parse whatever they need. A
 * thrown error is a bug; implementations deny rather than throw.
 */
export interface Authorizer {
  /** Identifies the policy that made a decision; stamped on sessions later. */
  readonly version: string;
  /** The controls that `act` rules single out by name or role. */
  readonly ruledControls?: readonly RuledControl[] | undefined;
  decide(request: AuthorizationRequest): PolicyDecision;
}

/** The answer for a destination no operator rule refuses. */
export const REQUEST_NOT_FORBIDDEN: PolicyDecision = Object.freeze({
  allowed: true,
  reason: 'public addresses are not blocked by the floor',
  ruleMatched: 'floor.public',
});

/** The three-valued approval outcome from the two `act` questions. */
export function approvalModeOf(
  authorizer: Authorizer,
  context: ActionRiskClassification
): ApprovalMode {
  if (!authorizer.decide({ action: 'act', context }).allowed) return 'deny';
  return authorizer.decide({ action: 'act.unattended', context }).allowed ? 'allow' : 'required';
}

/** What refuses a destination when the operator wrote no rule about it. */
const DEFAULT_REFUSALS: ReadonlySet<string | undefined> = new Set([
  'default.deny',
  'env.block-loopback',
  'env.block-private',
]);

/**
 * Whether a refused address is refused only because no rule speaks about it. A forbid in a policy
 * file is named in `rulesMatched`. It counts as a rule whatever its id, also where
 * `policy export` copied a default into the file.
 */
export const isDefaultRefusal = ({ allowed, ruleMatched, rulesMatched }: PolicyDecision): boolean =>
  !allowed && rulesMatched === undefined && DEFAULT_REFUSALS.has(ruleMatched);

/** Whether a capability is allowed only because no rule speaks about it. */
export const isDefaultCapability = ({ ruleMatched, rulesMatched }: PolicyDecision): boolean =>
  (rulesMatched ?? [ruleMatched]).every((rule) => rule === 'env.capability.default');

/** Refused until the operator says yes, because a rule wants them asked (policy version 2). */
export const asksOperator = ({ allowed, approval }: PolicyDecision): boolean =>
  !allowed && approval === 'operator';

/** NetworkPolicy's exception hook, answered by an Authorizer. */
export function egressExceptionsOf(authorizer: Authorizer): EgressExceptions {
  return Object.freeze({
    allowLoopback: (context: EgressExceptionContext) =>
      authorizer.decide({ action: 'request.loopback', context }).allowed,
    allowPrivate: (context: EgressExceptionContext) =>
      authorizer.decide({ action: 'request.private', context }).allowed,
    allowRequest: (context: EgressExceptionContext) =>
      authorizer.decide({ action: 'request', context }).allowed,
    mayAsk: (context: EgressExceptionContext, orUnruled: boolean) =>
      (['request', ...context.addressClasses.map((type) => `request.${type}` as const)] as const)
        .map((action) => authorizer.decide({ action, context }))
        .every(
          (decision) =>
            decision.allowed || asksOperator(decision) || (orUnruled && isDefaultRefusal(decision))
        ),
  });
}
