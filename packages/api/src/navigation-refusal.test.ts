import { NetworkPolicyError } from '@agentbrowser/policy';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { buildServer } from './server.js';

it('answers an address refused inside the engine with 403 and its rule', async () => {
  const engine = new FakeEngine();
  const createSession = engine.createSession.bind(engine);
  vi.spyOn(engine, 'createSession').mockImplementation(async (options) => {
    const session = await createSession(options);
    const newPage = session.newPage.bind(session);
    session.newPage = async (pageOptions) => {
      const page = await newPage(pageOptions);
      page.navigate = async () => {
        throw new NetworkPolicyError('POLICY_DENIED', '10.0.0.7 is private', false, {
          rule: 'operator.no-private',
        });
      };
      return page;
    };
    return session;
  });
  const app = await buildServer({ engine });
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const { sessionId } = (await post('/v1/sessions', { tenantId: 'local' })).json();
    const { pageId } = (await post(`/v1/sessions/${sessionId}/pages`, {})).json();
    const refused = await post(`/v1/sessions/${sessionId}/pages/${pageId}/navigate`, {
      url: 'https://example.com/',
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({
      error: {
        code: 'POLICY_DENIED',
        details: { reason: 'egress_policy', rule: 'operator.no-private' },
      },
    });
    expect(refused.body).not.toContain('10.0.0.7');
  } finally {
    await app.close();
  }
});
