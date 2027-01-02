/** `local` and `hosted` change what happens where no rule speaks (ADR-037). */
export function profileFromEnvironment(env: {
  AGENTBROWSER_PROFILE?: string | undefined;
}): 'local' | 'hosted' | undefined {
  const value = env.AGENTBROWSER_PROFILE?.trim();
  if (!value) return undefined;
  if (value === 'local' || value === 'hosted') return value;
  throw new Error("AGENTBROWSER_PROFILE must be 'local', 'hosted' or unset");
}

/** No environment value or endpoint is ever included in a configuration error. */
export function deploymentModeFromEnvironment(env: {
  AGENTBROWSER_HOSTED?: string | undefined;
  AGENTBROWSER_PROFILE?: string | undefined;
}): 'local' | 'hosted' {
  const value = env.AGENTBROWSER_HOSTED;
  const profile = profileFromEnvironment(env);
  if (value === undefined || value === '') return profile === 'hosted' ? 'hosted' : 'local';
  if (value === 'false' || value === '0') {
    if (profile === 'hosted')
      throw new Error('AGENTBROWSER_PROFILE=hosted contradicts AGENTBROWSER_HOSTED=false');
    return 'local';
  }
  if (value === 'true' || value === '1') return 'hosted';
  throw new Error('AGENTBROWSER_HOSTED must be true, false, 1, or 0');
}
