import { describe, expect, it, vi } from 'vitest';
import { buildMcpServer, buildTools, type McpClient } from './mcp-server.js';

const stored = {
  artifactId: 'art_1',
  type: 'download' as const,
  contentType: 'application/pdf',
  sizeBytes: 9,
  filename: 'invoice.pdf',
  scan: 'clean' as const,
  url: 'https://signed.example/secret',
};
const session = { sessionId: 'ses_1', pageId: 'pg_1' };
const setup = () => {
  const sessions = {
    create: vi.fn().mockResolvedValue({ sessionId: 'ses_1' }),
    createPage: vi.fn().mockResolvedValue({ pageId: 'pg_1' }),
    download: vi.fn().mockResolvedValue(stored),
    collectDownload: vi.fn().mockResolvedValue(stored),
  };
  const tools = buildTools({ sessions } as unknown as McpClient);
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(args);
  };
  return { sessions, tools, call };
};

describe('MCP downloads', () => {
  it('turns downloads on only when asked, and keeps the other policy settings', async () => {
    const { sessions, call } = setup();
    await call('session_create', { tenantId: 't' });
    expect(sessions.create).toHaveBeenLastCalledWith({ tenantId: 't' });
    await call('session_create', {
      tenantId: 't',
      allowServiceWorkers: false,
      allowDownloads: true,
      maxDownloadBytes: 1000,
    });
    expect(sessions.create).toHaveBeenLastCalledWith({
      tenantId: 't',
      policy: { allowServiceWorkers: false, allowDownloads: true, maxDownloadBytes: 1000 },
    });
  });

  it('downloads a URL and returns what the file is, not its bytes or signed URL', async () => {
    const { sessions, call } = setup();
    const url = 'https://example.com/invoice.pdf';
    const { url: _signed, ...receipt } = stored;
    expect(await call('download', { ...session, url, filename: 'invoice.pdf' })).toEqual({
      ...receipt,
      untrustedContent: true,
    });
    expect(sessions.download).toHaveBeenCalledWith('ses_1', 'pg_1', {
      url,
      filename: 'invoice.pdf',
    });
  });

  it('collects a file the page downloaded', async () => {
    const { sessions, call } = setup();
    expect(await call('download_collect', { ...session, downloadId: 'dl_1' })).toMatchObject({
      artifactId: 'art_1',
      filename: 'invoice.pdf',
      scan: 'clean',
      untrustedContent: true,
    });
    expect(sessions.collectDownload).toHaveBeenCalledWith('ses_1', 'pg_1', 'dl_1', {});
  });

  it('passes on the folder to save into and says where the file is', async () => {
    const { sessions, call } = setup();
    sessions.collectDownload.mockResolvedValue({ ...stored, savedPath: '/inbox/invoice.pdf' });
    const saveTo = '/inbox';
    expect(
      await call('download_collect', { ...session, downloadId: 'dl_1', saveTo })
    ).toMatchObject({ savedPath: '/inbox/invoice.pdf' });
    expect(sessions.collectDownload).toHaveBeenCalledWith('ses_1', 'pg_1', 'dl_1', { saveTo });
    await call('download', { ...session, url: 'https://example.com/a', saveTo });
    expect(sessions.download).toHaveBeenCalledWith('ses_1', 'pg_1', {
      url: 'https://example.com/a',
      saveTo,
    });
    await expect(
      call('download', { ...session, url: 'https://a.example', saveTo: 1 })
    ).rejects.toThrow('saveTo');
  });

  it('tells the agent the rule, the remedy and whether retrying helps', async () => {
    const download = vi.fn().mockRejectedValue(
      Object.assign(new Error('POLICY_DENIED: blocked'), {
        code: 'POLICY_DENIED',
        retryable: false,
        details: { rule: 'blockLoopback', hostname: 'private.example' },
      })
    );
    const server = buildMcpServer({
      createClient: () => ({ sessions: { download } }) as unknown as McpClient,
    });
    const send = async (id: number, method: string, params: object) =>
      JSON.parse(
        (await server.handle(JSON.stringify({ jsonrpc: '2.0', id, method, params }))) ?? ''
      ).result;
    await send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const call = { name: 'download', arguments: { ...session, url: 'http://localhost/' } };
    const { content, structuredContent } = await send(2, 'tools/call', call);
    expect(structuredContent.error).toMatchObject({
      retryable: false,
      details: { rule: 'blockLoopback', remedy: expect.stringContaining('request.loopback') },
    });
    expect(content[0].text).toContain('Retrying does not help');
    expect(JSON.stringify([content, structuredContent])).not.toContain('private.example');
    await server.close();
  });

  it('still names the stored file when it cannot be saved locally', async () => {
    const collectDownload = vi.fn().mockResolvedValue(stored);
    const artifact = vi.fn().mockRejectedValue(new Error('disk full'));
    const tools = buildTools(
      { sessions: { collectDownload, artifact } } as unknown as McpClient,
      undefined,
      '/private/cache'
    );
    const tool = tools.find(({ name }) => name === 'download_collect');
    expect(await tool?.handler({ ...session, downloadId: 'dl_1' })).toMatchObject({
      artifactId: 'art_1',
      filename: 'invoice.pdf',
      warnings: [expect.stringContaining('disk full')],
    });
  });

  it('refuses missing or wrong arguments before calling the service', async () => {
    const { sessions, call } = setup();
    await expect(call('download', session)).rejects.toThrow('url is required');
    await expect(call('download', { ...session, url: 'x', filename: 1 })).rejects.toThrow(
      'filename must be'
    );
    await expect(call('download_collect', session)).rejects.toThrow('downloadId is required');
    expect(sessions.download).not.toHaveBeenCalled();
    expect(sessions.collectDownload).not.toHaveBeenCalled();
  });

  it('marks both tools as more than a read', () => {
    const { tools } = setup();
    for (const name of ['download', 'download_collect'])
      expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false,
      });
  });

  it('is not offered to a delegated agent, whom the service would refuse', async () => {
    const names = async (sessionId?: string) => {
      const client = { sessions: {} } as unknown as McpClient;
      const server = buildMcpServer({
        createClient: () => client,
        ...(sessionId ? { sessionId } : {}),
      });
      const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      const { result } = JSON.parse((await server.handle(JSON.stringify(list))) ?? '');
      return result.tools.map(({ name }: { name: string }) => name);
    };
    const both = ['download', 'download_collect'];
    expect(await names()).toEqual(expect.arrayContaining(both));
    for (const name of both) expect(await names('ses_1')).not.toContain(name);
  });
});
