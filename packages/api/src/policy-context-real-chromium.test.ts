import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlaywrightChromiumEngine } from '@agentbrowser/engine-playwright';
import { CedarAuthorizer } from '@agentbrowser/policy-engine';
import { expect, it } from 'vitest';
import { policyEdition } from './policy-session.js';
import { PolicyEditions } from './session-rules.js';

// The operator's case the policy exists for: open one local port, by the name
// people type, and leave every other local service closed.

const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

it('opens localhost on one port and never reaches another', async () => {
  const hits = { allowed: 0, denied: 0 };
  const serve = (key: keyof typeof hits) =>
    createServer((_request, response) => {
      hits[key]++;
      response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Local app</title>');
    });
  const servers = [serve('allowed'), serve('denied')] as const;
  const [allowedPort, deniedPort] = await Promise.all([listen(servers[0]), listen(servers[1])]);
  const authorizer = new CedarAuthorizer({
    document: {
      version: 'agentbrowser-policy/v1',
      unknownRisk: 'allow',
      approvalRules: [],
      policies: [
        {
          key: 'operator.dev-server#1',
          ruleId: 'operator.dev-server',
          cedar: `@rule("operator.dev-server") permit(principal, action == AgentBrowser::Action::"request.loopback", resource) when { context has port && context.port == ${allowedPort} };`,
        },
      ],
    },
  });
  const edition = policyEdition(
    { authorizer, version: authorizer.version, limits: {} },
    { extractMaxBytes: 1 },
    {}
  );
  const networkPolicy = new PolicyEditions(edition, false).begin(undefined).networkPolicy();
  const engine = new PlaywrightChromiumEngine();
  try {
    const session = await engine.createSession({ requestPolicy: networkPolicy });
    const page = await session.newPage();
    for (const host of ['localhost', '127.0.0.1']) {
      const opened = await page.navigate({ url: `http://${host}:${allowedPort}/` });
      expect([host, opened.status]).toEqual([host, 'success']);
      const refused = await page.navigate({ url: `http://${host}:${deniedPort}/` });
      expect([host, refused.status]).toEqual([host, 'blocked']);
    }
    expect(hits.allowed).toBeGreaterThanOrEqual(2);
    expect(hits.denied).toBe(0);
  } finally {
    await engine.close();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 30_000);
