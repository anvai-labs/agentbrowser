import { FakeEngine } from '@agentbrowser/testkit';
import { buildServer } from '../server.js';

/** A server configured from the environment, with one page that may download. */
export async function downloadServer(cleanups: (() => Promise<unknown>)[]) {
  const server = await buildServer({
    engine: new FakeEngine(),
    downloader: async () => ({ bytes: Buffer.from('x'), contentType: 'text/plain' }),
  });
  cleanups.push(async () => server.close());
  const post = (url: string, payload: object) =>
    server.inject({ method: 'POST', url: `/v1${url}`, payload });
  const created = await post('/sessions', { tenantId: 'local', policy: { allowDownloads: true } });
  const session = `/sessions/${created.json().sessionId}`;
  const page = `${session}/pages/${(await post(`${session}/pages`, {})).json().pageId}`;
  return {
    download: () => post(`${page}/download`, { url: 'https://example.com/a' }),
    navigate: (url: string) => post(`${page}/navigate`, { url }),
  };
}
