import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

it.skipIf(process.platform === 'win32')(
  'reads the key from a private file, and never both',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-key-'));
    const file = join(dir, 'key');
    writeFileSync(file, 'the-key', { mode: 0o600 });
    const open = join(dir, 'open');
    writeFileSync(open, 'the-key', { mode: 0o644 });
    const run = (env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [BIN], {
        env: { PATH: process.env.PATH, ...env },
        input: '',
        encoding: 'utf8',
      });
    const sent: unknown[] = [];
    const api = createServer((request, response) => {
      sent.push(request.headers.authorization);
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    try {
      expect(run({ AGENTBROWSER_API_KEY_FILE: file }).status).toBe(0);
      for (const env of [
        { AGENTBROWSER_API_KEY_FILE: open },
        { AGENTBROWSER_API_KEY_FILE: file, AGENTBROWSER_API_KEY: 'x' },
      ]) {
        const { status, stderr } = run(env);
        expect(status).toBe(2);
        expect(stderr).not.toContain('the-key');
      }
      await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, [BIN], {
        env: {
          PATH: process.env.PATH,
          AGENTBROWSER_API_KEY_FILE: file,
          AGENTBROWSER_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
        },
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const call = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'policy', arguments: {} },
      };
      child.stdin.write(`${JSON.stringify(call)}\n`);
      await new Promise((resolve) => child.stdout.once('data', resolve));
      child.stdin.end();
      await new Promise((resolve) => child.once('exit', resolve));
      expect(sent).toEqual(['Bearer the-key']);
    } finally {
      api.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000
);
