import { expect, it } from 'vitest';
import { childEnvironment } from './child-environment.js';

it("keeps AgentBrowser's own settings out of other programs", () => {
  expect(
    childEnvironment({ PATH: '/bin', AGENTBROWSER_API_KEYS: 'k:t', agentbrowser_x: '1' })
  ).toEqual({ PATH: '/bin' });
});
