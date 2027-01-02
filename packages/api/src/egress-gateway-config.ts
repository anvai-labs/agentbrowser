/** ADR-035: whether launched Chromium sessions get their own gateway. An opt-in for now. */
export function egressGatewayFromEnvironment(env: NodeJS.ProcessEnv): boolean {
  const value = env.AGENTBROWSER_EGRESS_GATEWAY?.trim();
  if (!value || value === 'off') return false;
  if (value !== 'on') throw new Error("AGENTBROWSER_EGRESS_GATEWAY must be 'on', 'off' or unset");
  return true;
}

/** The size of one response cannot be seen from outside of an encrypted connection. */
export function assertNoResponseLimit(maxResponseBytes: unknown): void {
  if (maxResponseBytes !== undefined)
    throw new Error(
      'AGENTBROWSER_EGRESS_GATEWAY=on cannot be combined with a limit on response size (AGENTBROWSER_MAX_RESPONSE_BYTES, or maxResponseBytes in the policy file): remove one of them'
    );
}
