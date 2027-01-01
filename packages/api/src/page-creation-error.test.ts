import { EngineError } from '@agentbrowser/engine';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { buildServer } from './server.js';

it('tells the caller why the engine could not open a page', async () => {
  const engine = new FakeEngine();
  const createSession = engine.createSession.bind(engine);
  vi.spyOn(engine, 'createSession').mockImplementation(async (options) => {
    const session = await createSession(options);
    session.newPage = async () => {
      throw new EngineError('ENGINE_UNSUPPORTED', 'The sandbox is unavailable here', false);
    };
    return session;
  });
  const app = await buildServer({ engine });
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    const { sessionId } = (await post('/v1/sessions', { tenantId: 'local' })).json();
    const refused = await post(`/v1/sessions/${sessionId}/pages`, {});
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: 'ENGINE_UNSUPPORTED', message: 'The sandbox is unavailable here' },
    });
  } finally {
    await app.close();
  }
});
