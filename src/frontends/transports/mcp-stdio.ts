// MCP over stdio (§9.1): one client, one session, for local agent hosts. Enabled when DCM_HTTP_PORT is
// unset. stdout carries only protocol frames; logs go to stderr.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Gate } from '../../api/common.js';
import type { AccessTransport, FrontendHost, RunningTransport, Session, ToolResult } from '../../api/frontend.js';
import { ALL_GATES, parseCeiling } from '../../core/arm.js';

export interface StdioConfig {
  ceiling: ReadonlySet<Gate>;
}

/** The MCP content for a ToolResult: the text first, then images; structuredContent alongside. */
export function toMcpResult(r: ToolResult): {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
} {
  const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [{ type: 'text', text: r.text }];
  for (const img of r.images ?? []) content.push({ type: 'image', data: Buffer.from(img.data).toString('base64'), mimeType: img.mimeType });
  return {
    content,
    ...(r.structured ? { structuredContent: r.structured } : {}),
    ...(r.isError ? { isError: true } : {}),
  };
}

export const mcpStdio: AccessTransport<StdioConfig> = {
  id: 'mcp-stdio',
  apiVersion: 1,
  kind: 'transport',
  parseConfig(env) {
    if (env.DCM_HTTP_PORT) return null;
    return { ceiling: parseCeiling(env.DCM_STDIO_ARM, ALL_GATES, 'DCM_STDIO_ARM') };
  },
  async start(config, host: FrontendHost): Promise<RunningTransport> {
    // The low-level Server: tools are described by our own JSON Schemas, not by zod.
    const server = new Server(host.serverInfo, { capabilities: { tools: {}, prompts: {} } });
    let session: Session | null = null;
    const ensure = (): Session => {
      if (!session) {
        const client = server.getClientVersion();
        session = host.router.openSession({
          transport: 'mcp-stdio', ceiling: config.ceiling,
          ...(client ? { client: `${client.name} ${client.version}` } : {}),
        });
      }
      return session;
    };
    server.oninitialized = () => { ensure(); };

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: host.router.listTools(ensure()).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: 'object'; [k: string]: unknown },
        annotations: { readOnlyHint: t.readOnly, destructiveHint: t.destructive },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const r = await host.router.callTool(ensure(), req.params.name, req.params.arguments ?? {}, extra.signal);
      return toMcpResult(r);
    });
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [...host.router.listPrompts(ensure())] }));
    server.setRequestHandler(GetPromptRequestSchema, async (req) => {
      const p = host.router.getPrompt(ensure(), req.params.name, req.params.arguments ?? {});
      return { ...(p.description ? { description: p.description } : {}), messages: [...p.messages] };
    });

    let resolveEnded!: () => void;
    const ended = new Promise<void>((r) => { resolveEnded = r; });
    const transport = new StdioServerTransport(process.stdin, process.stdout);
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      session?.close();
      session = null;
      resolveEnded();
    };
    server.onclose = finish;
    // The SDK transport does not notice stdin ending by itself.
    const onEnd = () => { void server.close().finally(finish); };
    process.stdin.once('end', onEnd);
    await server.connect(transport);
    return {
      describe: 'MCP on stdio',
      ended,
      async close() {
        process.stdin.off('end', onEnd);
        await server.close().catch(() => {});
        finish();
      },
    };
  },
};
