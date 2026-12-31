import { describe, expect, it, vi } from 'vitest';
import { buildTools, type McpClient } from './mcp-server.js';

/** TD-BROWSER-15 phase 5: the read-only policy tool, in every mode. */

const client = (extra: Partial<McpClient> = {}): McpClient =>
  ({ ...extra }) as unknown as McpClient;

describe('the policy MCP tool', () => {
  it('is present in every mode with the same shape', () => {
    const all = buildTools(client());
    const policy = all.find((tool) => tool.name === 'policy');
    expect(policy).toBeDefined();
    expect(policy?.requiredCapabilities).toEqual(['session.control', 'page.observe']);
    expect(Object.keys(policy?.inputSchema.properties ?? {}).sort()).toEqual([
      'action',
      'context',
      'port',
      'target',
    ]);
    // Delegated modes filter the same list; policy is read-only and stays.
    // (buildTools' mode filtering applies at registration; the definition
    // itself carries no session binding.)
    expect(all.map((t) => t.name)).toContain('policy');
  });

  it('without an action, returns the summary', async () => {
    const policy = vi.fn().mockResolvedValue({ policyVersion: 'legacy', capabilities: {} });
    const tool = buildTools(client({ policy })).find((t) => t.name === 'policy');
    const result = await tool?.handler({});
    expect(policy).toHaveBeenCalledWith();
    expect(result).toMatchObject({ policyVersion: 'legacy' });
  });

  it('with an action and target, checks without resolving', async () => {
    const policyCheck = vi.fn().mockResolvedValue({
      action: 'request',
      answers: [{ classSet: 'public', answer: { kind: 'decision' } }],
    });
    const tool = buildTools(client({ policyCheck })).find((t) => t.name === 'policy');
    const result = await tool?.handler({ action: 'request', target: 'localhost', port: 3000 });
    expect(policyCheck).toHaveBeenCalledWith({
      action: 'request',
      target: 'localhost',
      port: 3000,
    });
    expect(result).toMatchObject({ action: 'request' });
  });

  it('forwards declared act context', async () => {
    const policyCheck = vi.fn().mockResolvedValue({ action: 'act', answers: [] });
    const tool = buildTools(client({ policyCheck })).find((t) => t.name === 'policy');
    const context = { effect: 'transaction', hostname: 'bank.example', action: 'click' };
    await tool?.handler({ action: 'act', context });
    expect(policyCheck).toHaveBeenCalledWith({ action: 'act', context });
    await expect(tool?.handler({ action: 'act', context: { effect: 1 } })).rejects.toThrow(
      'context values must be strings'
    );
    // A question the server would silently narrow must not get a confident answer.
    for (const bad of [
      { context: { hostnme: 'bank.example' } },
      { context: ['a'] },
      { port: '3000' },
      { port: 0 },
    ])
      await expect(tool?.handler({ action: 'request', ...bad })).rejects.toThrow(/context|port/);
    expect(policyCheck).toHaveBeenCalledTimes(1);
  });

  it('refuses a missing client gracefully', async () => {
    const tool = buildTools(client()).find((t) => t.name === 'policy');
    await expect(tool?.handler({})).rejects.toThrow(/does not support policy queries/);
  });
});
