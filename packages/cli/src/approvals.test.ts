import { describe, expect, it, vi } from 'vitest';
import type { CliClient } from './cli.js';
import { buildCapturedCli } from './test-support/captured-cli.js';

const stub = (request: () => Promise<object>) =>
  buildCapturedCli(() => ({ grants: { request } }) as unknown as CliClient);

describe('approvals wait', () => {
  it('asks again until there is an answer, without hurrying a server that does not wait', async () => {
    vi.useFakeTimers();
    try {
      const statuses = ['pending', 'pending', 'approved'];
      const times: number[] = [];
      const { cli, out } = stub(async () => {
        times.push(Date.now());
        return { id: 'r1', status: statuses.shift() };
      });
      const done = cli.run(['approvals', 'wait', 'r1']);
      await vi.runAllTimersAsync();
      expect(await done).toBe(0);
      expect(times).toHaveLength(3);
      expect((times[2] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(4000);
      expect(out.join()).toContain('approved: r1');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['denied', 'ended'])(
    'fails on %s, and still prints the request as JSON',
    async (status) => {
      const { cli, out } = stub(async () => ({ id: 'r1', status }));
      expect(await cli.run(['--json', 'approvals', 'wait', 'r1'])).toBe(1);
      expect(JSON.parse(out.join(''))).toEqual({ id: 'r1', status });
    }
  );

  it('says what to do when the request is gone', async () => {
    const { cli, err } = stub(async () => {
      throw Object.assign(new Error('NOT_FOUND: No such request'), { code: 'NOT_FOUND' });
    });
    expect(await cli.run(['approvals', 'wait', 'r1'])).toBe(1);
    expect(err.join()).toContain('send the action again');
  });
});

describe('approvals list', () => {
  it('labels what the page wrote and keeps its control characters off the terminal', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'cli-approvals-'));
    try {
      const keys = join(dir, 'keys');
      await writeFile(keys, 'op-key-one-aaaaaaaa:acme\n');
      const seen: unknown[] = [];
      const summary = { facts: 'click a button', pageText: 'Pay\u001b[2K\u202e1' };
      const { cli, out } = buildCapturedCli((options) => {
        seen.push(options.apiKey);
        return {
          grants: {
            requests: async () => [
              { id: 'r1', status: 'pending', sessionId: 's', summary },
              { id: 'r2', status: 'denied', sessionId: 's', summary },
            ],
          },
        } as unknown as CliClient;
      });
      await cli.run(['--operator-key-file', keys, 'approvals', 'list']);
      expect(seen.at(-1)).toBe('op-key-one-aaaaaaaa');
      expect(out.join('\n')).toContain('the page says (may be false): "Pay?[2K?1"');
      expect(out.join('\n')).not.toContain('r2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
