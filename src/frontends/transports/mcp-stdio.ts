// MCP over stdio (§9.1): one client, one session, for local agent hosts. Enabled when DCM_HTTP_PORT is
// unset. stdout carries only protocol frames; logs go to stderr.
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Gate } from '../../api/common.js';
import type { AccessTransport, FrontendHost, RunningTransport, Session } from '../../api/frontend.js';
import { ALL_GATES, parseCeiling } from '../../core/arm.js';
import { clientName, createMcpServer } from './mcp-common.js';

export { toMcpResult } from './mcp-common.js';

export interface StdioConfig {
  ceiling: ReadonlySet<Gate>;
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
    let session: Session | null = null;
    const ensure = (srv: Server): Session => {
      if (!session) {
        const client = clientName(srv);
        session = host.router.openSession({ transport: 'mcp-stdio', ceiling: config.ceiling, ...(client ? { client } : {}) });
      }
      return session;
    };
    const server = createMcpServer(host, ensure);
    server.oninitialized = () => { ensure(server); };

    let resolveEnded!: () => void;
    const ended = new Promise<void>((r) => { resolveEnded = r; });
    const transport = new StdioServerTransport(process.stdin, process.stdout);
    let closed: Promise<void> | null = null;
    const finish = (): Promise<void> => {
      if (closed) return closed;
      closed = session?.close() ?? Promise.resolve();
      session = null;
      resolveEnded();
      return closed;
    };
    server.onclose = () => { void finish(); };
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
        await finish();
      },
    };
  },
};
