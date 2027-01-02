import { SessionGateway } from '@agentbrowser/egress-gateway';
import type { BrowserEngine } from '@agentbrowser/engine';

const refuse = async () => {
  throw new Error('Nothing is reached before the start');
};

/** Starts a browser as sessions will have it, and opens a page in it. */
export async function preflight(engine: BrowserEngine): Promise<void> {
  const { egressProxy } = await engine.capabilities();
  const gateway = egressProxy
    ? await SessionGateway.start({
        requestPolicy: { checkRequest: refuse, checkResolvedAddresses: refuse },
        destinationPolicy: { checkDestination: refuse, checkResolvedAddresses: refuse },
      })
    : undefined;
  try {
    const session = await engine.createSession(
      gateway ? { egressProxy: gateway.forBrowser() } : {}
    );
    try {
      await session.newPage();
    } finally {
      await session.close('preflight');
    }
  } finally {
    await gateway?.close();
  }
}
