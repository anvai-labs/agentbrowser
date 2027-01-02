/**
 * The floor (ADR-024 §1, TD-BROWSER-15): refusals no policy can grant, in one
 * place. Each carries a `floor.*` rule id so an agent can tell a fixed refusal
 * from an operator choice. Engine-level duplicates stay in the engines as a
 * second line of defence; the metadata classifier lives in @agentbrowser/policy.
 *
 * Refusals are exported as ServiceError argument tuples, not errors, so this
 * module does not import service.ts (which imports it). Their details objects
 * are shared by every throw, so they are frozen.
 */

import { createSocket } from 'node:dgram';
import { policyHost } from '@agentbrowser/core';
import { EngineError } from '@agentbrowser/engine';
import {
  FloorPolicy,
  type FloorRule,
  metadataFloor,
  NetworkPolicyError,
  type RequestPolicyChain,
  selfFloor,
} from '@agentbrowser/policy';
import type { PolicyDecision } from '@agentbrowser/protocol';

/** Trusted startup admission, separate from the request's boolean selector. */
export type CdpAttachAdmission =
  'allowed' | 'disabled' | 'egress' | 'hosted' | 'multi_tenant' | 'local_only' | 'auth_required';
export interface OperatorCdpAdmissionOptions {
  operatorCdp?: Readonly<{ allowUnenforcedEgress: boolean; endpoint?: string }>;
  deploymentMode?: 'local' | 'hosted';
  host?: string;
}

export function isOperatorLoopback(address: string): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function cdpAttachAdmission(
  options: OperatorCdpAdmissionOptions,
  tenants: Iterable<string>
): CdpAttachAdmission {
  if (
    options.deploymentMode !== undefined &&
    options.deploymentMode !== 'local' &&
    options.deploymentMode !== 'hosted'
  )
    throw new Error('Invalid deployment mode');
  const tenantCount = new Set(tenants).size;
  if (options.deploymentMode === 'hosted') return 'hosted';
  if (tenantCount > 1) return 'multi_tenant';
  if (!options.operatorCdp) return 'disabled';
  if (!isOperatorLoopback(options.host ?? '127.0.0.1')) return 'local_only';
  if (options.operatorCdp.allowUnenforcedEgress !== true) return 'egress';
  if (tenantCount === 0) return 'auth_required';
  return 'allowed';
}

export function requireCdpAttachAdmission(admission: CdpAttachAdmission): void {
  if (admission === 'allowed') return;
  const refusals = {
    auth_required: [
      'CDP_ATTACH_AUTH_REQUIRED',
      'Operator attachment requires AGENTBROWSER_API_KEYS for one trust domain. Configure a strong bearer credential and send it on every request.',
    ],
    disabled: [
      'CDP_ATTACH_DISABLED',
      'Operator attachment is disabled. Start a local service with AGENTBROWSER_CDP_ENDPOINT and AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS=true; use a dedicated Chrome profile. If the daemon runs under a service manager (e.g. brew services), set the variables through the documented service-environment path — a hand-edited generated plist is silently rewritten on the next restart (ADR-034).',
    ],
    egress: [
      'EGRESS_UNSUPPORTED',
      'Operator attachment cannot enforce ADR-006 across the existing profile. A trusted local operator must explicitly set AGENTBROWSER_CDP_ALLOW_UNENFORCED_EGRESS=true; only initial explicit navigation URLs and the addresses they resolve to are checked.',
    ],
    hosted: [
      'HOSTED_UNSUPPORTED',
      'Operator attachment is unavailable in hosted or multi-tenant deployments (ADR-008). Use an isolated browser session.',
    ],
    // Same client-facing reason as hosted; a distinct floor rule (ADR-024 §1).
    multi_tenant: [
      'HOSTED_UNSUPPORTED',
      'Operator attachment is unavailable in hosted or multi-tenant deployments (ADR-008). Use an isolated browser session.',
    ],
    local_only: [
      'CDP_ATTACH_LOCAL_ONLY',
      'Operator attachment requires a literal loopback API listener and local client. Use 127.0.0.1 or ::1.',
    ],
  } as const;
  const [reason, message] = refusals[admission];
  // `reason` stays stable for clients; `rule` names the unconditional floor
  // refusal (ADR-024 §1), which no policy can grant.
  throw new EngineError('ENGINE_UNSUPPORTED', message, false, {
    reason,
    rule: `floor.cdp.${admission}`,
  });
}

/** Controlled (delegated) sessions require an authenticated operator principal. */
export const FLOOR_DELEGATED_REQUIRES_OPERATOR = [
  'FORBIDDEN',
  'Controlled sessions require authenticated operator credentials',
  false,
  Object.freeze({ rule: 'floor.delegated.operator' }),
] as const;

