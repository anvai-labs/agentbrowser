#!/usr/bin/env node
/**
 * MCP server entrypoint: newline-delimited JSON-RPC over stdio.
 *
 * Run directly, or point an MCP client at it:
 *   victor: await client.connect(['node', 'dist/bin.js'])
 */

import { createInterface } from 'node:readline';
import { isAgentMode } from '@agentbrowser/protocol';
import { AgentBrowserClient, readApiKeyFile } from '@agentbrowser/sdk-typescript';
import { buildMcpServer } from './mcp-server.js';
import { resolveVersion } from './version.js';

const configuredMode = process.env.AGENTBROWSER_MODE;
if (configuredMode !== undefined && !isAgentMode(configuredMode)) {
  process.stderr.write(`mcp: invalid AGENTBROWSER_MODE: ${configuredMode}\n`);
  process.exit(2);
}

const keyFile = process.env.AGENTBROWSER_API_KEY_FILE;
let apiKey = process.env.AGENTBROWSER_API_KEY;
if (keyFile) {
  try {
    if (apiKey)
      throw new Error('Use only one of AGENTBROWSER_API_KEY and AGENTBROWSER_API_KEY_FILE.');
    apiKey = readApiKeyFile(keyFile);
  } catch (error) {
    process.stderr.write(`mcp: ${(error as Error).message}\n`);
    process.exit(2);
  }
}

const server = buildMcpServer({
  notificationSink: (line) => {
    if (process.stdout.destroyed || process.stdout.writableLength > 64 * 1024)
      throw new Error('MCP notification output unavailable');
    process.stdout.write(`${line}\n`);
  },
  createClient: (options) =>
    new AgentBrowserClient({
      ...options,
      ...(apiKey !== undefined ? { apiKey } : {}),
    }),
  baseUrl: process.env.AGENTBROWSER_BASE_URL,
  artifactDirectory: process.env.AGENTBROWSER_ARTIFACT_DIR,
  sessionId: process.env.AGENTBROWSER_SESSION_ID,
  mode: configuredMode,
  serverInfo: { name: 'agentbrowser', version: resolveVersion() },
});

const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }

  server
    .handle(trimmed)
    .then((response) => {
      if (response !== null) {
        process.stdout.write(`${response}\n`);
      }
    })
    .catch((error) => {
      // The handler itself never rejects, but a transport-level failure must
      // still be visible rather than silently dropped.
      process.stderr.write(`mcp: unhandled error: ${error}\n`);
    });
});

rl.on('close', () => {
  void server.close().finally(() => process.exit(0));
});
