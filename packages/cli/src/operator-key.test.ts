import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildCli, type CliClient } from './cli.js';
import { buildCapturedCli } from './test-support/captured-cli.js';

/** TD-BROWSER-16 phase 1: operator keys reach the CLI from the file or a
 * prompt — an environment variable is never consulted. */

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-operator-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const run = async (
  argv: string[],
  overrides: { env?: Record<string, string | undefined> } = {}
) => {
  const fetchCalls: Array<{ url: string; authorization?: string }> = [];
  const originalArgv = process.argv;
  const previous: Record<string, string | undefined> = {};
  for (const [key, _value] of Object.entries(overrides.env ?? {})) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides.env ?? {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.argv = ['node', 'agentbrowser', ...argv];
  globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({
      url: String(url),
      authorization: (init?.headers as Record<string, string>)?.authorization,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const { cli, out, err } = buildCapturedCli(() => ({}) as unknown as CliClient);
    await cli.run(argv);
    return { out, err, fetchCalls };
  } finally {
    process.argv = originalArgv;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

describe('operator keys in the CLI', () => {
  it('an operator key in the environment is ignored', async () => {
    const { fetchCalls } = await run(
      ['--operator-key-file', join(dir, 'none'), 'approvals', 'view', 'ses_1', 'tok_1'],
      {
        env: {
          AGENTBROWSER_OPERATOR_KEYS_FILE: '/env/leak',
          AGENTBROWSER_OPERATOR_KEY: 'leaked-key-aaaaaaaaa',
        },
      }
    ).catch(() => ({ fetchCalls: [] as Array<{ authorization?: string }> }));
    for (const call of fetchCalls) expect(call.authorization).not.toContain('leaked');
  });

  it('the key file supplies the bearer for approval commands', async () => {
    const path = join(dir, 'keys');
    await writeFile(path, '# operators\nop-key-one-aaaaaaaa:acme\n');
    const { fetchCalls } = await run([
      '--operator-key-file',
      path,
      'approvals',
      'view',
      'ses_1',
      'tok_1',
    ]);
    expect(fetchCalls[0]?.authorization).toBe('Bearer op-key-one-aaaaaaaa');
  });

  it('a bad key file warns and the command refuses to run unauthenticated', async () => {
    const path = join(dir, 'bad');
    await writeFile(path, 'no-colon-here\n');
    const { fetchCalls, err } = await run([
      '--operator-key-file',
      path,
      'approvals',
      'view',
      'ses_1',
      'tok_1',
    ]).catch((error) => ({
      fetchCalls: [] as Array<{ authorization?: string }>,
      err: [String(error)],
    }));
    expect(fetchCalls.length === 0 || fetchCalls[0]?.authorization === undefined).toBe(true);
    expect(err.join('\n')).toMatch(/cannot read an operator key/);
  });
});

describe('operator commands (TD-BROWSER-16 phase 7)', () => {
  it('operator login-browser open POSTs the operator route with the key-file bearer', async () => {
    const path = join(dir, 'keys');
    await writeFile(path, 'op-key-one-aaaaaaaa:acme\n');
    const { fetchCalls } = await run([
      '--operator-key-file',
      path,
      'operator',
      'login-browser',
      'open',
    ]);
    expect(fetchCalls[0]?.url).toContain('/v1/operator/login/open');
    expect(fetchCalls[0]?.authorization).toBe('Bearer op-key-one-aaaaaaaa');
  });

  it.each([
    ['--operator-key-file', 'op-key-one-aaaaaaaa:acme\n'],
    ['--admin-key-file', 'op-key-one-aaaaaaaa\n'],
  ])('operator policy-reload sends the key from %s', async (flag, content) => {
    const path = join(dir, 'keys');
    await writeFile(path, content, { mode: 0o600 });
    const command = ['operator', 'policy-reload'];
    const keys: Array<string | undefined> = [];
    const { cli, out } = buildCapturedCli(({ apiKey }) => {
      keys.push(apiKey);
      return {
        reloadPolicy: async () => ({ changed: true, sessions: 2, outdated: { downloads: 1 } }),
      } as unknown as CliClient;
    });
    await cli.run(
      flag === '--admin-key-file' ? [...command, flag, path] : [flag, path, ...command]
    );
    expect(keys.at(-1)).toBe('op-key-one-aaaaaaaa');
    expect(out.join('\n')).toMatch(
      /2 open sessions now follow it.*1 open sessions still have: downloads/s
    );
  });

  it('operator approve posts the decision and a parsed lease', async () => {
    const path = join(dir, 'keys');
    await writeFile(path, 'op-key-one-aaaaaaaa:acme\n');
    const bodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.body !== undefined) bodies.push(String(init.body));
      return new Response(JSON.stringify({ kind: 'cookie.handoff', status: 'approved' }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    try {
      const cli = buildCli({
        createClient: () => ({}) as unknown as CliClient,
        out: () => undefined,
        err: () => undefined,
      });
      process.argv = [
        'node',
        'agentbrowser',
        '--operator-key-file',
        path,
        'operator',
        'approve',
        'ses_1',
        'tok_1',
        '--lease',
        'hosts=example.com,api.example.com',
        'minutes=30',
        'actions=100',
      ];
      await cli.run(process.argv.slice(2));
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(bodies[0]).toBe(
      JSON.stringify({
        decision: 'approve',
        lease: {
          hosts: ['example.com', 'api.example.com'],
          expiresInMs: 1_800_000,
          maxActions: 100,
        },
      })
    );
  });

  it('operator approve refuses stray and duplicated lease parts (review F3)', async () => {
    const path = join(dir, 'keys');
    await writeFile(path, 'op-key-one-aaaaaaaa:acme\n');
    const stray = await run(
      [
        '--operator-key-file',
        path,
        'operator',
        'approve',
        'ses_1',
        'tok_1',
        '--lease',
        'hosts=example.com,',
        'api.example.com',
        'minutes=5',
        'actions=10',
      ],
      {}
    ).catch((error) => ({ err: [String(error)], fetchCalls: [] }));
    expect((stray.err ?? []).join('\n') + JSON.stringify(stray.fetchCalls ?? [])).toMatch(
      /unrecognized part 'api.example.com'/
    );

    const dup = await run(
      [
        '--operator-key-file',
        path,
        'operator',
        'approve',
        'ses_1',
        'tok_1',
        '--lease',
        'hosts=a.com',
        'hosts=b.com',
        'minutes=5',
        'actions=10',
      ],
      {}
    ).catch((error) => ({ err: [String(error)] }));
    expect((dup.err ?? []).join('\n')).toMatch(/repeats 'hosts='/);
  });

  it('operator approve refuses an incomplete lease spec', async () => {
    const path = join(dir, 'keys');
    await writeFile(path, 'op-key-one-aaaaaaaa:acme\n');
    const { err } = await run(
      [
        '--operator-key-file',
        path,
        'operator',
        'approve',
        'ses_1',
        'tok_1',
        '--lease',
        'hosts=example.com',
      ],
      {}
    ).catch((error) => ({ err: [String(error)] }));
    expect(err.join('\n')).toMatch(/--lease needs/);
  });
});

describe('session cookie-handoff relay (TD-BROWSER-16 phase 7)', () => {
  it('prints the approval request (token + counts) when the server requires a decision', async () => {
    const lines: string[] = [];
    const cookieHandoff = vi.fn().mockRejectedValue({
      code: 'APPROVAL_REQUIRED',
      message: 'needs an operator decision',
      retryable: false,
      details: {
        tokenId: 'tok_9',
        kind: 'cookie.handoff',
        domains: ['example.com'],
        counts: { cookies: 2, 'example.com': 2 },
      },
    });
    process.argv = [
      'node',
      'agentbrowser',
      'session',
      'cookie-handoff',
      'ses_1',
      '--domain',
      'example.com',
    ];
    const cli = buildCli({
      createClient: () => ({ sessions: { cookieHandoff } }) as unknown as CliClient,
      out: (line) => lines.push(line),
      err: () => undefined,
    });
    await cli.run(process.argv.slice(2));
    const text = lines.join('\n');
    expect(text).toContain('tok_9');
    expect(text).toContain('operator approve ses_1 tok_9');
    expect(text).not.toContain('value');
  });

  it('--json relay emits exactly the enumerated approval fields (review R2 pin)', async () => {
    const lines: string[] = [];
    const cookieHandoff = vi.fn().mockRejectedValue({
      code: 'APPROVAL_REQUIRED',
      message: 'needs an operator decision',
      retryable: false,
      details: {
        tokenId: 'tok_9',
        kind: 'cookie.handoff',
        domains: ['example.com'],
        counts: { cookies: 1, 'example.com': 1 },
        // A value-shaped field the relay must NEVER carry, even if a future
        // server adds it to the details.
        cookies: [{ name: 'sid', value: 'operator-secret' }],
      },
    });
    process.argv = [
      'node',
      'agentbrowser',
      '--json',
      'session',
      'cookie-handoff',
      'ses_1',
      '--domain',
      'example.com',
    ];
    const cli = buildCli({
      createClient: () => ({ sessions: { cookieHandoff } }) as unknown as CliClient,
      out: (line) => lines.push(line),
      err: () => undefined,
    });
    await cli.run(process.argv.slice(2));
    const relay = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(Object.keys(relay).sort()).toEqual(
      ['approvalRequired', 'counts', 'domains', 'kind', 'sessionId', 'tokenId'].sort()
    );
    expect(JSON.stringify(relay)).not.toContain('operator-secret');
  });
});
