import { isIPv6 } from 'node:net';
import { type ApprovalMode, policyHost, usableHost } from '@agentbrowser/core';
import {
  classifyIPAddress,
  type EgressExceptionContext,
  isLoopbackName,
  isMetadataHostname,
} from '@agentbrowser/policy';
import type { PolicyDecision } from '@agentbrowser/protocol';
import {
  type Authorizer,
  type CapabilityAction,
  REQUEST_NOT_FORBIDDEN as FLOOR_PUBLIC,
} from './authorizer.js';

/**
 * TD-BROWSER-15 phase 5: the query surface's decision engine. `policy check`
 * answers without DNS: an IP literal is classified by the real classifier and
 * answered exactly as enforcement would answer it; a hostname first passes
 * the name-level rules (metadata names are floor-denied, loopback names ask
 * the loopback question) and then gets one answer per class set the
 * classifier can produce — the non-public sets depend on the resolved
 * address, and say so instead of guessing.
 *
 * Works against any `Authorizer`, so the no-file route answers through
 * `LegacyAuthorizer` by exactly the same enumeration as a loaded policy.
 */

export type CheckAction =
  | 'request'
  | 'request.loopback'
  | 'request.private'
  | 'act'
  | 'act.unattended'
  | 'cookie.handoff'
  | CapabilityAction;

/** What version 2 of the policy calls the questions about a destination. */
const CONNECT_NAMES = {
  connect: 'request',
  'connect.loopback': 'request.loopback',
  'connect.private': 'request.private',
} as const;

/** Both versions' names mean the same question, whichever version is loaded. */
export const checkActionOf = (name: string): string =>
  Object.hasOwn(CONNECT_NAMES, name) ? CONNECT_NAMES[name as keyof typeof CONNECT_NAMES] : name;

export interface PolicyCheckRequest {
  action: CheckAction;
  /** An IP literal or a hostname; never resolved. */
  target?: string;
  /** The destination port; 443 (https) when absent, as enforcement always has one. */
  port?: number;
  /** Declared act context. */
  context?: {
    effect?: string;
    matchedRule?: string;
    /** What that rule says, where rules are not part of the policy. Set by the service. */
    ruleDecision?: ApprovalMode;
    hostname?: string;
    action?: string;
    role?: string;
    name?: string;
  };
  /** The tenant the question is asked for: the caller's authenticated one. */
  tenantId?: string;
}

export interface PolicyCheckSetAnswer {
  /** The class set this answer covers (`public`, `loopback`, …). */
  classSet: string;
  answer: { kind: 'decision'; decision: PolicyDecision } | { kind: 'depends-on-resolution' };
}

export type PolicyCheckAnswer = PolicyCheckSetAnswer[];

const FLOOR_INVALID_IP: PolicyDecision = Object.freeze({
  allowed: false,
  reason: 'not a valid IP literal or hostname',
  ruleMatched: 'floor.invalid-ip',
});
const FLOOR_METADATA: PolicyDecision = Object.freeze({
  allowed: false,
  reason: 'cloud metadata endpoints are blocked by the floor',
  ruleMatched: 'floor.metadata',
});

