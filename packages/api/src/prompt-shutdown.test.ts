import type { AddressInfo } from 'node:net';
import { FakeEngine } from '@agentbrowser/testkit';
import { expect, it } from 'vitest';
import { AgentBrowserClient } from '../../sdk-typescript/src/client.js';
import { startServer } from './server.js';

it('does not wait for the connection of a request that was still running', async () => {
  const engine = new FakeEngine();
  const create = engine.createSession.bind(engine);
  let started = () => {};
  let proceed = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  engine.createSession = async (options) => {
    started();
    await wait;
    return create(options);
  };
  const app = await startServer({ engine, port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const client = new AgentBrowserClient({ baseUrl: `http://127.0.0.1:${port}` });
  const answer = client.sessions.create({ tenantId: 'acme' }).catch((error) => error);
  await Promise.race([running, answer.then((early) => Promise.reject(early))]);
  const closed = app.close().then(() => 'closed');
  await new Promise((resolve) => setTimeout(resolve, 50));
  proceed();
  await answer;
  const late = new Promise((resolve) => setTimeout(() => resolve('late'), 3_000).unref());
  expect(await Promise.race([closed, late])).toBe('closed');
}, 10_000);
