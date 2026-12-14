// What every MCP transport shares: one low-level Server object bound to the router for one Session.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { FrontendHost, Session, ToolResult } from '../../api/frontend.js';
import { toControlError } from '../../core/errors.js';

type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** The MCP content for a ToolResult: the text first, then images; structuredContent alongside. */
export function toMcpResult(r: ToolResult): { content: McpContent[]; structuredContent?: Record<string, unknown>; isError?: boolean } {
  const content: McpContent[] = [{ type: 'text', text: r.text }];
  for (const img of r.images ?? []) content.push({ type: 'image', data: Buffer.from(img.data).toString('base64'), mimeType: img.mimeType });
  return {
    content,
    ...(r.structured ? { structuredContent: r.structured } : {}),
    ...(r.isError ? { isError: true } : {}),
  };
}

/**
 * A Server with the tool and prompt handlers. `session()` opens (or returns) the router session the
 * requests belong to; the low-level Server is used because tools carry our own JSON Schemas.
 */
export function createMcpServer(host: FrontendHost, session: (server: Server) => Session): Server {
  const server = new Server(host.serverInfo, { capabilities: { tools: {}, prompts: {} } });
  const s = () => session(server);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: host.router.listTools(s()).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as { type: 'object'; [k: string]: unknown },
      annotations: { readOnlyHint: t.readOnly, destructiveHint: t.destructive },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const r = await host.router.callTool(s(), req.params.name, req.params.arguments ?? {}, extra.signal);
    return toMcpResult(r);
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [...host.router.listPrompts(s())] }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    try {
      const p = host.router.getPrompt(s(), req.params.name, req.params.arguments ?? {});
      return { ...(p.description ? { description: p.description } : {}), messages: [...p.messages] };
    } catch (e) {
      // An unknown prompt is a protocol error; its message is the situation, never a stack.
      throw new Error(toControlError(e, host.redactor).body.situation);
    }
  });
  return server;
}

/** "Claude Code 1.2.3" from the initialize request, when the client named itself. */
export function clientName(server: Server): string | undefined {
  const c = server.getClientVersion();
  return c ? `${c.name} ${c.version}` : undefined;
}