/** Answers one check request by enumeration, never by resolution. */
export function policyCheck(
  authorizer: Authorizer,
  request: PolicyCheckRequest
): PolicyCheckAnswer {
  const tenant = request.tenantId === undefined ? undefined : { tenantId: request.tenantId };

  if (request.action === 'act' || request.action === 'act.unattended') {
    const { effect, matchedRule, ruleDecision, hostname, ...subject } = request.context ?? {};
    const classification = {
      ...subject,
      ...(hostname !== undefined ? { hostname: policyHost(hostname) } : {}),
      effect: (effect ?? 'unknown') as never,
      ...(matchedRule !== undefined
        ? {
            rule: {
              id: matchedRule,
              ...(ruleDecision !== undefined ? { decision: ruleDecision } : {}),
            },
          }
        : {}),
      ...tenant,
    };
    return [
      {
        classSet: 'act',
        answer: {
          kind: 'decision',
          decision: authorizer.decide({ action: request.action, context: classification }),
        },
      },
    ];
  }

  // TD-BROWSER-16 phase 7: the per-domain handoff question. The domain
  // rides `target` (an exact host, never resolved); a bare suffix or an IP
  // refuses exactly as the handoff floor refuses it.
  if (request.action === 'cookie.handoff') {
    const domain = request.target ?? '';
    if (!usableHost(domain).ok) {
      return [{ classSet: 'invalid', answer: { kind: 'decision', decision: FLOOR_INVALID_IP } }];
    }
    return [
      {
        classSet: 'capability',
        answer: {
          kind: 'decision',
          decision: authorizer.decide({
            action: 'cookie.handoff',
            context: {
              domain,
              ...(request.tenantId === undefined ? {} : { tenantId: request.tenantId }),
            },
          }),
        },
      },
    ];
  }

  if (isCapability(request.action)) {
    return [
      {
        classSet: 'capability',
        answer: {
          kind: 'decision',
          decision: authorizer.decide({
            action: request.action,
            context: request.tenantId === undefined ? {} : { tenantId: request.tenantId },
          }),
        },
      },
    ];
  }

  // Spelled as enforcement spells it: a URL hostname, IPv6 literals bracketed.
  const requested = asUrlHost(request.target ?? '');
  const host = policyHost(requested);
  if (/[^\0-\x7f]/.test(host) || (requested.startsWith('[') && !isIPv6(host)))
    return one('invalid', FLOOR_INVALID_IP);
  const target = isIPv6(host) ? `[${host}]` : host;
  // Refuse what enforcement refuses (review finding 4): a caller-supplied
  // prefix length, and IP-literal-SHAPED text that does not classify — the
  // dotted-quad and bracket/percent guards mirror NetworkPolicy.
  if (target.includes('/')) return one('invalid', FLOOR_INVALID_IP);
  const classification = classifyIPAddress(host);
  // Colon/bracket/percent forms that do not classify, and dotted-quad shapes
  // that do not (leading zeroes are ambiguous; URL callers normalize). The
  // quad guard is exactly four groups, mirroring NetworkPolicy's regex —
  // 1.2.3 and 1.2.3.4.5 remain hostnames (review round 2, B).
  if (classification === undefined && (/[:[\]%]/.test(target) || /^\d+(\.\d+){3}$/.test(target)))
    return one('invalid', FLOOR_INVALID_IP);

  const byName = (addressClasses: AddressClasses): EgressExceptionContext => ({
    phase: 'hostname',
    target,
    addressClasses,
    privateSources: classification?.privateSources ?? [],
    host,
    port: request.port ?? DEFAULT_PORT,
    ...tenant,
  });
  const byAddress = (address: string): EgressExceptionContext => {
    const resolved = classifyIPAddress(address);
    return {
      ...byName(classesOf(resolved)),
      phase: 'resolved',
      target: address,
      privateSources: resolved?.privateSources ?? [],
    };
  };
  const decide = (...contexts: EgressExceptionContext[]) =>
    egressDecision(authorizer, request.action, contexts);

  if (classification === undefined) {
    // A hostname (or empty): name-level rules first.
    if (target !== '' && isMetadataHostname(target)) return one('name', FLOOR_METADATA);
    if (isLoopbackName(target) && request.action !== 'request.private')
      return one('name', decide(byName(['loopback']), byAddress('::1'), byAddress('127.0.0.1')));
    const named = decide(byName([]));
    if (!named.allowed) return one('name', named);
    // The class sets the classifier can produce for a resolved address. The
    // public set needs no particular address (the name stands in for it); the
    // others genuinely depend on it.
    return [
      ...one('public', decide(byName([]), byAddress(host))),
      { classSet: 'loopback', answer: { kind: 'depends-on-resolution' } },
      { classSet: 'private', answer: { kind: 'depends-on-resolution' } },
      { classSet: 'loopback+private', answer: { kind: 'depends-on-resolution' } },
    ];
  }

  // An IP literal: classified for real, answered as enforcement would.
  if (classification.metadata) return one('literal', FLOOR_METADATA);
  const classes = classesOf(classification);
  return one(
    classes.join('+') || 'public',
    request.action === 'request.loopback' && classes.length > 0 && !classification.loopback
      ? { allowed: false, reason: 'not a loopback address', ruleMatched: 'env.block-loopback' }
      : decide(byName(classes), byAddress(host))
  );
}

/** URLs turn `127.1`, `0x7f.1` and `2130706433` into the address they mean. */
function asUrlHost(target: string): string {
  // Four groups are an address already, or ambiguous, and are judged as they are.
  if (!/^(?:0x[\da-f]*|\d+)(?:\.(?:0x[\da-f]*|\d+))*\.?$/i.test(target)) return target;
  if (/^\d+(?:\.\d+){3}$/.test(target)) return target;
  return URL.canParse(`http://${target}`) ? new URL(`http://${target}`).hostname : target;
}

type AddressClasses = EgressExceptionContext['addressClasses'];

const DEFAULT_PORT = 443;

const one = (classSet: string, decision: PolicyDecision): PolicyCheckAnswer => [
  { classSet, answer: { kind: 'decision', decision } },
];

const classesOf = (address: ReturnType<typeof classifyIPAddress>): AddressClasses => [
  ...(address?.loopback ? (['loopback'] as const) : []),
  ...(address?.privateIP ? (['private'] as const) : []),
];

/**
 * What enforcement decides: it asks by name and then by resolved address, and
 * both must pass — first the exception each address class needs, then the
 * operator's own `request` rule. A question about one exception action is asked
 * by name only; just `request` means "may I go there".
 */
function egressDecision(
  authorizer: Authorizer,
  action: CheckAction,
  contexts: EgressExceptionContext[]
): PolicyDecision {
  let granted = FLOOR_PUBLIC;
  for (const context of action === 'request' ? contexts : contexts.slice(0, 1)) {
    if (context.addressClasses.includes('loopback')) {
      granted = authorizer.decide({ action: 'request.loopback', context });
      if (!granted.allowed) return granted;
    }
    // `::1` is classed private too, but the loopback rule alone decides it.
    if (context.privateSources.length > 0) {
      granted = authorizer.decide({ action: 'request.private', context });
      if (!granted.allowed) return granted;
    }
    if (action !== 'request') continue;
    const operator = authorizer.decide({ action: 'request', context });
    if (!operator.allowed) return operator;
  }
  return granted;
}

function isCapability(action: CheckAction): action is CapabilityAction {
  return (
    action === 'cdp.attach' ||
    action === 'downloads' ||
    action === 'serviceWorkers' ||
    action === 'cookie.seed' ||
    action === 'cookie.export' ||
    action === 'session.headed'
  );
}
