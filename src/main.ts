#!/usr/bin/env node
// Entry point (§11.2): serve (default), tools, check [--probe], call <tool> [json], call --local <tool> [json].
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { runCallHttp } from './cli/call.js';
import { runCheck } from './cli/check.js';
import { runCallLocal, runTools } from './cli/local.js';
import { runPin } from './cli/pin.js';
import { buildCore, builtinBackends, createServer, openCore, SERVER_NAME, SERVER_VERSION } from './compose.js';
import { resolveBearer } from './core/bearer.js';
import { ConfigError } from './core/errors.js';
import { ProcessRedactor } from './core/redact.js';

const USAGE = `Usage: ${SERVER_NAME} [command]

Commands:
  serve                       Run the server on the configured transport (default)
  tools [--json]              List the tools this configuration exposes, per transport ceiling
  check [--probe]             Validate the registry and print the target table; --probe adds the
                              passive probe of each target (no login, no stream, no input)
  call <tool> [json]          Call a tool on a running HTTP server (--url or DCM_URL; the bearer from
                              DCM_HTTP_BEARER_FILE, the credential dcm-http-bearer or DCM_HTTP_BEARER)
                              [--session <file>] [--json] [--out <file>]
  call --local <tool> [json]  Run one stateless tool in this process [--json] [--out <file>]
  pin <target>                Fetch the certificate the target presents (unchecked), print its
                              fingerprint, subject and validity, and write it to the target's certFile

Configuration comes from the environment: DCM_TARGETS_FILE or DCM_TARGETS, DCM_STDIO_ARM, DCM_CLI_ARM,
DCM_HTTP_PORT, DCM_HTTP_HOST, DCM_HTTP_ARM, DCM_HTTP_ALLOWED_ORIGINS, DCM_HTTP_MAX_SESSIONS,
DCM_HTTP_TLS_CERT_FILE, DCM_HTTP_TLS_KEY_FILE, DCM_OCR_ENGINE, DCM_OCR_LANGS, DCM_OCR_TIMEOUT_MS,
DCM_OCR_MAX_PIXELS, DCM_OCR_TESSERACT_BIN, DCM_LOG_LEVEL, DCM_LOG_FORMAT, DCM_TOOL_TIMEOUT_MS,
DCM_MAX_FRAMEBUFFER_PIXELS, DCM_PACKS.`;

/** Writes images to --out; a second image goes to <name>-1.<ext>, and so on. */
function imageWriter(outFile: string | undefined) {
  return async (images: readonly { data: Uint8Array }[]): Promise<string[]> => {
    if (!outFile || !images.length) return [];
    const written: string[] = [];
    for (const [i, img] of images.entries()) {
      const path = i === 0 ? outFile : outFile.replace(/(\.[a-z]+)?$/i, `-${i}$1`);
      await writeFile(path, img.data);
      written.push(path);
    }
    return written;
  };
}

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
      url: { type: 'string' },
      session: { type: 'string' },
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
      const core = await openCore();
      try {
        return runTools({ router: core.router, env: process.env, json: values.json ?? false, out });
      } finally {
        await core.shutdown();
      }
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
      const [tool, args] = rest;
      if (!values.local) {
        if (!tool) throw new ConfigError('call: name a tool (desktop-control-mcp tools lists them)');
        const url = values.url ?? process.env.DCM_URL;
        if (!url) throw new ConfigError('call: name the server with --url or DCM_URL (for example http://127.0.0.1:8770/mcp), or use call --local');
        // The redactor that registered the bearer also scrubs what this client prints.
        const redactor = new ProcessRedactor();
        const bearer = resolveBearer(process.env, redactor, (m) => process.stderr.write(`${SERVER_NAME}: ${redactor.scrub(m)}\n`), 'call');
        return runCallHttp({
          url, bearer: bearer.reveal(), tool, args, sessionFile: values.session, json: values.json ?? false, out,
          writeImages: imageWriter(values.out), clientVersion: SERVER_VERSION, redactor,
        });
      }
      if (values.session || values.url) throw new ConfigError('call --local runs in this process: --url and --session do not apply');
      if (!tool) throw new ConfigError('call --local: name a tool (desktop-control-mcp tools lists them)');
      const core = await openCore();
      const writeImages = imageWriter(values.out);
      try {
        return await runCallLocal({
          router: core.router, env: process.env, tool, args, json: values.json ?? false, out,
          writeImages: (r) => writeImages(r.images ?? []),
        });
      } finally {
        await core.shutdown();
      }
    }
    case 'pin':
      return runPin({ env: process.env, backends: builtinBackends, redactor: new ProcessRedactor(), target: rest[0], out });
    case 'pair':
      throw new ConfigError(`${command}: not available in this build (no backend with pairing yet)`);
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
