/**
 * TDD Tests for the AgentBrowser MCP server (ADR-009)
 *
 * The MCP surface exposes a small set of high-level, safe, composable tools.
 * The JSON-RPC layer is driven directly with injected dependencies, mirroring
 * how a stdio client (e.g. victor-ai) drives the real binary.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpClient, McpDependencies } from './mcp-server';
import { buildMcpServer } from './mcp-server';

describe('AgentBrowser MCP server', () => {
  it.each(['2024-11-05', '2025-06-18'])(
    'keeps completed action evidence and stopped plan receipts (%s)',
    async (protocolVersion) => {
      await request('init-navigation', 'initialize', {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'fixture', version: '1' },
      });
      const navigationObservation = {
        status: 'blocked',
        reason: 'egress_policy',
        scope: 'SCOPE_PATH_DENIED',
        observedDuring: 'action',
      };
      const effect = { status: 'success', actionId: 'once', newRevision: 2, navigationObservation };
      sessions.executeAction.mockResolvedValue(effect);
      const act = JSON.parse(
        (await call('act-navigation', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'press',
          key: 'Enter',
        }))!
      );
      expect(act.result.isError).toBeUndefined();
      expect(textOf(act)).toEqual(effect);
      const plan = {
        ok: false,
        completed: 1,
        results: [{ step: 0, ok: true, actionId: 'once', navigationObservation }],
        error: {
          code: 'PLAN_NAVIGATION_BLOCKED',
          message: 'Navigation was blocked; action completed.',
        },
      };
      sessions.plan.mockResolvedValue(plan);
      const planned = JSON.parse(
        (await call('plan-navigation', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [
            { action: 'press', key: 'Enter' },
            { action: 'press', key: 'Tab' },
          ],
        }))!
      );
      expect(planned.result.isError).toBe(true);
      expect(textOf(planned)).toEqual(plan);
      expect(sessions.executeAction).toHaveBeenCalledOnce();
      expect(sessions.plan).toHaveBeenCalledOnce();
    }
  );

  let sessions: Record<string, ReturnType<typeof vi.fn>>;
  let deps: McpDependencies;
  let server: ReturnType<typeof buildMcpServer>;

  const request = (id: string, method: string, params: unknown = {}) =>
    server.handle(JSON.stringify({ jsonrpc: '2.0', id, method, params }));

  const call = (id: string, name: string, args: Record<string, unknown>) =>
    request(id, 'tools/call', { name, arguments: args });

  const textOf = (response: unknown) =>
    JSON.parse((response as { result: { content: { text: string }[] } }).result.content[0].text);

  beforeEach(() => {
    sessions = {
      create: vi.fn().mockResolvedValue({
        sessionId: 'ses_1',
        status: 'ready',
        createdAt: '2026-08-23T10:00:00Z',
      }),
      close: vi.fn().mockResolvedValue(undefined),
      cookies: vi
        .fn()
        .mockResolvedValue([{ name: 'sid', value: 'abc', domain: 'example.com', path: '/' }]),
      plan: vi.fn().mockResolvedValue({
        ok: true,
        completed: 1,
        results: [{ step: 0, ok: true, actionId: 'act_1' }],
        mode: 'stable',
      }),
      snapshot: vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example',
        revision: 1,
        mode: 'stable',
        fields: [{ ref: 'e1_0', role: 'button', label: 'Submit' }],
      }),
      createPage: vi
        .fn()
        .mockResolvedValue({ pageId: 'pg_1', sessionId: 'ses_1', status: 'ready' }),
      navigate: vi.fn().mockResolvedValue({
        status: 'success',
        url: 'https://example.com',
        redirectChain: [],
      }),
      observe: vi.fn().mockResolvedValue({
        sessionId: 'ses_1',
        pageId: 'pg_1',
        revision: 1,
        url: 'https://example.com',
        title: 'Example',
        status: 'interactive',
        summary: 'Page with 1 button',
        elements: [{ ref: 'e1_0', role: 'button', name: 'Submit', visible: true, enabled: true }],
        truncated: false,
        untrustedContent: true,
      }),
      executeAction: vi.fn().mockResolvedValue({
        status: 'success',
        actionId: 'act_1',
        newRevision: 2,
      }),
      extract: vi.fn().mockResolvedValue({
        data: { markdown: '# Report' },
        evidence: [{ url: 'https://example.com', revision: 2, hash: 'abc12345' }],
      }),
      pdf: vi.fn().mockResolvedValue({
        artifactId: 'pdf_1',
        type: 'pdf',
        contentType: 'application/pdf',
        sizeBytes: 4096,
        url: '/sessions/ses_1/artifacts/pdf_1',
      }),
      screenshot: vi.fn().mockResolvedValue({
        artifactId: 'art_1',
        type: 'screenshot',
        contentType: 'image/png',
        sizeBytes: 2048,
        url: '/sessions/ses_1/artifacts/art_1',
      }),
      html: vi.fn().mockResolvedValue({
        artifactId: 'html_1',
        type: 'html',
        contentType: 'text/html; charset=utf-8',
        sizeBytes: 37,
        inline: {
          contentBase64: Buffer.from('<html><body>form values</body></html>').toString('base64'),
          byteSize: 37,
        },
      }),
      artifact: vi.fn().mockResolvedValue({
        metadata: {
          artifactId: 'html_1',
          type: 'html',
          contentType: 'text/html; charset=utf-8',
          sizeBytes: 2048,
        },
        contentBase64: Buffer.from('<html>stored bytes</html>').toString('base64'),
      }),
    };

    deps = {
      createClient: vi.fn().mockReturnValue({ sessions }),
      serverInfo: { name: 'agentbrowser', version: '1.0.0' },
    };

    server = buildMcpServer(deps);
  });

  describe('negotiated structured autofill results', () => {
    const args = {
      sessionId: 'ses_1',
      pageId: 'pg_1',
      fields: [{ match: { label: 'Name' }, value: 'value' }],
    };
    const report = {
      ok: true,
      receipts: [{ field: 0, match: { label: 'Name' }, status: 'verified', verified: true }],
      elapsedMs: 1,
    };
    const initialize = (version: string) =>
      request('init', 'initialize', { protocolVersion: version });

    it('negotiates the supported structured protocol and preserves nested schemas and mutation hints', async () => {
      expect(JSON.parse(await initialize('2025-06-18')).result.protocolVersion).toBe('2025-06-18');
      const tools = JSON.parse(await request('list', 'tools/list')).result.tools;
      const autofill = tools.find((tool: { name: string }) => tool.name === 'autofill');
      expect(autofill.outputSchema.$id).toBe('urn:agentbrowser:autofill-report:v1');
      // The advertised schema is the result schema OR the structured-error envelope.
      expect(autofill.outputSchema.type).toBe('object');
      expect(autofill.outputSchema.anyOf[0].$id).toBeUndefined();
      expect(autofill.outputSchema.anyOf[1].required).toEqual(['error']);
      expect(
        autofill.outputSchema.anyOf[0].properties.receipts.items.properties.status.anyOf
      ).toContainEqual({ type: 'string', const: 'uncertain' });
      expect(
        autofill.inputSchema.properties.fields.items.properties.match.properties.block.properties
          .label.maxLength
      ).toBe(512);
      expect(autofill.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
      const plan = tools.find((tool: { name: string }) => tool.name === 'plan');
      expect(plan.inputSchema.properties.actions.maxItems).toBe(100);
      expect(plan.description).toContain('at most 100 steps per plan');
      // Coverage: every listed tool declares its hints — absent annotations read as "unknown"
      // to clients, which is weaker than a deliberate false on the mutating surfaces. A new
      // tool without an annotation class fails here (name not in the map). Tools filtered out
      // of this mode are covered by the other mode catalogs.
      const classes: Record<string, { readOnlyHint: boolean; idempotentHint: boolean }> = {
        create: { readOnlyHint: false, idempotentHint: false },
        session_create: { readOnlyHint: false, idempotentHint: false },
        session_close: { readOnlyHint: false, idempotentHint: false },
        session_status: { readOnlyHint: true, idempotentHint: true },
        approval_status: { readOnlyHint: true, idempotentHint: true },
        page_create: { readOnlyHint: false, idempotentHint: false },
        navigate: { readOnlyHint: false, idempotentHint: false },
        close: { readOnlyHint: false, idempotentHint: false },
        cookie_handoff: { readOnlyHint: false, idempotentHint: false },
        scope_change: { readOnlyHint: false, idempotentHint: false },
        act: { readOnlyHint: false, idempotentHint: false },
        page_fetch: { readOnlyHint: false, idempotentHint: false },
        download: { readOnlyHint: false, idempotentHint: false },
        download_collect: { readOnlyHint: false, idempotentHint: false },
        finding_check: { readOnlyHint: true, idempotentHint: true },
        finding_sarif: { readOnlyHint: false, idempotentHint: false },
        autofill: { readOnlyHint: false, idempotentHint: false },
        plan: { readOnlyHint: false, idempotentHint: false },
      };
      for (const name of [
        'policy',
        'pages',
        'cookies',
        'snapshot',
        'observe',
        'extract',
        'html',
        'pdf',
        'screenshot',
        'scope',
        'session',
        'events_replay',
        'artifact',
      ]) {
        classes[name] = { readOnlyHint: true, idempotentHint: true };
      }
      for (const tool of tools as Array<{
        name: string;
        annotations?: { readOnlyHint: boolean; idempotentHint: boolean };
      }>) {
        expect(classes, `${tool.name} needs an annotation class`).toHaveProperty(tool.name);
        expect(tool.annotations, tool.name).toMatchObject(classes[tool.name]);
      }
    });

    it('preserves legacy text-only catalogs and successful calls', async () => {
      await initialize('2024-11-05');
      const tools = JSON.parse(await request('list', 'tools/list')).result.tools;
      expect(
        tools.every((tool: object) => !('outputSchema' in tool) && !('annotations' in tool))
      ).toBe(true);
      sessions.autofill = vi.fn().mockResolvedValue(report);
      const result = JSON.parse(await call('call', 'autofill', args)).result;
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual(report);
    });

    it('returns structured results with a minified text fallback', async () => {
      await initialize('2025-06-18');
      const outcome = {
        status: 'success',
        actionId: 'act_1',
        newRevision: 4,
      };
      sessions.executeAction = vi.fn().mockResolvedValue(outcome);
      const result = JSON.parse(
        await call('act-structured', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'click',
          target: { ref: 'e1_0' },
        })
      ).result;

      expect(result.structuredContent).toEqual(outcome);
      // The fallback text is the same JSON, minified (one line).
      expect(result.content[0].text).toBe(JSON.stringify(outcome));
      expect(result.content[0].text).not.toContain('\n');
    });

    it('advertises outcome output schemas for act, navigate and extract', async () => {
      await initialize('2025-06-18');
      const tools = JSON.parse(await request('list', 'tools/list')).result.tools;
      const byName = new Map(
        tools.map(
          (tool: {
            name: string;
            outputSchema?: { $id?: string; anyOf: Array<{ properties: Record<string, unknown> }> };
          }) => [tool.name, tool.outputSchema]
        )
      );
      expect(byName.get('act')?.$id).toBe('urn:agentbrowser:act-outcome:v1');
      expect(byName.get('navigate')?.$id).toBeUndefined(); // inline schema, no $id
      expect(byName.get('navigate')?.anyOf[0].properties.status).toBeDefined();
      expect(byName.get('extract')?.$id).toBe('urn:agentbrowser:extract-outcome:v1');
    });

    it('carries machine-readable structured errors with allowlisted details only', async () => {
      await initialize('2025-06-18');
      sessions.executeAction = vi.fn().mockRejectedValue(
        Object.assign(new Error('STALE_TARGET: reference is stale'), {
          code: 'STALE_TARGET',
          details: { operationId: 'op-42', privateReason: 'secret' },
        })
      );
      const result = JSON.parse(
        await call('act-error', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'click',
          target: { ref: 'e1_0' },
        })
      ).result;

      expect(result.isError).toBe(true);
      // Text keeps the actionable remediation hint.
      expect(result.content[0].text).toContain('observe');
      // Structured shape carries code/message + the bounded operationId, and
      // never private details from the error envelope.
      expect(result.structuredContent.error).toMatchObject({
        code: 'STALE_TARGET',
        operationId: 'op-42',
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain('secret');
      expect(JSON.stringify(result.structuredContent)).not.toContain('privateReason');
    });

    it('carries a bounded scope sub-code on structured errors, and nothing unlisted (T10 M2)', async () => {
      await initialize('2025-06-18');
      sessions.executeAction = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('SCOPE_METHOD_DENIED: method DELETE is outside the scope'), {
            code: 'POLICY_DENIED',
            details: { reason: 'egress_policy', scope: 'SCOPE_METHOD_DENIED' },
          })
        )
        .mockRejectedValueOnce(
          Object.assign(new Error('denied'), {
            code: 'POLICY_DENIED',
            details: { scope: 'SCOPE_INVENTED host=10.0.0.1' },
          })
        );
      const act = () =>
        call('act-scope', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'click',
          target: { ref: 'e1_0' },
        }).then((text) => JSON.parse(text).result);
      expect((await act()).structuredContent.error).toMatchObject({
        code: 'POLICY_DENIED',
        details: { scope: 'SCOPE_METHOD_DENIED' },
      });
      const unlisted = await act();
      expect(unlisted.structuredContent.error.details).toBeUndefined();
      expect(JSON.stringify(unlisted.structuredContent)).not.toContain('SCOPE_INVENTED');
    });

    it.each([true, false])(
      'retains complete receipts and text for a report with ok=%s',
      async (ok) => {
        await initialize('2025-06-18');
        const receiptReport = {
          ...report,
          ok,
          receipts: [
            { ...report.receipts[0], status: ok ? 'unverified' : 'uncertain', verified: false },
          ],
        };
        sessions.autofill = vi.fn().mockResolvedValue(receiptReport);
        const result = JSON.parse(await call('call', 'autofill', args)).result;
        expect(result.structuredContent).toEqual(receiptReport);
        expect(JSON.parse(result.content[0].text)).toEqual(receiptReport);
        expect(result.isError).toBe(ok ? undefined : true);
        expect(sessions.autofill).toHaveBeenCalledTimes(1);
      }
    );

    it.each(['2024-11-05', '2025-06-18'])(
      'preserves stopped autofill navigation receipts on %s without replay',
      async (version) => {
        await initialize(version);
        const stopped = {
          ...report,
          ok: false,
          receipts: [
            {
              ...report.receipts[0],
              status: 'uncertain',
              verified: false,
              actionId: 'act_completed',
              navigationObservation: {
                status: 'blocked',
                reason: 'egress_policy',
                scope: 'SCOPE_PATH_DENIED',
                observedDuring: 'action',
              },
              error: {
                code: 'AUTOFILL_NAVIGATION_BLOCKED',
                message: 'Inspect current state before another write',
              },
            },
          ],
        };
        sessions.autofill = vi.fn().mockResolvedValue(stopped);
        const result = JSON.parse(await call('navigation-stopped', 'autofill', args)).result;
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0].text)).toEqual(stopped);
        expect(result.structuredContent).toEqual(version === '2025-06-18' ? stopped : undefined);
        expect(sessions.autofill).toHaveBeenCalledTimes(1);
      }
    );

    it('marks a failed plan report as a tool error without dropping partial results', async () => {
      const partial = {
        ok: false,
        completed: 1,
        results: [
          { step: 0, ok: true },
          { step: 1, ok: false, error: 'denied' },
        ],
      };
      sessions.plan.mockResolvedValue(partial);
      const result = JSON.parse(
        await call('plan', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [{ action: 'press', key: 'Tab' }],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual(partial);
    });

    it('rejects an invalid upstream report without leaking it or retrying the write', async () => {
      await initialize('2025-06-18');
      sessions.autofill = vi.fn().mockResolvedValue({ ...report, secret: 'PRIVATE-REPORT' });
      const result = JSON.parse(await call('call', 'autofill', args)).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('may have executed');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-REPORT');
      expect(sessions.autofill).toHaveBeenCalledTimes(1);
    });

    it('rejects contradictory autofill success without structured output or retry', async () => {
      await initialize('2025-06-18');
      sessions.autofill = vi.fn().mockResolvedValue({
        ...report,
        receipts: [
          {
            ...report.receipts[0],
            status: 'verified',
            verified: false,
            error: { code: 'REMOTE_FAILURE', message: 'PRIVATE-REPORT' },
          },
        ],
      });
      const result = JSON.parse(await call('contradictory', 'autofill', args)).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('may have executed');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-REPORT');
      expect(sessions.autofill).toHaveBeenCalledTimes(1);
    });

    it('rejects successful autofill that omits a requested field receipt', async () => {
      await initialize('2025-06-18');
      sessions.autofill = vi.fn().mockImplementation(async (_sessionId, _pageId, request) => {
        request.fields.pop();
        return {
          ...report,
          receipts: [{ ...report.receipts[0], actual: 'PRIVATE-REPORT' }],
        };
      });
      const result = JSON.parse(
        await call('truncated', 'autofill', {
          ...args,
          fields: [...args.fields, { match: { label: 'Email' }, value: 'private email' }],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('may have executed');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-REPORT');
      expect(sessions.autofill).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      'uses reachable reconciliation guidance for delegated=%s',
      async (delegated) => {
        server = buildMcpServer({ ...deps, ...(delegated ? { sessionId: 'ses_1' } : {}) });
        sessions.autofill = vi.fn().mockRejectedValue(
          Object.assign(new Error('Write outcome unknown'), {
            details: { operationId: 'known-id' },
          })
        );
        const result = JSON.parse(
          await call('lost', 'autofill', { ...args, operationId: 'known-id' })
        ).result;
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(
          delegated ? 'operation' : 'SDK/REST operation status'
        );
        expect(result.content[0].text).toContain('known-id');
        expect(sessions.autofill).toHaveBeenCalledTimes(1);
      }
    );

    it('offers a supported version for an unknown client and rejects renegotiation', async () => {
      expect(JSON.parse(await initialize('2099-01-01')).result.protocolVersion).toBe('2025-06-18');
      expect(JSON.parse(await initialize('2024-11-05')).error.code).toBe(-32600);
    });

    it('keeps negotiated state and delegated bindings isolated between connections', async () => {
      await initialize('2025-06-18');
      const delegated = buildMcpServer({ ...deps, sessionId: 'bound' });
      const exchange = async (method: string, params = {}) =>
        JSON.parse(
          (await delegated.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))) ??
            'null'
        );
      expect(
        (await exchange('tools/list')).result.tools.every(
          (tool: object) => !('outputSchema' in tool)
        )
      ).toBe(true);
      await exchange('initialize', { protocolVersion: '2025-06-18' });
      const tools = (await exchange('tools/list')).result.tools;
      const autofill = tools.find((tool: { name: string }) => tool.name === 'autofill');
      expect(autofill.outputSchema.$id).toBe('urn:agentbrowser:autofill-report:v1');
      expect(autofill.inputSchema.required).toContain('operationId');
      expect(autofill.inputSchema.required).not.toContain('sessionId');
      sessions.autofill = vi.fn().mockResolvedValue(report);
      expect(
        (
          await exchange('tools/call', {
            name: 'autofill',
            arguments: { ...args, sessionId: 'foreign', operationId: 'once' },
          })
        ).result.isError
      ).toBe(true);
      expect(sessions.autofill).not.toHaveBeenCalled();
      const { sessionId: _session, ...boundArgs } = args;
      expect(
        (
          await exchange('tools/call', {
            name: 'autofill',
            arguments: { ...boundArgs, operationId: 'once' },
          })
        ).result.structuredContent
      ).toEqual(report);
      expect(sessions.autofill).toHaveBeenCalledWith(
        'bound',
        'pg_1',
        { fields: args.fields },
        { operationId: 'once' }
      );
    });
  });

  describe('initialize', () => {
    it('guides native bulk forms and uncertain writes without recommending blind retries', async () => {
      const response = JSON.parse(await request('interaction-guidance', 'tools/list'));
      const descriptions = new Map<string, string>(
        response.result.tools.map((tool: { name: string; description: string }) => [
          tool.name,
          tool.description,
        ])
      );
      expect(descriptions.get('snapshot')).toContain('scoped bulk autofill');
      expect(descriptions.get('plan')).toContain('application commit');
      expect(descriptions.get('act')).toContain('reconcile');
      expect(descriptions.get('act')).not.toContain('one retry after observing');
      expect(descriptions.get('create')).toContain('blocked by egress policy');
      expect(descriptions.get('navigate')).toContain('reloading');
    });

    it('advertises the ten-minute idle default without imposing a client-side default', async () => {
      const response = JSON.parse(await request('idle-help', 'tools/list'));
      const create = response.result.tools.find((tool: { name: string }) => tool.name === 'create');
      expect(create.inputSchema.properties.idleTimeoutMs.description).toContain('600000 = 10 min');
      expect(create.inputSchema.properties.idleTimeoutMs.default).toBeUndefined();
    });

    it('should complete the initialize handshake', async () => {
      const response = JSON.parse(
        await request('1', 'initialize', {
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'victor', version: '0.9.0' },
        })
      );

      expect(response.id).toBe('1');
      expect(response.result.protocolVersion).toBe('2024-11-05');
      expect(response.result.serverInfo.name).toBe('agentbrowser');
      expect(response.result.capabilities.tools).toBeDefined();
    });
  });

  describe('cookies (TD-BROWSER-6)', () => {
    it('lists the tool', async () => {
      const response = JSON.parse(await request('td1', 'tools/list'));
      const names = response.result.tools.map((tool: { name: string }) => tool.name);
      expect(names).toContain('cookies');
    });

    it('exports cookies through the service client', async () => {
      const response = JSON.parse(
        await request('td2', 'tools/call', {
          name: 'cookies',
          arguments: { sessionId: 'ses_1' },
        })
      );
      expect(sessions.cookies).toHaveBeenCalledWith('ses_1');
      const inner = JSON.parse(response.result.content[0].text);
      expect(inner.sessionId).toBe('ses_1');
      expect(inner.cookies[0]).toMatchObject({ name: 'sid', value: 'abc' });
    });
  });

  describe('plan and snapshot (TD-BROWSER-8)', () => {
    it('lists both tools', async () => {
      const response = JSON.parse(await request('td3', 'tools/list'));
      const names = response.result.tools.map((tool: { name: string }) => tool.name);
      expect(names).toContain('plan');
      expect(names).toContain('snapshot');
    });

    it('declares sessionId and pageId as required on plan', async () => {
      const response = JSON.parse(await request('td4', 'tools/list'));
      const plan = response.result.tools.find((t: { name: string }) => t.name === 'plan');
      expect(plan.inputSchema.required).toEqual(
        expect.arrayContaining(['sessionId', 'pageId', 'actions'])
      );
    });

    it('projects canonical nested plan inputs and negotiated outputs', async () => {
      await request('init-plan', 'initialize', { protocolVersion: '2025-06-18' });
      const tool = JSON.parse(await request('list-plan', 'tools/list')).result.tools.find(
        (t: { name: string }) => t.name === 'plan'
      );
      expect(tool.inputSchema.properties.actions.items.properties.waitMs.maximum).toBe(60000);
      expect(tool.inputSchema.properties.actions.items.properties.count.maximum).toBe(20);
      expect(tool.outputSchema.$id).toBe('urn:agentbrowser:plan-report:v1');
      const report = {
        ok: false,
        completed: 0,
        results: [{ step: 0, ok: false, error: 'denied' }],
      };
      sessions.plan.mockResolvedValue(report);
      const result = JSON.parse(
        await call('partial-plan', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [{ action: 'press', key: 'Tab' }],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(report);
      expect(JSON.parse(result.content[0].text)).toEqual(report);
    });

    it('rejects invalid plan steps locally and never proxies them', async () => {
      const result = JSON.parse(
        await call('invalid-plan', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [{ action: 'press', count: 21 }],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(sessions.plan).not.toHaveBeenCalled();
    });

    it('refuses a plan over MAX_PLAN_STEPS locally, naming the limit, and never proxies it', async () => {
      const result = JSON.parse(
        await call('over-cap-plan', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: Array.from({ length: 101 }, () => ({
            action: 'hover',
            target: { ref: 'e1_0' },
          })),
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('A plan accepts at most 100 steps; got 101');
      expect(sessions.plan).not.toHaveBeenCalled();
    });

    it('rejects malformed plan reports after a single dispatch without exposing their contents', async () => {
      sessions.plan.mockResolvedValue({ ok: true, completed: 'PRIVATE-REPORT', results: [] });
      const result = JSON.parse(
        await call('invalid-report', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('may have executed');
      expect(result.content[0].text).not.toContain('PRIVATE-REPORT');
      expect(sessions.plan).toHaveBeenCalledTimes(1);
    });

    it('rejects contradictory plan success after one call without structured output', async () => {
      sessions.plan.mockResolvedValue({
        ok: true,
        completed: 1,
        results: [],
        error: { code: 'REMOTE_FAILURE', message: 'PRIVATE-REPORT' },
      });
      const result = JSON.parse(
        await call('contradictory-report', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('may have executed');
      expect(result.content[0].text).not.toContain('PRIVATE-REPORT');
      expect(sessions.plan).toHaveBeenCalledTimes(1);
    });

    it('rejects successful plan that omits a requested step result', async () => {
      sessions.plan.mockImplementation(async (_sessionId, _pageId, actions) => {
        actions.pop();
        return {
          ok: true,
          completed: 1,
          results: [{ step: 0, ok: true, result: { secret: 'PRIVATE-REPORT' } }],
        };
      });
      const result = JSON.parse(
        await call('truncated-report', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [
            { action: 'press', key: 'Tab' },
            { action: 'press', key: 'Tab' },
          ],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('may have executed');
      expect(result.content[0].text).not.toContain('PRIVATE-REPORT');
      expect(sessions.plan).toHaveBeenCalledTimes(1);
    });

    it('rejects unsafe explicitly requested fill verification evidence', async () => {
      sessions.plan.mockResolvedValue({
        ok: true,
        completed: 1,
        results: [{ step: 0, ok: true, result: { verified: true, actual: 'PRIVATE-READBACK' } }],
      });
      const result = JSON.parse(
        await call('missing-verification', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [
            {
              action: 'fill',
              target: { ref: 'e1_0' },
              value: 'PRIVATE-WRITTEN',
              expectValue: 'PRIVATE-EXPECTED',
            },
          ],
        })
      ).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toContain('may have executed');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-WRITTEN');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-EXPECTED');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-READBACK');
      expect(sessions.plan).toHaveBeenCalledTimes(1);
    });

    it('executes a plan through the service client', async () => {
      const response = JSON.parse(
        await call('td5', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [{ action: 'click', target: { ref: 'e1_0' } }],
        })
      );
      expect(sessions.plan).toHaveBeenCalledWith('ses_1', 'pg_1', [
        { action: 'click', target: { ref: 'e1_0' } },
      ]);
      expect(textOf(response).ok).toBe(true);
    });

    it('rejects a plan call missing sessionId or pageId instead of proxying "undefined"', async () => {
      const response = JSON.parse(await call('td6', 'plan', { actions: [{ action: 'click' }] }));
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toMatch(/sessionId/);
      expect(sessions.plan).not.toHaveBeenCalled();
    });

    it('returns a self-contained snapshot payload usable as plan targets', async () => {
      const response = JSON.parse(
        await call('td7', 'snapshot', { sessionId: 'ses_1', pageId: 'pg_1' })
      );
      expect(sessions.snapshot).toHaveBeenCalledWith('ses_1', 'pg_1');
      const snapshot = textOf(response);
      expect(snapshot).toMatchObject({ url: 'https://example.com', mode: 'stable' });
      const ref = snapshot.fields[0].ref;

      const planResponse = JSON.parse(
        await call('td8', 'plan', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          actions: [{ action: 'click', target: { ref } }],
        })
      );
      expect(textOf(planResponse).ok).toBe(true);
    });

    it('rejects a snapshot call missing sessionId or pageId', async () => {
      const response = JSON.parse(await call('td9', 'snapshot', {}));
      expect(response.result.isError).toBe(true);
      expect(sessions.snapshot).not.toHaveBeenCalled();
    });

    it('rejects a plan call whose actions argument is missing or not an array, instead of returning an empty ok plan', async () => {
      for (const badActions of [undefined, 'fill login', { action: 'click' }]) {
        const response = JSON.parse(
          await call('td10', 'plan', {
            sessionId: 'ses_1',
            pageId: 'pg_1',
            actions: badActions,
          })
        );
        expect(response.result.isError).toBe(true);
        expect(response.result.content[0].text).toMatch(/actions/);
      }
      expect(sessions.plan).not.toHaveBeenCalled();
    });

    it('rejects close and cookies calls missing sessionId instead of proxying the string "undefined"', async () => {
      const closed = JSON.parse(await call('td11', 'close', {}));
      expect(closed.result.isError).toBe(true);
      expect(closed.result.content[0].text).toMatch(/sessionId/);

      const cookies = JSON.parse(await call('td12', 'cookies', {}));
      expect(cookies.result.isError).toBe(true);
      expect(cookies.result.content[0].text).toMatch(/sessionId/);

      expect(sessions.close).not.toHaveBeenCalled();
      expect(sessions.cookies).not.toHaveBeenCalled();
    });
  });

  describe('tools/list', () => {
    it('T10 M2: the scope tool reads status, runs a dry-run check, and stays out of the application profile', async () => {
      const status = {
        allowedHosts: ['a.example'],
        pathRules: [],
        identityBindings: [],
        expired: false,
        denials: {},
      };
      sessions.scopeStatus = vi.fn().mockResolvedValue(status);
      sessions.checkScope = vi
        .fn()
        .mockResolvedValue({ allowed: false, scope: 'SCOPE_HOST_DENIED' });
      const read = JSON.parse(await call('scope-status', 'scope', { sessionId: 'ses_1' })).result;
      expect(JSON.parse(read.content[0].text)).toEqual({ sessionId: 'ses_1', status });
      expect(sessions.scopeStatus).toHaveBeenCalledWith('ses_1');
      const check = JSON.parse(
        await call('scope-check', 'scope', {
          sessionId: 'ses_1',
          url: 'https://b.example/',
          method: 'POST',
        })
      ).result;
      expect(JSON.parse(check.content[0].text)).toEqual({
        sessionId: 'ses_1',
        check: { allowed: false, scope: 'SCOPE_HOST_DENIED' },
      });
      expect(sessions.checkScope).toHaveBeenCalledWith('ses_1', {
        url: 'https://b.example/',
        method: 'POST',
      });
      const methodOnly = JSON.parse(
        await call('scope-bad', 'scope', { sessionId: 'ses_1', method: 'POST' })
      ).result;
      expect(methodOnly.isError).toBe(true);
      const numericMethod = JSON.parse(
        await call('scope-num', 'scope', {
          sessionId: 'ses_1',
          url: 'https://b.example/',
          method: 123,
        })
      ).result;
      expect(numericMethod.isError).toBe(true);
      expect(sessions.checkScope).toHaveBeenCalledTimes(1);
      sessions.requestScopeBudget = vi.fn().mockResolvedValue(status);
      sessions.requestScopeAssets = vi.fn().mockResolvedValue(status);
      const change = { sessionId: 'ses_1', expectedRevision: 0 };
      await call('scope-budget', 'scope_change', { ...change, requestBudget: 9 });
      expect(sessions.requestScopeBudget).toHaveBeenCalledWith('ses_1', {
        expectedRevision: 0,
        requestBudget: 9,
      });
      const assetHosts = [{ host: 'cdn.test', class: 'asset' }];
      await call('scope-assets', 'scope_change', { ...change, assetHosts });
      expect(sessions.requestScopeAssets).toHaveBeenCalledWith('ses_1', {
        expectedRevision: 0,
        assetHosts,
      });
      for (const wrong of [change, { ...change, requestBudget: 9, assetHosts }])
        expect(JSON.parse(await call('scope-wrong', 'scope_change', wrong)).result.isError).toBe(
          true
        );
      server = buildMcpServer({ ...deps, sessionId: 'ses_1', mode: 'application' });
      const names = JSON.parse(await request('scope-app', 'tools/list')).result.tools.map(
        (tool: { name: string }) => tool.name
      );
      expect(names).not.toContain('scope');
      expect(names).not.toContain('scope_change');
      server = buildMcpServer({ ...deps, sessionId: 'ses_1', mode: 'bounty' });
      const bounty = JSON.parse(await request('scope-bounty', 'tools/list')).result.tools.map(
        (tool: { name: string }) => tool.name
      );
      expect(bounty).toContain('scope');
    });

    it('projects a fixed connection profile and rejects direct calls to omitted tools', async () => {
      sessions.autofill = vi.fn();
      server = buildMcpServer({ ...deps, sessionId: 'ses_1', mode: 'audit' });
      const listed = JSON.parse(await request('profile-list', 'tools/list')).result.tools;
      const names = listed.map((tool: { name: string }) => tool.name);
      expect(names).toContain('screenshot');
      expect(names).toContain('observe');
      expect(names).not.toContain('autofill');

      const direct = JSON.parse(
        await call('profile-direct', 'autofill', {
          pageId: 'pg_1',
          operationId: 'must-not-dispatch',
          fields: [{ match: { label: 'Name' }, value: 'private' }],
        })
      );
      expect(direct.error).toMatchObject({
        code: -32602,
        message: 'Unknown tool: autofill',
      });
      expect(sessions.autofill).not.toHaveBeenCalled();
    });

    it('keeps legacy connections on the full qa profile and application connections minimal', async () => {
      const legacyNames = JSON.parse(
        await request('legacy-profile', 'tools/list')
      ).result.tools.map((tool: { name: string }) => tool.name);
      expect(legacyNames).toContain('autofill');

      server = buildMcpServer({ ...deps, sessionId: 'ses_1', mode: 'application' });
      const applicationNames = JSON.parse(
        await request('application-profile', 'tools/list')
      ).result.tools.map((tool: { name: string }) => tool.name);
      expect(applicationNames).toEqual(['operation']);
    });

    it('should expose the ADR-009 high-level tool surface', async () => {
      const response = JSON.parse(await request('2', 'tools/list'));
      const names = response.result.tools.map((t: { name: string }) => t.name);

      expect(names).toContain('create');
      expect(names).toContain('close');
      expect(names).toContain('navigate');
      expect(names).toContain('observe');
      expect(names).toContain('act');
      expect(names).toContain('screenshot');
    });

    it('should expose pdf', async () => {
      const response = JSON.parse(await request('3c', 'tools/list'));
      const names = response.result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain('pdf');
    });

    it('should expose extract', async () => {
      const response = JSON.parse(await request('3b', 'tools/list'));
      const names = response.result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain('extract');
    });

    it('should not expose raw engine operations', async () => {
      const response = JSON.parse(await request('3', 'tools/list'));
      const names = response.result.tools.map((t: { name: string }) => t.name);

      // ADR-009: no evaluate, no init scripts, no routing, no selectors
      expect(names).not.toContain('evaluate');
      expect(names).not.toContain('route');
      expect(names.some((n: string) => /selector|xpath|mouse|keyboard/.test(n))).toBe(false);
    });

    it('should give every tool a description and an input schema', async () => {
      const response = JSON.parse(await request('4', 'tools/list'));

      for (const tool of response.result.tools) {
        expect(tool.description).toEqual(expect.any(String));
        expect(tool.inputSchema.type).toBe('object');
      }
    });

    it('should require element refs or bounded nearText, never selectors, on act', async () => {
      const response = JSON.parse(await request('5', 'tools/list'));
      const act = response.result.tools.find((t: { name: string }) => t.name === 'act');

      // TD-BROWSER-18 gap 6: the act target is a union — an observed ref
      // (frame-qualified grammar) or a bounded geometric nearText needle.
      // Assert the emitted schema carries both branches and never a
      // selector-shaped property.
      const target = act.inputSchema.properties.target;
      const targetJson = JSON.stringify(target);
      expect(targetJson).toContain('^(?:f\\\\d+_)?e\\\\d+_\\\\d+$');
      expect(targetJson).toContain('nearText');
      expect(targetJson).not.toMatch(/selector|xpath/i);
      expect(JSON.stringify(act.inputSchema)).not.toMatch(/xpath/i);
      // F6: the ONE deliberate exception - selectorVisible is a wait poll,
      // never a way to address an action target. Assert it stays confined
      // to the wait/condition properties.
      expect(
        act.inputSchema.properties.wait.anyOf.some(
          (variant: { properties: Record<string, unknown> }) =>
            variant.properties.selector !== undefined
        )
      ).toBe(true);
    });
  });

  describe('tools/call', () => {
    it('should create a session', async () => {
      const response = JSON.parse(await call('6', 'create', { tenantId: 'tenant_1' }));

      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant_1' })
      );
      expect(textOf(response).sessionId).toBe('ses_1');
      expect(response.result.isError).toBeFalsy();
    });

    it('should forward idleTimeoutMs on session create (Phase 3)', async () => {
      const response = JSON.parse(
        await call('6b', 'create', { tenantId: 'tenant_1', idleTimeoutMs: 3600000 })
      );
      expect(response.result.isError).toBeFalsy();
      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant_1', idleTimeoutMs: 3_600_000 })
      );
    });

    it('forwards allowServiceWorkers as a nested policy field (ADR-019)', async () => {
      const response = JSON.parse(
        await call('6c', 'create', { tenantId: 'tenant_1', allowServiceWorkers: true })
      );
      expect(response.result.isError).toBeFalsy();
      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant_1',
          policy: expect.objectContaining({ allowServiceWorkers: true }),
        })
      );
    });

    it('omits policy entirely when allowServiceWorkers is not passed (no default flip)', async () => {
      const response = JSON.parse(await call('6d', 'create', { tenantId: 'tenant_1' }));
      expect(response.result.isError).toBeFalsy();
      const createArgs = sessions.create.mock.calls.at(-1)?.[0];
      expect(createArgs.policy).toBeUndefined();
    });

    it('forwards the engagement scope as a nested policy field (T7 slice 2a)', async () => {
      const scope = {
        allowedHosts: ['app.testhost.example'],
        requestBudget: 50,
        identityBindings: [
          {
            header: 'x-test-identity',
            value: 'admin-session',
            allowedHosts: ['app.testhost.example'],
          },
        ],
      };
      const response = JSON.parse(await call('6e', 'create', { tenantId: 'tenant_1', scope }));
      expect(response.result.isError).toBeFalsy();
      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant_1',
          policy: expect.objectContaining({ scope }),
        })
      );
    });

    it('should navigate', async () => {
      const response = JSON.parse(
        await call('7', 'navigate', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          url: 'https://example.com',
        })
      );

      expect(sessions.navigate).toHaveBeenCalledWith('ses_1', 'pg_1', {
        url: 'https://example.com',
      });
      expect(textOf(response).status).toBe('success');
    });

    it.each(['blocked', 'timeout'] as const)(
      'marks a %s navigation result as an error without changing its wire shape',
      async (status) => {
        const result = {
          status,
          reason: status === 'blocked' ? 'egress_policy' : 'dns_timeout',
          url: 'https://failure.test/',
          redirectChain: [],
        };
        sessions.navigate.mockResolvedValueOnce(result);

        const response = JSON.parse(
          await call('7-failed', 'navigate', {
            sessionId: 'ses_1',
            pageId: 'pg_1',
            url: 'https://failure.test/',
          })
        ).result;

        expect(response.isError).toBe(true);
        expect(JSON.parse(response.content[0].text)).toEqual(result);
        expect(response.structuredContent).toEqual(result);
      }
    );

    it('projects a thrown navigation failure without arbitrary error details', async () => {
      sessions.navigate.mockRejectedValueOnce(
        Object.assign(new Error('private proxy URL https://secret.invalid/'), {
          code: 'INTERNAL',
          details: {
            reason: 'tls_refused',
            operationId: 'navigate-once',
            address: '10.0.0.1',
            url: 'https://secret.invalid/',
          },
        })
      );

      const response = JSON.parse(
        await call('7-error', 'navigate', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          url: 'https://failure.test/',
        })
      ).result;
      const expected = {
        error: {
          code: 'INTERNAL',
          message: 'Navigation failed: tls_refused',
          retryable: false,
          details: { reason: 'tls_refused', operationId: 'navigate-once' },
        },
      };

      expect(response.isError).toBe(true);
      expect(JSON.parse(response.content[0].text)).toEqual(expected);
      expect(response.structuredContent).toEqual(expected);
      expect(JSON.stringify(response)).not.toContain('secret');
      expect(JSON.stringify(response)).not.toContain('10.0.0.1');
    });

    it('carries the engagement-scope sub-code of a scope-refused navigation (T10 M2)', async () => {
      sessions.navigate.mockRejectedValueOnce(
        Object.assign(new Error('SCOPE_HOST_DENIED: host out.example is outside the scope'), {
          code: 'POLICY_DENIED',
          details: { reason: 'egress_policy', scope: 'SCOPE_HOST_DENIED', host: 'out.example' },
        })
      );
      const response = JSON.parse(
        await call('7-scope', 'navigate', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          url: 'https://out.example/',
        })
      ).result;
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toEqual({
        error: {
          code: 'POLICY_DENIED',
          message: 'Navigation failed: egress_policy (SCOPE_HOST_DENIED)',
          retryable: false,
          details: { reason: 'egress_policy', scope: 'SCOPE_HOST_DENIED' },
        },
      });
      expect(JSON.stringify(response)).not.toContain('out.example');
    });

    it('should observe and return the semantic observation', async () => {
      const response = JSON.parse(
        await call('8', 'observe', { sessionId: 'ses_1', pageId: 'pg_1' })
      );

      const observation = textOf(response);
      expect(observation.elements[0].ref).toBe('e1_0');
      expect(observation.untrustedContent).toBe(true);
    });

    it('should forward the include enrichments to observe', async () => {
      await call('8', 'observe', {
        sessionId: 'ses_1',
        pageId: 'pg_1',
        include: ['overlays'],
      });

      expect(sessions.observe).toHaveBeenCalledWith('ses_1', 'pg_1', {
        include: ['overlays'],
      });
    });

    it('should forward continueFrom to resume a truncated observation', async () => {
      await call('8b', 'observe', {
        sessionId: 'ses_1',
        pageId: 'pg_1',
        continueFrom: 40,
      });

      expect(sessions.observe).toHaveBeenCalledWith('ses_1', 'pg_1', {
        continueFrom: 40,
      });
    });

    it('should forward compact projection fields to observe', async () => {
      await call('8c', 'observe', {
        sessionId: 'ses_1',
        pageId: 'pg_1',
        roles: ['dialog', 'checkbox'],
        name: 'user-1',
        scopeRef: 'e1_5',
        limit: 20,
        includeFields: ['href'],
      });

      expect(sessions.observe).toHaveBeenCalledWith('ses_1', 'pg_1', {
        roles: ['dialog', 'checkbox'],
        name: 'user-1',
        scopeRef: 'e1_5',
        limit: 20,
        includeFields: ['href'],
      });
    });

    it('should act through a ref', async () => {
      const response = JSON.parse(
        await call('9', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'click',
          target: { ref: 'e1_0' },
        })
      );

      expect(sessions.executeAction).toHaveBeenCalledWith('ses_1', 'pg_1', {
        action: 'click',
        target: { ref: 'e1_0' },
      });
      expect(textOf(response).newRevision).toBe(2);
    });

    it('should forward the wait action condition', async () => {
      const response = JSON.parse(
        await call('9w', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'wait',
          condition: { until: 'networkidle', timeoutMs: 5000 },
        })
      );
      expect(response.result.isError).toBeUndefined();
      expect(sessions.executeAction).toHaveBeenCalledWith('ses_1', 'pg_1', {
        action: 'wait',
        condition: { until: 'networkidle', timeoutMs: 5000 },
      });
    });

    it('should accept untargeted Phase-1 actions without a ref', async () => {
      for (const action of ['goBack', 'goForward', 'reload']) {
        const response = JSON.parse(
          await call(`9u-${action}`, 'act', {
            sessionId: 'ses_1',
            pageId: 'pg_1',
            action,
          })
        );
        expect(response.result.isError).toBeUndefined();
        expect(sessions.executeAction).toHaveBeenLastCalledWith('ses_1', 'pg_1', { action });
      }
    });

    it('forwards untargeted press and consent fields', async () => {
      const response = JSON.parse(
        await call('press-consent', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'press',
          key: 'Enter',
          approvalToken: 'operator-token',
          expectedRevision: 1,
        })
      );
      expect(response.result.isError).toBeUndefined();
      expect(sessions.executeAction).toHaveBeenLastCalledWith('ses_1', 'pg_1', {
        action: 'press',
        key: 'Enter',
        approvalToken: 'operator-token',
        expectedRevision: 1,
      });
    });

    it('should still require a ref for targeted Phase-1 actions', async () => {
      const response = JSON.parse(
        await call('9t', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'hover',
        })
      );
      expect(response.result.isError).toBe(true);
      expect(sessions.executeAction).not.toHaveBeenCalled();
    });

    it('should extract through the tool', async () => {
      const response = JSON.parse(
        await call('10b', 'extract', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          format: 'markdown',
          maxBytes: 65536,
        })
      );

      expect(sessions.extract).toHaveBeenCalledWith('ses_1', 'pg_1', {
        format: 'markdown',
        maxBytes: 65536,
      });
      const extracted = textOf(response);
      expect(extracted.data.markdown).toBe('# Report');
      expect(extracted.evidence[0].hash).toBe('abc12345');
    });

    it('should forward schema extraction and reject a missing schema', async () => {
      const ok = JSON.parse(
        await call('ex-s1', 'extract', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          format: 'schema',
          schema: { properties: { price: { type: 'string' } } },
        })
      );
      expect(ok.result.isError).toBeUndefined();
      expect(sessions.extract).toHaveBeenCalledWith('ses_1', 'pg_1', {
        format: 'schema',
        schema: { properties: { price: { type: 'string' } } },
      });

      // The tool does not itself require schema (the service's 400 is the
      // single source of truth) - it forwards faithfully.
      const forwarded = JSON.parse(
        await call('ex-s2', 'extract', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          format: 'schema',
        })
      );
      expect(forwarded.result.isError).toBeUndefined();
      expect(sessions.extract).toHaveBeenCalledWith('ses_1', 'pg_1', {
        format: 'schema',
      });
    });

    it('should forward records extraction with its selectors (TD-BROWSER-12)', async () => {
      const records = {
        container: 'li.card',
        fields: { title: 'h2', company: '.co' },
        limit: 25,
      };
      const response = JSON.parse(
        await call('ex-r1', 'extract', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          format: 'records',
          records,
        })
      );

      expect(response.result.isError).toBeUndefined();
      expect(sessions.extract).toHaveBeenCalledWith('ses_1', 'pg_1', {
        format: 'records',
        records,
      });
    });

    it('should reject an unknown extract format', async () => {
      const response = JSON.parse(
        await call('10c', 'extract', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          format: 'yaml',
        })
      );

      expect(response.result.isError).toBe(true);
      expect(JSON.stringify(response.result.content)).toContain('format');
    });

    it('should capture a PDF through the tool', async () => {
      const response = JSON.parse(
        await call('10d', 'pdf', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          printBackground: true,
        })
      );

      expect(sessions.pdf).toHaveBeenCalledWith('ses_1', 'pg_1', { printBackground: true });
      expect(textOf(response).artifactId).toBe('pdf_1');
    });

    it('should capture a screenshot', async () => {
      const response = JSON.parse(
        await call('10', 'screenshot', { sessionId: 'ses_1', pageId: 'pg_1' })
      );

      expect(textOf(response).artifactId).toBe('art_1');
    });

    describe('html', () => {
      it('returns inline decoded HTML with the untrusted-content warning', async () => {
        const response = JSON.parse(
          await call('html-1', 'html', { sessionId: 'ses_1', pageId: 'pg_1', inline: true })
        );
        const result = textOf(response);

        expect(sessions.html).toHaveBeenCalledWith('ses_1', 'pg_1');
        expect(sessions.artifact).not.toHaveBeenCalled();
        expect(result.html).toContain('form values');
        expect(result.truncated).toBe(false);
        expect(result.sizeBytes).toBe(37);
        expect(result.artifactId).toBe('html_1');
        expect(result.untrustedContent).toBe(true);
        expect(result.warning).toContain('NOT secret-redacted');
      });

      it('truncates to maxBytes with an explicit note', async () => {
        const response = JSON.parse(
          await call('html-2', 'html', { sessionId: 'ses_1', pageId: 'pg_1', maxBytes: 5 })
        );
        const result = textOf(response);

        expect(result.html).toHaveLength(5);
        expect(result.truncated).toBe(true);
        expect(result.warning).toContain('NOT secret-redacted');
      });

      it('maxBytes bounds the returned UTF-8 even when the cut tears a multibyte character', async () => {
        // "a" + "€" (3 bytes) + "😀" (4 bytes) + "b": cuts at 2, 3, 5, 6 and 7 land inside a character.
        const page = 'a€😀b';
        sessions.html.mockResolvedValue({
          artifactId: 'html_mb',
          type: 'html',
          contentType: 'text/html; charset=utf-8',
          sizeBytes: Buffer.byteLength(page),
          inline: { contentBase64: Buffer.from(page).toString('base64') },
        });
        const expected: Record<number, string> = {
          1: 'a',
          2: 'a',
          3: 'a',
          4: 'a€',
          5: 'a€',
          6: 'a€',
          7: 'a€',
          8: 'a€😀',
          9: 'a€😀b',
        };
        for (const [maxBytes, html] of Object.entries(expected)) {
          const result = textOf(
            JSON.parse(
              await call(`html-mb-${maxBytes}`, 'html', {
                sessionId: 'ses_1',
                pageId: 'pg_1',
                maxBytes: Number(maxBytes),
              })
            )
          );
          expect(result.html).toBe(html);
          expect(Buffer.byteLength(result.html)).toBeLessThanOrEqual(Number(maxBytes));
          expect(result.html).not.toContain('\uFFFD');
          expect(result.truncated).toBe(Number(maxBytes) < 9);
        }
      });

      it('falls back to the artifact surface when the export is not inlined', async () => {
        sessions.html.mockResolvedValueOnce({
          artifactId: 'html_2',
          type: 'html',
          contentType: 'text/html; charset=utf-8',
          sizeBytes: 999999,
        });

        const response = JSON.parse(
          await call('html-3', 'html', { sessionId: 'ses_1', pageId: 'pg_1', inline: true })
        );
        const result = textOf(response);

        expect(sessions.artifact).toHaveBeenCalledWith('ses_1', 'html_2');
        expect(result.html).toContain('stored bytes');
        expect(result.truncated).toBe(false);
      });
    });

    it('should close a session', async () => {
      await call('11', 'close', { sessionId: 'ses_1' });

      expect(sessions.close).toHaveBeenCalledWith('ses_1');
    });
  });

  describe('safety', () => {
    it('should reject a selector-shaped target without calling the API', async () => {
      const response = JSON.parse(
        await call('12', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'click',
          target: { ref: 'button.submit' },
        })
      );

      expect(sessions.executeAction).not.toHaveBeenCalled();
      expect(response.result.isError).toBe(true);
      expect(JSON.stringify(response.result.content)).toContain('e<revision>_<ordinal>');
    });

    it('should surface STALE_TARGET as an error result, not a crash', async () => {
      sessions.executeAction.mockRejectedValue(
        Object.assign(new Error('STALE_TARGET: reference is stale'), {
          name: 'AgentBrowserError',
          code: 'STALE_TARGET',
          retryable: true,
        })
      );

      const response = JSON.parse(
        await call('13', 'act', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          action: 'click',
          target: { ref: 'e1_0' },
        })
      );

      expect(response.result.isError).toBe(true);
      expect(JSON.stringify(response.result.content)).toContain('STALE_TARGET');
      expect(JSON.stringify(response.result.content)).toContain('observe');
    });

    it('should mark observations as untrusted content', async () => {
      const response = JSON.parse(
        await call('14', 'observe', { sessionId: 'ses_1', pageId: 'pg_1' })
      );

      // The observation body itself carries untrustedContent, and the wrapper
      // tells the agent how to treat it.
      expect(JSON.stringify(response.result.content).toLowerCase()).toContain('untrusted');
    });

    it('should reject a non-http(s) navigation target', async () => {
      const response = JSON.parse(
        await call('15', 'navigate', {
          sessionId: 'ses_1',
          pageId: 'pg_1',
          url: 'file:///etc/passwd',
        })
      );

      expect(sessions.navigate).not.toHaveBeenCalled();
      expect(response.result.isError).toBe(true);
      expect(JSON.stringify(response.result.content)).toContain('file:');
    });
  });

  describe('JSON-RPC layer', () => {
    it('should answer notifications with null', async () => {
      const response = await server.handle(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
      );
      expect(response).toBeNull();
    });

    it('should answer ping', async () => {
      const response = JSON.parse(await request('16', 'ping'));
      expect(response.result).toEqual({});
    });

    it('should return method-not-found for unknown methods', async () => {
      const response = JSON.parse(await request('17', 'resources/list'));
      expect(response.error.code).toBe(-32601);
    });

    it('should return invalid-params for an unknown tool', async () => {
      const response = JSON.parse(await call('18', 'teleport', {}));
      expect(response.error.code).toBe(-32602);
    });

    it('should reject malformed JSON input', async () => {
      const response = JSON.parse(await server.handle('{not json'));
      expect(response.error.code).toBe(-32700);
    });

    it('should echo the request id in responses', async () => {
      const response = JSON.parse(await request('abc-123', 'ping'));
      expect(response.id).toBe('abc-123');
    });
  });
});

describe('structural SDK mirror (ADR-015)', () => {
  it('the real SDK client satisfies the McpClient slice', async () => {
    // Compile-time enforcement lives in src/contracts.ts via
    // `pnpm -r type-check` (vitest does not type-check). This companion
    // constructs the real client as the mirror.
    const { AgentBrowserClient } = await import('@agentbrowser/sdk-typescript');
    const real: McpClient = new AgentBrowserClient({ baseUrl: 'http://127.0.0.1:1' });
    for (const member of ['create', 'autofill', 'plan', 'navigate', 'observe'] as const) {
      expect(typeof real.sessions[member]).toBe('function');
    }
  });
});
