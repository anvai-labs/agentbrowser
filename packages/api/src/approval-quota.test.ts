import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it, vi } from 'vitest';
import { buildServer } from './server.js';

it('answers 429 with the limit when one session hoards approvals, and leaves others alone', async () => {
  const engine = new FakeEngine();
  const server = await buildServer({ engine, approvalPolicy: { unknownRisk: 'required' } });
  const post = async (url: string, payload: object) =>
    server.inject({ method: 'POST', url: `/v1${url}`, payload });
  const open = async () => {
    const { sessionId } = (await post('/sessions', { tenantId: 'local' })).json();
    const { pageId } = (await post(`/sessions/${sessionId}/pages`, {})).json();
    const base = `/sessions/${sessionId}/pages/${pageId}`;
    await post(`${base}/navigate`, { url: 'https://example.com/' });
    const page = engine
      .getSessionIds()
      .map((id) => engine.getFakePage(id, pageId))
      .find((candidate) => candidate !== undefined);
    if (!page) throw new Error('Missing fake page');
    page.setElements([{ role: 'button', name: 'Pay', risk: 'transaction' }]);
    const { ref } = (await post(`${base}/observe`, {})).json().elements[0];
    const dispatch = vi.spyOn(page, 'act');
    return { dispatch, click: () => post(`${base}/act`, { action: 'click', target: { ref } }) };
  };
  try {
    const looping = await open();
    for (let count = 0; count < 100; count++)
      expect((await looping.click()).json().error.code).toBe('APPROVAL_REQUIRED');
    const refused = await looping.click();
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      retryable: true,
      details: { maxTokensPerSession: 100 },
    });
    expect(looping.dispatch).not.toHaveBeenCalled();
    expect((await (await open()).click()).json().error.code).toBe('APPROVAL_REQUIRED');
  } finally {
    await server.close();
  }
});
