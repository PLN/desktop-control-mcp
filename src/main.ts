#!/usr/bin/env node
// Entry point (§11.2): serve (default), tools, check [--probe], call --local <tool> [json].
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { ToolResult } from './api/frontend.js';
import { runCheck } from './cli/check.js';
import { runCallLocal, runTools } from './cli/local.js';
import { buildCore, createServer, SERVER_NAME, SERVER_VERSION } from './compose.js';
import { ConfigError } from './core/errors.js';

const USAGE = `Usage: ${SERVER_NAME} [command]

Commands:
  serve                       Run the server on the configured transport (default)
  tools [--json]              List the tools this configuration exposes, per transport ceiling
  check [--probe]             Validate the registry and print the target table; --probe adds the
                              passive probe of each target (no login, no stream, no input)
  call --local <tool> [json]  Run one stateless tool in this process [--json] [--out <file>]

Configuration comes from the environment: DCM_TARGETS_FILE or DCM_TARGETS, DCM_STDIO_ARM, DCM_CLI_ARM,
DCM_LOG_LEVEL, DCM_LOG_FORMAT, DCM_TOOL_TIMEOUT_MS, DCM_MAX_FRAMEBUFFER_PIXELS, DCM_PACKS.`;

const out = (line: string) => process.stdout.write(line + '\n');

async function serve(): Promise<number> {
  const server = await createServer();
  let stopping = false;
  const stop = async (why: string) => {
    if (stopping) return;
    stopping = true;
    server.core.log.info('shutting down', { reason: why });
    await server.close();
  };
  process.once('SIGTERM', () => { void stop('SIGTERM').then(() => process.exit(0)); });
  process.once('SIGINT', () => { void stop('SIGINT').then(() => process.exit(0)); });
  await server.ended;
  await stop('transport ended');
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      probe: { type: 'boolean' },
      json: { type: 'boolean' },
      local: { type: 'boolean' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) { out(USAGE); return 0; }
  if (values.version) { out(`${SERVER_NAME} ${SERVER_VERSION}`); return 0; }
  const [command = 'serve', ...rest] = positionals;
  switch (command) {
    case 'serve':
      return serve();
    case 'tools': {
      const core = buildCore();
      return runTools({ router: core.router, env: process.env, json: values.json ?? false, out });
    }
    case 'check': {
      const core = buildCore();
      try {
        return await runCheck({ registry: core.registry, runtimes: core.runtimes, probe: values.probe ?? false, out });
      } finally {
        await core.shutdown();
      }
    }
    case 'call': {
      if (!values.local) {
        throw new ConfigError('call: talking to a running server needs the mcp-http transport, which is not part of this build yet; use call --local for a stateless tool');
      }
      const [tool, args] = rest;
      if (!tool) throw new ConfigError('call --local: name a tool (desktop-control-mcp tools lists them)');
      const core = buildCore();
      const outFile = values.out;
      try {
        return await runCallLocal({
          router: core.router, env: process.env, tool, args, json: values.json ?? false, out,
          writeImages: async (r: ToolResult) => {
            if (!outFile || !r.images?.length) return [];
            const written: string[] = [];
            for (const [i, img] of r.images.entries()) {
              const path = i === 0 ? outFile : outFile.replace(/(\.[a-z]+)?$/i, `-${i}$1`);
              await writeFile(path, img.data);
              written.push(path);
            }
            return written;
          },
        });
      } finally {
        await core.shutdown();
      }
    }
    case 'pin':
    case 'pair':
      throw new ConfigError(`${command}: not available in this build (no backend with TLS pinning or pairing yet)`);
    default:
      throw new ConfigError(`unknown command "${command}"\n${USAGE}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e: unknown) => {
    if (e instanceof ConfigError || (e as { code?: string })?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      process.stderr.write(`${SERVER_NAME}: ${(e as Error).message}\n`);
    } else {
      process.stderr.write(`${SERVER_NAME}: unexpected error: ${(e as Error)?.stack ?? String(e)}\n`);
    }
    process.exitCode = 1;
  },
);
