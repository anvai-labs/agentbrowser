/** What a browser or driver inherits: everything except AgentBrowser's own settings, which hold keys. */
export function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith('AGENTBROWSER_'))
  );
}