/** Operator-only control, approval and review routes. */
export const FLOOR_OPERATOR_REQUIRED = [
  'FORBIDDEN',
  'Operator authority is required',
  false,
  Object.freeze({ rule: 'floor.delegated.operator' }),
] as const;

/**
 * TD-BROWSER-16 phase 6 (ADR-025 §3): the cookie-handoff floor refusals. Each
 * names its exact rule id so an operator can see WHICH precondition failed;
 * all are retryable=false — the operator fixes the condition and retries.
 */
export const handoffFloor = (rule: string, message: string) =>
  ['FORBIDDEN', message, false, Object.freeze({ rule: `floor.handoff.${rule}` })] as const;

/** Operator attachment cannot carry options that it could only pretend to apply. */
export const FLOOR_ATTACH_OPTIONS = [
  'INVALID_REQUEST',
  'Operator attachment cannot apply launch, cookie, delegated-control, download, service-worker or scope options. Use a normal isolated session for those options.',
  false,
  Object.freeze({ rule: 'floor.cdp.options' }),
] as const;

/**
 * T10 M1: service-worker fetches bypass the egress choke point (ADR-019), so a
 * scope cannot check them. A scoped session refuses the opt-in rather than
 * creating a session whose traffic partly escapes the scope.
 */
export const SCOPE_SERVICE_WORKERS = [
  'INVALID_REQUEST',
  'An engagement scope cannot check service-worker traffic; create the scoped session with service workers blocked (the default).',
  false,
  Object.freeze({ rule: 'scope.lane.serviceWorkers' }),
] as const;

/** An attached session's host lists check what the agent asks to open, and nothing else. */
export const ATTACHED_HOST_LISTS_WARNING =
  'The host lists of this attached session apply only to addresses it is asked to open or reload. Redirects, clicks, forms, page scripts and going back or forward can still reach other hosts.';

/** True when an attach request asks for any option the floor refuses. */
export function attachRequestHasOptions(
  request: Readonly<{
    controlMode?: unknown;
    headless?: unknown;
    userAgent?: unknown;
    viewport?: unknown;
    locale?: unknown;
    timezoneId?: unknown;
    cookies?: unknown;
    allowDownloads?: boolean;
    allowServiceWorkers?: unknown;
    maxDownloadBytes?: unknown;
    scope?: unknown;
    engine?: string;
  }>,
  defaultEngineName: string
): boolean {
  return (
    request.controlMode !== undefined ||
    request.headless !== undefined ||
    request.userAgent !== undefined ||
    request.viewport !== undefined ||
    request.locale !== undefined ||
    request.timezoneId !== undefined ||
    request.cookies !== undefined ||
    request.allowDownloads === true ||
    request.allowServiceWorkers !== undefined ||
    request.maxDownloadBytes !== undefined ||
    // The attach lane is navigation-preflight-only: a scope would be ignored.
    request.scope !== undefined ||
    (request.engine !== undefined &&
      request.engine !== 'auto' &&
      request.engine !== defaultEngineName)
  );
}

/** This service's own ports, refused on every address of this machine. */
const ownPortFloor = (ownPorts: () => ReadonlySet<number>, namesMayLeadHere = false): FloorRule =>
  selfFloor(ownPorts, isMachineAddress, namesMayLeadHere);

/** The own-port floor's answer to a policy question; undefined when it has no objection. */
export async function ownPortRefusal(
  ownPorts: () => ReadonlySet<number>,
  target: string,
  port = 443,
  namesMayLeadHere = false
): Promise<PolicyDecision | undefined> {
  try {
    await ownPortFloor(ownPorts, namesMayLeadHere)(policyHost(target), port);
    return undefined;
  } catch (error) {
    if (!(error instanceof NetworkPolicyError)) throw error;
    return { allowed: false, reason: error.message, ruleMatched: 'floor.self' };
  }
}

/** Every session's request policy is wrapped in the floor. */
export function withFloor(
  chain: RequestPolicyChain,
  ownPorts: () => ReadonlySet<number>,
  namesMayLeadHere = false
): FloorPolicy {
  return new FloorPolicy(chain, [metadataFloor, ownPortFloor(ownPorts, namesMayLeadHere)]);
}

/**
 * Ask the kernel: only this machine's addresses can be bound. Interface lists
 * leave out addresses that still answer (an idle bridge with no carrier). Any
 * failure other than "not mine" counts as mine, so the floor fails closed.
 */
export async function isMachineAddress(address: string, family: 4 | 6): Promise<boolean> {
  const socket = createSocket(family === 4 ? 'udp4' : 'udp6');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind({ address, port: 0, exclusive: true }, resolve);
    });
    return true;
  } catch (error) {
    return !['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes((error as { code?: string }).code ?? '');
  } finally {
    socket.close();
  }
}
