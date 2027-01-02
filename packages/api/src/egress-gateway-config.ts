/** ADR-035: whether launched Chromium sessions get their own gateway. An opt-in for now. */
export function egressGatewayFromEnvironment(env: NodeJS.ProcessEnv): boolean {
  const value = env.AGENTBROWSER_EGRESS_GATEWAY?.trim();
  if (!value || value === 'off') return false;
  if (value !== 'on') throw new Error("AGENTBROWSER_EGRESS_GATEWAY must be 'on', 'off' or unset");
  return true;
}
