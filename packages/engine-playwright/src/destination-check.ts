import { lookup } from 'node:dns/promises';
import { classifyNavigationFailure, EngineError, type RequestPolicy } from '@agentbrowser/engine';

/**
 * One request's egress decision: the name, then every address it resolves to.
 * Nothing is memoized (that hid DNS changes) and the browser resolves again to
 * connect, so this classifies a destination; it does not pin it.
 */
export async function checkDestination(
  policy: RequestPolicy,
  request: Parameters<RequestPolicy['checkRequest']>[0]
): Promise<void> {
  await policy.checkRequest(request);
  if (policy.checkResolvedAddresses === undefined) return;
  const addresses = await addressesOf(request.hostname);
  if (addresses.length > 0)
    await policy.checkResolvedAddresses(addresses, destinationOf(request.url));
}

async function addressesOf(hostname: string): Promise<string[]> {
  // IP literals resolve to themselves.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.includes(':')) return [hostname];
  try {
    return (await lookup(hostname, { all: true })).map(({ address }) => address);
  } catch (error) {
    throw new EngineError('POLICY_DENIED', 'Cannot validate unresolved hostname', false, {
      reason: classifyNavigationFailure(error, 'dns'),
    });
  }
}

/** What a request connects to, for policies that tell ports apart. */
function destinationOf(url: string): { hostname: string; port: number } {
  const { hostname, port, protocol } = new URL(url);
  const secure = protocol === 'https:' || protocol === 'wss:';
  return { hostname, port: port === '' ? (secure ? 443 : 80) : Number(port) };
}
