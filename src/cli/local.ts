// `tools` and `call --local` (§9.1, §11.2): no server, one process, one session.
import type { ToolResult } from '../api/frontend.js';
import { ALL_GATES, parseCeiling } from '../core/arm.js';
import { err, formatError, toControlError } from '../core/errors.js';
import type { ToolRouterImpl } from '../core/tool-router.js';

export interface ToolsInput {
  router: ToolRouterImpl;
  env: NodeJS.ProcessEnv;
  json: boolean;
  out: (line: string) => void;
}

/** Lists the tools this configuration exposes, per transport ceiling; for `cli`, those `call --local` runs. */
export function runTools(input: ToolsInput): number {
  const { router, env, out } = input;
  const ceilings = [
    { transport: 'mcp-stdio', ceiling: parseCeiling(env.DCM_STDIO_ARM, ALL_GATES, 'DCM_STDIO_ARM') },
    { transport: 'cli', ceiling: parseCeiling(env.DCM_CLI_ARM, ALL_GATES, 'DCM_CLI_ARM') },
    ...(env.DCM_HTTP_PORT ? [{ transport: 'mcp-http', ceiling: parseCeiling(env.DCM_HTTP_ARM, [], 'DCM_HTTP_ARM') }] : []),
  ];
  const report = ceilings.map(({ transport, ceiling }) => {
    const s = router.openSession({ transport, ceiling });
    try {
      const tools = router.listTools(s).filter((t) => transport !== 'cli' || router.tool(t.name)?.stateless);
      return { transport, ceiling: [...ceiling], tools };
    } finally {
      s.close();
    }
  });
  if (input.json) {
    out(JSON.stringify(report, null, 2));
    return 0;
  }
  for (const r of report) {
    out(`${r.transport} (ceiling: ${r.ceiling.length ? r.ceiling.join(', ') : 'none'}):`);
    for (const t of r.tools) out(`  ${t.name}${t.readOnly ? '' : ' [acts]'} — ${t.description.split('. ')[0]!.replace(/\.$/, '')}`);
  }
  return 0;
}

export interface CallInput {
  router: ToolRouterImpl;
  env: NodeJS.ProcessEnv;
  tool: string;
  args: string | undefined;
  json: boolean;
  out: (line: string) => void;
  /** Writes the images of the result; returns the paths written. */
  writeImages?: (result: ToolResult) => Promise<string[]>;
}

/** Runs one stateless tool in this process. Exit code 0 or 1. */
export async function runCallLocal(input: CallInput): Promise<number> {
  const { router, env, out } = input;
  let result: ToolResult;
  const session = router.openSession({ transport: 'cli', ceiling: parseCeiling(env.DCM_CLI_ARM, ALL_GATES, 'DCM_CLI_ARM') });
  try {
    const def = router.tool(input.tool);
    if (def && !def.stateless) {
      throw err('INVALID_ARGUMENT', `${input.tool} needs state from earlier calls or leaves state behind, so it needs a running server`, { cause: 'needs_server', input: 'not_sent' });
    }
    let args: unknown = {};
    if (input.args !== undefined) {
      try { args = JSON.parse(input.args); } catch (e) {
        throw err('INVALID_ARGUMENT', `the arguments are not JSON: ${(e as Error).message}`, { cause: 'invalid_type', input: 'not_sent' });
      }
    }
    result = await router.callTool(session, input.tool, args, AbortSignal.timeout(10 * 60_000));
  } catch (e) {
    const body = toControlError(e).body;
    result = { text: formatError(body), structured: { error: body }, isError: true };
  } finally {
    await session.close();
  }
  if (input.json) out(JSON.stringify(result.structured ?? {}, null, 2));
  else out(result.text);
  if (result.images?.length && input.writeImages) {
    // With --json, stdout is the JSON document and nothing else.
    const note = input.json ? (line: string) => process.stderr.write(line + '\n') : out;
    for (const p of await input.writeImages(result)) note(`wrote ${p}`);
  }
  return result.isError ? 1 : 0;
}
