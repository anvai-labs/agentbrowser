/**
 * What a refused caller can do about it. A rule says which decision refused the
 * request; a remedy says, in fixed text, who can change that. Neither ever comes
 * from a page.
 */

const LOCAL = 'Retrying does not help: the operator of this service must allow it first.';
const NEVER = 'This can never be allowed.';

const LOOPBACK = `This leads to the service's own machine. ${LOCAL} In a policy file, a rule on request.loopback can allow one port; without one, AGENTBROWSER_ALLOW_LOOPBACK=1 allows all.`;
const PRIVATE = `This leads to a private network. ${LOCAL} In a policy file, a rule on request.private can allow it; without one, AGENTBROWSER_ALLOWED_CIDRS can.`;
const METADATA = `Cloud metadata addresses are blocked. ${NEVER}`;
const HOST_LIST =
  "The session's own host list blocks this. A session created with another list can reach it.";

/** Only rules whose message alone does not say what to do. */
const REMEDIES: ReadonlyMap<string, string> = new Map([
  ['blockLoopback', LOOPBACK],
  ['resolvedLoopback', LOOPBACK],
  ['blockPrivateIPs', PRIVATE],
  ['resolvedPrivate', PRIVATE],
  ['blockMetadata', METADATA],
  ['resolvedMetadata', METADATA],
  ['floor.metadata', METADATA],
  ['floor.self', `AgentBrowser's own ports are blocked. ${NEVER}`],
  ['sessionBlockedHosts', HOST_LIST],
  ['sessionAllowedHosts', HOST_LIST],
  ['requestForbidden', `The operator's policy does not allow this destination. ${LOCAL}`],
  ['requestAddressInvalid', 'The address is not written in a standard form. Correct it.'],
  ['default.deny', `No rule in the operator's policy permits this. ${LOCAL}`],
  ['engine.error', `The operator's policy cannot be evaluated. ${LOCAL}`],
]);

/** Rule ids as the service and policy files write them. */
const RULE_ID = /^[A-Za-z0-9][\w.-]{0,127}$/;

export interface RefusalFacts {
  rule?: string;
  remedy?: string;
}

/** The rule that refused a request, and the remedy where one is known. */
export function refusalFacts(details: unknown): RefusalFacts {
  if (!details || typeof details !== 'object') return {};
  const { rule } = details as { rule?: unknown };
  if (typeof rule !== 'string' || !RULE_ID.test(rule)) return {};
  const remedy = REMEDIES.get(rule);
  return { rule, ...(remedy !== undefined ? { remedy } : {}) };
}

/** The rule alone, for passing an error on without the rest of its details. */
export function refusalRule(details: unknown): { rule?: string } {
  const { rule } = refusalFacts(details);
  return rule !== undefined ? { rule } : {};
}
