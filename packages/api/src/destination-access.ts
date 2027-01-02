/**
 * ADR-036: lets an agent ask the operator for an address where a rule wants that, and in the
 * `local` profile for one on this machine or the local network that no rule speaks about. A
 * rule that refuses is never asked about.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { policyHost } from '@agentbrowser/core';
import type { AccessSubject, GrantService } from '@agentbrowser/grants';
import {
  classifyIPAddress,
  type EgressExceptionContext,
  type EgressExceptions,
  effectivePort,
  isLoopbackName,
  NetworkPolicyError,
} from '@agentbrowser/policy';
import { askOperator, type Refusal } from './ask-operator.js';
import { isMachineAddress } from './floor.js';

/** The blocks that an approval can lift. Resolved addresses are left out: see `covers`. */
const ASKABLE: ReadonlySet<unknown> = new Set([
  'blockLoopback',
  'blockPrivateIPs',
  'requestForbidden',
]);

/** The longest name that DNS allows. */
const MAX_HOST = 253;

export interface DestinationOwner {
  readonly tenant: string;
  /** Known only once the session exists. */
  readonly sessionId: () => string | undefined;
  readonly chain: string;
}

interface Destination {
  readonly host: string;
  readonly port: number;
}

export class DestinationAccess {
  /** Set only inside `ask`, and visible only to the checks that it runs itself. */
  private readonly supposed = new AsyncLocalStorage<Destination>();

  constructor(
    private readonly grants: GrantService,
    private readonly owner: DestinationOwner,
    /** Whether to ask about local addresses that no rule speaks about. */
    private readonly onRisk: boolean
  ) {}

  /** The policy's own answers, and after those the operator's. */
  exceptions(base: EgressExceptions): EgressExceptions {
    if (this.onRisk && !base.mayAsk)
      throw new Error(
        "AGENTBROWSER_PROFILE=local needs a network policy whose exceptions have 'mayAsk'"
      );
    const granted = (context: EgressExceptionContext): boolean =>
      base.mayAsk?.(context, this.onRisk) === true && this.covers(context);
    return Object.freeze({
      ...base,
      allowLoopback: (context: EgressExceptionContext) =>
        base.allowLoopback(context) || granted(context),
      allowPrivate: (context: EgressExceptionContext) =>
        base.allowPrivate(context) || granted(context),
      ...(base.allowRequest
        ? {
            allowRequest: (context: EgressExceptionContext) =>
              base.allowRequest?.(context) === true || granted(context),
          }
        : {}),
    });
  }

  /**
   * After a refusal: throws the question for the operator, or returns when asking cannot
   * help. `check` runs every check of the session again, and must have no other effect.
   */
  async ask(
    refusal: unknown,
    url: string,
    check: () => Promise<void>,
    refuse: Refusal
  ): Promise<void> {
    if (!(refusal instanceof NetworkPolicyError) || !ASKABLE.has(refusal.details?.rule)) return;
    const host = policyHost(new URL(url).hostname);
    const port = effectivePort(url);
    const subject = port === undefined ? undefined : this.subject({ host, port });
    if (port === undefined || subject === undefined) return;
    try {
      await this.supposed.run({ host, port }, check);
    } catch {
      // Something else refuses it too, so an approval would change nothing.
      return;
    }
    const address = classifyIPAddress(host);
    const here =
      isLoopbackName(host) ||
      refusal.details?.rule === 'blockLoopback' ||
      (address !== undefined &&
        (await isMachineAddress(address.address, address.type === 'ipv4' ? 4 : 6)));
    const local = refusal.details?.rule !== 'requestForbidden' || address?.privateIP === true;
    const where = here ? ', on this machine' : local ? ', on the local network' : '';
    askOperator(this.grants, subject, {
      summary: {
        facts: `connect to ${show(host)}:${port}${where}, from any page`,
      },
      what: 'this address',
      again: 'open the address again',
      refuse,
    });
  }

  private covers(context: EgressExceptionContext): boolean {
    const { host, port } = context;
    if (host === undefined || port === undefined || !meansItself(context, host)) return false;
    const supposed = this.supposed.getStore();
    if (supposed?.host === host && supposed.port === port) return true;
    const subject = this.subject({ host, port });
    return subject !== undefined && this.grants.find(subject) !== undefined;
  }

  private subject({ host, port }: Destination): AccessSubject | undefined {
    const { tenant, chain } = this.owner;
    const sessionId = this.owner.sessionId();
    // Nobody can be asked about these, so they stay refused.
    if (sessionId === undefined || tenant === '' || port === 0 || host.length > MAX_HOST)
      return undefined;
    return {
      tenant,
      sessionId,
      chain,
      action: 'connect',
      resource: { kind: 'destination', host, port },
    };
  }
}

const show = (host: string): string => (host.includes(':') ? `[${host}]` : host);

/**
 * The operator read a host. Only an address, or a name that always means this machine, says
 * where it leads; any other name could lead somewhere else after the approval.
 */
function meansItself(
  { phase, target, addressClasses }: EgressExceptionContext,
  host: string
): boolean {
  // A public site may move between public addresses. That leads nowhere else.
  if (phase === 'hostname' || addressClasses.length === 0) return true;
  if (isLoopbackName(host)) return addressClasses.includes('loopback');
  const wanted = classifyIPAddress(host)?.address;
  return wanted !== undefined && wanted === classifyIPAddress(target)?.address;
}
