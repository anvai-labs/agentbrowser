import { canonicalHostname } from '@agentbrowser/core';
import { classifyIPAddress, isLoopbackName, isMetadataHostname } from './ip-address.js';
import { type EgressDestination, effectivePort, NetworkPolicyError } from './network-policy.js';

/** The request-policy port (engine `RequestPolicy`), structurally. */
export interface RequestPolicyChain {
  /**
   * `undefined` = no header-policy interaction (engine passes the request
   * through untouched); an object is an override to dispatch. See the
   * engine `RequestPolicy` port for the full contract.
   */
  headersForRequest?(
    hostname: string,
    headers: Record<string, string>
  ): Record<string, string> | undefined;
  injectedHeaderNames?(hostname: string): string[];
  checkRequest(request: {
    hostname: string;
    url: string;
    method?: string;
    headers?: Record<string, string>;
    resourceType?: string;
    initiatorHost?: string;
  }): Promise<void>;
  checkRedirectChain?(
    requests: Array<{ url: string; hostname?: string; method?: string }>
  ): Promise<void>;
  checkResponse?(response: { headers: Record<string, string> }): Promise<void>;
  checkBodySize?(bytes: number): Promise<void>;
  checkResolvedAddresses?(addresses: string[], destination?: EgressDestination): Promise<void>;
  /** For a connection, of which only host and port are known. Requests may be checked as well. */
  checkDestination?(destination: Readonly<{ hostname: string; port: number }>): Promise<void>;
  /** Every redirect hop must be checked (EngagementScopePolicy); see the engine port. */
  readonly requireRedirectGuard?: boolean;
  /** Service-side navigation preflight without spending scope budget (EngagementScopePolicy). */
  preflightCheck?(request: {
    hostname: string;
    url?: string;
    method?: string;
    headers?: Record<string, string>;
  }): Promise<void>;
}

/** One unconditional refusal. `host` is a requested hostname or a resolved address. */
export type FloorRule = (host: string, port: number | undefined) => void | Promise<void>;

function refuse(rule: string, message: string): never {
  throw new NetworkPolicyError('POLICY_DENIED', message, false, { rule });
}

/** Cloud metadata endpoints, by name and by every embedded form of their addresses. */
export const metadataFloor: FloorRule = (host) => {
  if (isMetadataHostname(host) || classifyIPAddress(host)?.metadata)
    refuse('floor.metadata', `Cloud metadata endpoints are always blocked: ${host}`);
};

/** Whether an address belongs to this machine; asked only about non-loopback addresses. */
export type IsMachineAddress = (address: string, family: 4 | 6) => Promise<boolean>;

/**
 * This service's own ports, on every address of this machine. A page that reached
 * them could drive the service, or the browser it controls, from the inside, so a
 * loopback or LAN permit never covers them.
 */
export function selfFloor(
  ownPorts: () => ReadonlySet<number>,
  isMachineAddress: IsMachineAddress,
  /** Someone else looks names up, so each of them may lead here. */
  namesMayLeadHere = false
): FloorRule {
  return async (host, port) => {
    if (port === undefined || !ownPorts().has(port)) return;
    const unknown = namesMayLeadHere && classifyIPAddress(host) === undefined;
    if (unknown || isLoopbackName(host) || (await isThisMachine(host, isMachineAddress)))
      refuse('floor.self', `AgentBrowser's own ports are always blocked: ${host}:${port}`);
  };
}

async function isThisMachine(host: string, isMachineAddress: IsMachineAddress): Promise<boolean> {
  const parsed = classifyIPAddress(host);
  if (parsed === undefined) return false;
  if (parsed.loopback) return true;
  if (await isMachineAddress(parsed.address, parsed.type === 'ipv4' ? 4 : 6)) return true;
  for (const embedded of parsed.embedded) if (await isMachineAddress(embedded, 4)) return true;
  return false;
}

/**
 * The floor (ADR-024 §1, TD-BROWSER-15 phase 0). The service wraps every
 * session's policy chain in it, so its rules hold whatever policy an embedder
 * injects (`new NetworkPolicy({})` leaves `blockMetadata` off). It checks first and then delegates; it never relaxes
 * the chain.
 *
 * Each optional gate, including the scope's budget-free `preflightCheck`, exists
 * only when the base has it: downloads refuse a
 * policy without a DNS gate, and the floor must not make a weaker chain look
 * stricter than it is.
 */
export class FloorPolicy implements RequestPolicyChain {
  declare readonly checkRedirectChain?: NonNullable<RequestPolicyChain['checkRedirectChain']>;
  declare readonly checkResponse?: NonNullable<RequestPolicyChain['checkResponse']>;
  declare readonly checkBodySize?: NonNullable<RequestPolicyChain['checkBodySize']>;
  declare readonly checkResolvedAddresses?: NonNullable<
    RequestPolicyChain['checkResolvedAddresses']
  >;
  declare readonly preflightCheck?: NonNullable<RequestPolicyChain['preflightCheck']>;
  declare readonly requireRedirectGuard?: true;
  declare readonly checkDestination?: NonNullable<RequestPolicyChain['checkDestination']>;

  declare readonly headersForRequest?: NonNullable<RequestPolicyChain['headersForRequest']>;
  declare readonly injectedHeaderNames?: NonNullable<RequestPolicyChain['injectedHeaderNames']>;
  constructor(
    private readonly base: RequestPolicyChain,
    private readonly rules: readonly FloorRule[] = [metadataFloor]
  ) {
    if (base.headersForRequest) this.headersForRequest = base.headersForRequest.bind(base);
    if (base.injectedHeaderNames) this.injectedHeaderNames = base.injectedHeaderNames.bind(base);
    if (base.requireRedirectGuard === true) this.requireRedirectGuard = true;
    const {
      checkRedirectChain,
      checkResponse,
      checkBodySize,
      checkResolvedAddresses,
      preflightCheck,
      checkDestination,
    } = base;
    if (checkDestination) {
      this.checkDestination = async (destination) => {
        await this.checkFloor(destination.hostname, destination.port);
        await checkDestination.call(base, destination);
      };
    }
    if (preflightCheck) {
      this.preflightCheck = async (request) => {
        await this.checkFloor(request.hostname, effectivePort(request.url));
        await preflightCheck.call(base, request);
      };
    }
    if (checkRedirectChain) {
      this.checkRedirectChain = async (requests) => {
        for (const hop of requests)
          await this.checkFloor(hop.hostname ?? new URL(hop.url).hostname, effectivePort(hop.url));
        await checkRedirectChain.call(base, requests);
      };
    }
    if (checkResponse) this.checkResponse = (response) => checkResponse.call(base, response);
    if (checkBodySize) this.checkBodySize = (bytes) => checkBodySize.call(base, bytes);
    if (checkResolvedAddresses) {
      this.checkResolvedAddresses = async (addresses, destination) => {
        for (const address of addresses) await this.checkFloor(address, destination?.port);
        await checkResolvedAddresses.call(base, addresses, destination);
      };
    }
    Object.freeze(this);
  }

  async checkRequest(request: Parameters<RequestPolicyChain['checkRequest']>[0]): Promise<void> {
    await this.checkFloor(request.hostname, effectivePort(request.url));
    await this.base.checkRequest(request);
  }

  private async checkFloor(hostname: string, port: number | undefined): Promise<void> {
    const host = canonicalHostname(hostname);
    for (const rule of this.rules) await rule(host, port);
  }
}
