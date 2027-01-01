/** ADR-036 as people use it: the agent asks over MCP, the operator answers from the command line. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine } from '@agentbrowser/testkit';
import { Ajv } from 'ajv';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCapturedCli } from '../../cli/src/test-support/captured-cli.js';
import { buildTools } from '../../mcp-server/src/mcp-server.js';
import { AgentBrowserClient, type ClientOptions } from '../../sdk-typescript/src/client.js';
import { startServer } from './server.js';

const AGENT = 'api-key-aaaaaaaaaaaa';
const OPERATOR = 'operator-key-aaaaaaaaaa';
let dir = '';
let app: FastifyInstance;
let agent: AgentBrowserClient;
let operator: AgentBrowserClient;
let baseUrl = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'grant-clients-'));
  await writeFile(join(dir, 'keys'), `${OPERATOR}:acme\n`, { mode: 0o600 });
  vi.stubEnv('AGENTBROWSER_API_KEYS', `${AGENT}:acme`);
  vi.stubEnv('AGENTBROWSER_OPERATOR_KEYS_FILE', join(dir, 'keys'));
  vi.stubEnv('AGENTBROWSER_GRANTS_FILE', join(dir, 'grants'));
  vi.stubEnv('AGENTBROWSER_APPROVAL_POLICY', JSON.stringify({ unknownRisk: 'required' }));
  app = await startServer({ engine: new FakeEngine(), port: 0 });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  agent = new AgentBrowserClient({ baseUrl, apiKey: AGENT });
  operator = new AgentBrowserClient({ baseUrl, apiKey: OPERATOR });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

/** One command, as the operator unless told otherwise. */
async function cli(args: string[], who: string[] = ['--operator-key-file', join(dir, 'keys')]) {
  const { cli, out, err } = buildCapturedCli(
    (options: ClientOptions) => new AgentBrowserClient(options)
  );
  const code = await cli.run(['--base-url', baseUrl, ...who, ...args]);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function asked() {
  const { sessionId } = await agent.sessions.create({});
  const { pageId } = await agent.sessions.createPage(sessionId, {});
  const act = () =>
    agent.sessions.executeAction(sessionId, pageId, { action: 'press', key: 'Enter' });
  const id = async (): Promise<string> => {
    const error = await act().then(
      () => undefined,
      (error) => error
    );
    expect(error).toMatchObject({ code: 'APPROVAL_REQUIRED' });
    return error.details.requestId;
  };
  return { act, id: await id(), ask: id };
}

describe('asking and answering through the clients', () => {
  it('MCP waits, the command line allows, and the action runs once', async () => {
    const { act, id } = await asked();
    const tool = buildTools(agent).find(({ name }) => name === 'approval_status');
    const waiting = tool?.handler({ requestId: id });

    const listed = await cli(['approvals', 'list']);
    expect(listed.out).toContain(id);
    expect(listed.out).toContain('press');
    expect(await cli(['approvals', 'allow', id])).toMatchObject({ code: 0 });

    const answer = await waiting;
    expect(answer).toMatchObject({ id, status: 'approved' });
    expect(new Ajv({ strict: false }).validate(tool?.outputSchema as object, answer)).toBe(true);
    expect((await cli(['approvals', 'granted'])).out).toContain('press');
    await act();
    const late = await cli(['approvals', 'wait', id], ['--api-key', AGENT]);
    expect(late.code).toBe(1);
    expect(late.out).toContain('used, taken back or expired');
    expect((await cli(['approvals', 'granted'])).out).toBe('no approval is in force');
    await expect(act()).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  });

  it('says so when the operator denies, and takes an approval back', async () => {
    const first = await asked();
    await cli(['approvals', 'deny', first.id]);
    const waited = await cli(['approvals', 'wait', first.id], ['--api-key', AGENT]);
    expect(waited.code).toBe(1);
    expect(waited.out).toContain('denied');

    const second = await asked();
    await operator.grants.decide(second.id, { decision: 'approve' });
    const [grant] = await operator.grants.list();
    expect((await cli(['approvals', 'revoke', grant?.id ?? ''])).out).toContain('revoked');
    await expect(second.act()).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  });

  it('never decides with the API key', async () => {
    const { id } = await asked();
    await expect(agent.grants.decide(id, { decision: 'approve' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const refused = await cli(['approvals', 'allow', id], ['--api-key', AGENT]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('operator key');
    expect((await agent.grants.request(id)).status).toBe('pending');
  });

  it('waits longer than the ordinary time limit of a client', async () => {
    const { id } = await asked();
    const hurried = new AgentBrowserClient({ baseUrl, apiKey: AGENT, timeout: 300 });
    expect((await hurried.grants.request(id, { waitMs: 700 })).status).toBe('pending');
  });
});
