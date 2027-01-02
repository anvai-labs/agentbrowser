#!/usr/bin/env node
/**
 * Server entrypoint. Handles the command line first and only then loads the
 * server (main.ts), so `--help`/`--version` work even when the engine stack
 * cannot load — e.g. a broken Playwright install.
 */

import { PRODUCT_VERSION } from './product-version.js';
import { parseServerArgs, SERVER_HELP } from './server-args.js';

const args = parseServerArgs(process.argv.slice(2));
if (args.kind === 'help') {
  process.stdout.write(SERVER_HELP);
} else if (args.kind === 'version') {
  process.stdout.write(`${PRODUCT_VERSION}\n`);
} else if (args.kind === 'error') {
  process.stderr.write(`${args.message}\n`);
  process.exitCode = 2;
} else if (args.kind === 'policy-export') {
  // Migration path (TD-BROWSER-15 3b): the document for today's environment
  // configuration, so operators move to a policy file by generating one.
  // Loads only the policy stack, never the engine.
  try {
    const { policyDocumentFromEnvironment } = await import('@agentbrowser/policy-engine');
    process.stdout.write(`${JSON.stringify(policyDocumentFromEnvironment(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`agentbrowser-server: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
} else if (args.kind === 'policy-migrate') {
  try {
    const { readFile } = await import('node:fs/promises');
    const { parsePolicyDocument } = await import('@agentbrowser/protocol');
    const { migratePolicyDocument } = await import('@agentbrowser/policy-engine');
    const document = parsePolicyDocument(JSON.parse(await readFile(args.path, 'utf8')));
    if (document.version !== 'agentbrowser-policy/v1')
      throw new Error('the policy is version 2 already');
    process.stdout.write(`${JSON.stringify(migratePolicyDocument(document), null, 2)}\n`);
  } catch (error) {
    const message =
      error instanceof SyntaxError
        ? 'the file is not valid JSON'
        : String((error as Error).message);
    process.stderr.write(`agentbrowser-server: ${message}\n`);
    process.exitCode = 1;
  }
} else if (args.kind === 'config-check') {
  const { checkConfig } = await import('./config-check.js');
  const { lines, problems } = await checkConfig(process.env, args.path);
  for (const line of lines) process.stdout.write(`${line}\n`);
  for (const problem of problems) process.stderr.write(`agentbrowser-server: ${problem}\n`);
  process.exitCode = problems.length > 0 ? 1 : 0;
} else {
  await import('./main.js');
}
