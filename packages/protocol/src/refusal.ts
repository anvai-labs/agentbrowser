/**
 * What a refused caller can do about it. A rule says which decision refused the
 * request; a remedy says, in fixed text, who can change that. Neither ever comes
 * from a page.
 */

const LOCAL = 'Retrying does not help: the operator of this service must allow it first.';
const NEVER = 'This can never be allowed.';

/** Only rules whose message alone does not say what to do. */
const REMEDIES: ReadonlyMap<string, string> = new Map([
  [
    'blockLoopback',
    `Addresses on the service's own machine are blocked. ${LOCAL} A policy rule on request.loopback can allow one port; AGENTBROWSER_ALLOW_LOOPBACK=1 allows all.`,
  ],
  [
    'blockPrivateIPs',
    `Private network addresses are blocked. ${LOCAL} A policy rule on request.private or AGENTBROWSER_ALLOWED_CIDRS can allow it.`,
  ],
  ['blockMetadata', `Cloud metadata addresses are blocked. ${NEVER}`],
  ['floor.metadata', `Cloud metadata addresses are blocked. ${NEVER}`],
  ['floor.self', `AgentBrowser's own ports are blocked. ${NEVER}`],
  ['requestForbidden', `The operator's policy forbids this destination. ${LOCAL}`],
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
