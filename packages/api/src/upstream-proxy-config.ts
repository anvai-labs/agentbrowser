import { lookup } from 'node:dns/promises';
import type { UpstreamProxy } from '@agentbrowser/egress-gateway';
import { isMachineAddress } from './floor.js';

/** Its port is then one that no page may use. */
export async function isOnThisMachine({ hostname }: UpstreamProxy): Promise<boolean> {
  const found = await lookup(hostname, { all: true }).catch(() => []);
  const local = await Promise.all(
    found.map(({ address, family }) => isMachineAddress(address, family === 6 ? 6 : 4))
  );
  return local.includes(true);
}

/** ADR-035 §6. The address may hold a password, so no message repeats it. */
export function upstreamProxyFromEnvironment(env: NodeJS.ProcessEnv): UpstreamProxy | undefined {
  const text = env.AGENTBROWSER_UPSTREAM_PROXY?.trim();
  const names = env.AGENTBROWSER_UPSTREAM_PROXY_NAMES?.trim() || 'here';
  if (names !== 'here' && names !== 'proxy')
    throw new Error("AGENTBROWSER_UPSTREAM_PROXY_NAMES must be 'here', 'proxy' or unset");
  if (!text) {
    if (names === 'proxy')
      throw new Error('AGENTBROWSER_UPSTREAM_PROXY_NAMES requires AGENTBROWSER_UPSTREAM_PROXY');
    return undefined;
  }
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (
    url?.protocol !== 'http:' ||
    url.port === '0' ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(
      'AGENTBROWSER_UPSTREAM_PROXY must be an address such as http://proxy.example:3128'
    );
  const { username, password } = url;
  const login = [username, password].map(decoded).join(':');
  return {
    hostname: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 80),
    ...(username || password
      ? { authorization: `Basic ${Buffer.from(login).toString('base64')}` }
      : {}),
    names,
  };
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new Error('AGENTBROWSER_UPSTREAM_PROXY has an invalid user name or password');
  }
}
