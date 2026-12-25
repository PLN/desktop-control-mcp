// mcp-http (§9.1) in process, against the mock: fail-closed bearer, the plain HTTP answers, session
// limits and lifetime, the unarmed default, and prompts; then `call --session` from the built CLI.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer, type RunningServer } from '../../src/compose.js';
import { ConfigError } from '../../src/core/errors.js';
import type { RunningHttp } from '../../src/frontends/transports/mcp-http.js';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { paintPattern, tempFile } from '../support/harness.js';

const BEARER = 'test_bearer_0123456789_abcdefghijklmnop';
const MAIN = path.resolve('dist/main.js');

interface Running { mock: MockRfbServer; server: RunningServer; http: RunningHttp; url: string; logs: string[]; close(): Promise<void> }

async function start(env: Record<string, string> = {}, target: Record<string, unknown> = {}): Promise<Running> {
  const mock = await MockRfbServer.start({ width: 320, height: 200 });
  paintPattern(mock);
  const registry = { targets: { lab: { backend: 'vnc', armInput: true, ...target, vnc: { host: '127.0.0.1', port: mock.port, tls: { mode: 'plain' }, frameLatencyMs: 30 } } } };
  const logs: string[] = [];
  const server = await createServer({
    env: { DCM_TARGETS: JSON.stringify(registry), DCM_HTTP_PORT: '0', DCM_HTTP_BEARER: BEARER, DCM_OCR_ENGINE: 'off', DCM_LOG_LEVEL: 'debug', ...env },
    write: (l) => logs.push(l),
  });
  const http = server.transports[0] as RunningHttp;
  return {
    mock, server, http, logs, url: `http://127.0.0.1:${http.port}/mcp`,
    async close() { await server.close(); await mock.close(); },
  };
}

async function connect(url: string, bearer = BEARER): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } });
  const client = new Client({ name: 'dcm-http-test', version: '0' });
  await client.connect(transport);
  return { client, transport };
}

const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } });
const post = (url: string, headers: Record<string, string>, body = init) => fetch(url, {
  method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body,
});

test('HTTP refuses to start without a usable bearer token', async () => {
  const base = { DCM_TARGETS: JSON.stringify({ targets: { lab: { backend: 'vnc', vnc: { host: '127.0.0.1', port: 1, tls: { mode: 'plain' } } } } }), DCM_HTTP_PORT: '0', DCM_OCR_ENGINE: 'off' };
  const quiet = { write: () => {} };
  await assert.rejects(createServer({ env: base, ...quiet }), (e: unknown) => e instanceof ConfigError && /no bearer token/.test((e as Error).message));
  await assert.rejects(createServer({ env: { ...base, DCM_HTTP_BEARER: 'short' }, ...quiet }), /at least 32 characters/);
  const padded = tempFile(` ${BEARER}\n`);
  await assert.rejects(createServer({ env: { ...base, DCM_HTTP_BEARER_FILE: padded }, ...quiet }), /whitespace/);
  const dir = path.dirname(tempFile('x'));
  fs.writeFileSync(path.join(dir, 'dcm-http-bearer'), `${BEARER}\n`);
  const fromCredential = await createServer({ env: { ...base, CREDENTIALS_DIRECTORY: dir }, ...quiet });
  await fromCredential.close();
});

test('HTTP: healthz, 401, 403, 404, 405, 413, and the bearer never in a log', async () => {
  const r = await start();
  try {
    const health = await fetch(`http://127.0.0.1:${r.http.port}/healthz`);
    assert.deepEqual([health.status, await health.text()], [200, 'ok']);

    const refused: Record<string, string>[] = [{}, { authorization: 'Bearer wrong_token_wrong_token_wrong_token' }, { authorization: BEARER }];
    for (const auth of refused) {
      const res = await post(r.url, auth);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), 'Bearer');
      assert.equal(await res.text(), '');
    }
    const auth = { authorization: `Bearer ${BEARER}` };
    const evil = await post(r.url, { ...auth, origin: 'http://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${r.http.port}/other`, { headers: auth })).status, 404);
    const get = await fetch(r.url, { headers: auth });
    assert.equal(get.status, 405);
    const big = await post(r.url, auth, JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 10) }));
    assert.equal(big.status, 413);
    const notInit = await post(r.url, auth, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    assert.equal(notInit.status, 400);
    // fetch cannot send this request target; Node's parser accepts it.
    const odd = await new Promise<number | undefined>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: r.http.port, path: '//:80/mcp' }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(odd, 400);
    assert.equal(r.http.sessions(), 0);
    assert.ok(!r.logs.join('\n').includes(BEARER));
  } finally {
    await r.close();
  }
});

test('HTTP named tokens: each opens its own sessions, and the log names the token and the address', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-tokens-'));
  const LAPTOP = `laptop_${BEARER}`;
  const DESK = `desk_${BEARER}`;
  const RETIRED = `retired_${BEARER}`;
  fs.writeFileSync(path.join(dir, 'laptop'), `${LAPTOP}\n`);
  fs.writeFileSync(path.join(dir, 'desk'), `${DESK}\n`);
  fs.writeFileSync(path.join(dir, '.hidden'), RETIRED);
  const r = await start({ DCM_HTTP_BEARER_DIR: dir });
  try {
    const lines = (msg: string) => r.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === msg);
    const laptop = await connect(r.url, LAPTOP);
    const desk = await connect(r.url, DESK);
    const single = await connect(r.url);
    assert.deepEqual(lines('session opened').map((l) => l.tokenName), ['laptop', 'desk', 'default']);
    assert.match(String(lines('session opened')[0]!.from), /127\.0\.0\.1$/);

    const stolen = { authorization: `Bearer ${DESK}`, 'mcp-session-id': laptop.transport.sessionId! };
    assert.equal((await post(r.url, stolen, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))).status, 404);
    assert.equal((await fetch(r.url, { method: 'DELETE', headers: stolen })).status, 404);
    assert.ok((await laptop.client.listTools()).tools.length > 0, 'the session is still there for its own token');

    for (let i = 0; i < 3; i++) assert.equal((await post(r.url, { authorization: `Bearer ${RETIRED}` })).status, 401);
    const refused = lines('http request refused: no valid bearer token');
    assert.equal(refused.length, 1, 'a client that keeps trying is logged once');
    assert.equal(refused[0]!.sent, 'unknown token');
    assert.match(String(refused[0]!.from), /127\.0\.0\.1$/);
    const all = r.logs.join('\n');
    for (const t of [LAPTOP, DESK, BEARER, RETIRED]) assert.ok(!all.includes(t));
    for (const c of [laptop, desk, single]) await c.client.close();
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP named tokens: they work without a single token; a backup file and a repeated token are refused', async () => {
  const start2 = (dir: string, extra: Record<string, string> = {}) => createServer({
    env: { DCM_TARGETS: JSON.stringify({ targets: { lab: { backend: 'vnc', vnc: { host: '127.0.0.1', port: 1, tls: { mode: 'plain' } } } } }), DCM_HTTP_PORT: '0', DCM_OCR_ENGINE: 'off', DCM_HTTP_BEARER_DIR: dir, ...extra },
    write: () => {},
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-tokens-'));
  try {
    await assert.rejects(start2(dir), /no bearer token/);
    fs.writeFileSync(path.join(dir, 'laptop'), BEARER);
    await (await start2(dir)).close();
    await assert.rejects(start2(dir, { DCM_HTTP_BEARER: BEARER }), /the same bearer token as "default"/);
    fs.writeFileSync(path.join(dir, 'two'), `one_${BEARER}\ntwo_${BEARER}\n`);
    await assert.rejects(start2(dir), /whitespace in it/);
    fs.rmSync(path.join(dir, 'two'));
    fs.writeFileSync(path.join(dir, 'laptop.bak'), `old_${BEARER}`);
    await assert.rejects(start2(dir), /laptop\.bak is not a token name/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP sessions: unarmed by default, prompts and the guide tool, the session cap answers 503', async () => {
  const r = await start({ DCM_HTTP_MAX_SESSIONS: '2' });
  try {
    const { client } = await connect(r.url);
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('desktop_screenshot') && names.includes('desktop_guide'));
    assert.ok(!names.includes('desktop_key') && !names.includes('desktop_mouse_click'), 'a network session cannot touch until armed');
    const key = await client.callTool({ name: 'desktop_key', arguments: { key: 'a' } });
    assert.equal(key.isError, true);
    assert.equal((key.structuredContent as { error: { code: string; cause: string } }).error.cause, 'session_ceiling');
    const shot = await client.callTool({ name: 'desktop_screenshot', arguments: {} });
    assert.match((shot.content as { text: string }[])[0]!.text, /^lab: screenshot/);
    assert.equal(r.mock.keys().length, 0);

    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    assert.ok(prompts.includes('find-and-click'));
    const p = await client.getPrompt({ name: 'coordinates-and-displays' });
    assert.match((p.messages[0]!.content as { text: string }).text, /frameId/);
    const list = await client.callTool({ name: 'desktop_guide', arguments: {} });
    assert.match((list.content as { text: string }[])[0]!.text, /- wait-instead-of-sleeping: /);
    const topic = await client.callTool({ name: 'desktop_guide', arguments: { topic: 'fill-a-form' } });
    assert.match((topic.content as { text: string }[])[0]!.text, /desktop_type/);

    const second = await connect(r.url);
    assert.equal(r.http.sessions(), 2);
    const third = await post(r.url, { authorization: `Bearer ${BEARER}` });
    assert.equal(third.status, 503);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
    await second.transport.terminateSession();
    assert.equal(r.http.sessions(), 1, 'DELETE ended the session');
    await client.close();
  } finally {
    await r.close();
  }
});

test('an open HTTP session does not keep the responses it has delivered', async () => {
  const r = await start();
  try {
    const { client, transport } = await connect(r.url);
    const shots = await Promise.all([1, 2, 3].map(() => client.callTool({ name: 'desktop_screenshot', arguments: {} })));
    for (const s of shots) assert.equal(s.isError, undefined);
    // A batch gets one answer with every response in it (protocol versions up to 2025-03-26 allow it).
    const batch = await post(r.url, { authorization: `Bearer ${BEARER}`, 'mcp-session-id': transport.sessionId!, 'mcp-protocol-version': '2025-03-26' },
      JSON.stringify([{ jsonrpc: '2.0', id: 'b1', method: 'tools/list' }, { jsonrpc: '2.0', id: 'b2', method: 'ping' }]));
    assert.deepEqual((await batch.json() as { id: string }[]).map((m) => m.id).sort(), ['b1', 'b2']);
    assert.equal(r.http.sessions(), 1);
    assert.equal(r.http.retainedRequests(), 0);
    await client.close();
  } finally {
    await r.close();
  }
});

test('HTTP DELETE ends the session and releases the input it holds', async () => {
  const r = await start({ DCM_HTTP_ARM: 'input' });
  try {
    const { client, transport } = await connect(r.url);
    const down = await client.callTool({ name: 'desktop_key', arguments: { key: 'Shift', action: 'down' } });
    assert.equal(down.isError, undefined);
    await r.mock.waitFor(() => r.mock.keys().length === 1);
    await transport.terminateSession();
    await r.mock.waitFor(() => r.mock.keys().length === 2);
    assert.deepEqual(r.mock.keys().at(-1), { down: false, keysym: 0xffe1 });
    assert.equal(r.http.sessions(), 0);
    await client.close();
  } finally {
    await r.close();
  }
});

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [MAIN, ...args], { env: { ...process.env, DCM_LOG_LEVEL: 'error', ...env }, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

test('call --session: a screenshot in one invocation, a click on its frameId in the next', async () => {
  const r = await start({ DCM_HTTP_ARM: 'input' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-call-'));
  const sessionFile = path.join(dir, 'session.json');
  const env = { DCM_URL: r.url, DCM_HTTP_BEARER: BEARER };
  try {
    const shot = await cli(['call', 'desktop_screenshot', '{"maxWidth":160,"format":"png"}', '--session', sessionFile, '--json', '--out', path.join(dir, 'shot.png')], env);
    assert.equal(shot.code, 0, shot.stderr);
    // With --json, stdout is the JSON document alone; the "wrote" note goes to stderr.
    const frameId = (JSON.parse(shot.stdout) as { frameId: string }).frameId;
    assert.match(shot.stderr, /wrote .*shot\.png/);
    assert.match(frameId, /^f_/);
    assert.ok(fs.statSync(path.join(dir, 'shot.png')).size > 100);
    assert.equal(r.http.sessions(), 1, 'the session outlives the invocation');

    const click = await cli(['call', 'desktop_mouse_click', JSON.stringify({ x: 80, y: 50, frameId }), '--session', sessionFile], env);
    assert.equal(click.code, 0, click.stderr);
    assert.match(click.stdout, new RegExp(`clicked left at \\(80, 50\\) in frame ${frameId}`));
    await r.mock.waitFor(() => r.mock.pointers().at(-1)?.mask === 0);
    assert.deepEqual([r.mock.pointers().at(-1)!.x, r.mock.pointers().at(-1)!.y], [161, 101], 'image (80, 50) at scale 2');

    // Without --session each invocation is its own session, deleted on exit.
    const once = await cli(['call', 'desktop_targets'], env);
    assert.equal(once.code, 0, once.stderr);
    assert.equal(r.http.sessions(), 1);
    // A tool error exits 1 with the error text.
    const bad = await cli(['call', 'desktop_mouse_click', '{"x":1,"y":1,"frameId":"f_aaaaaaaa"}', '--session', sessionFile], env);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /FRAME_UNKNOWN/);
    // A wrong bearer is a one-line failure.
    const denied = await cli(['call', 'desktop_targets'], { DCM_URL: r.url, DCM_HTTP_BEARER: 'x'.repeat(40) });
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /refused the bearer token \(401\)/);
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP DELETE during a running call: its request is answered at once, and DELETE returns after its keys are released', async () => {
  const r = await start({ DCM_HTTP_ARM: 'input' });
  try {
    const { client, transport } = await connect(r.url);
    const t0 = Date.now();
    let settledAt = 0;
    const call = client.callTool({ name: 'desktop_key', arguments: { key: 'a', holdMs: 3000 } }).then(() => { settledAt = Date.now(); }, () => { settledAt = Date.now(); });
    await r.mock.waitFor(() => r.mock.keys().length === 1);
    await transport.terminateSession();
    assert.deepEqual(r.mock.keys(), [{ down: true, keysym: 0x61 }, { down: false, keysym: 0x61 }], 'the key-up went out before DELETE returned');
    await Promise.race([call, new Promise((res) => setTimeout(res, 1500))]);
    assert.ok(settledAt > 0 && settledAt - t0 < 2500, 'the running call was answered, not left hanging');
    assert.equal(r.http.sessions(), 0);
    await client.close();
  } finally {
    await r.close();
  }
});

test('call --session: two invocations at once on one session each get their own answer', async () => {
  const r = await start({ DCM_HTTP_ARM: 'input' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-call-'));
  const sessionFile = path.join(dir, 'session.json');
  const env = { DCM_URL: r.url, DCM_HTTP_BEARER: BEARER };
  try {
    assert.equal((await cli(['call', 'desktop_targets', '--session', sessionFile], env)).code, 0);
    const [key, targets] = await Promise.all([
      cli(['call', 'desktop_key', '{"key":"a","holdMs":150}', '--session', sessionFile], env),
      cli(['call', 'desktop_targets', '--session', sessionFile], env),
    ]);
    assert.equal(key.code, 0, key.stderr);
    assert.match(key.stdout, /sent KeyA/);
    assert.equal(targets.code, 0, targets.stderr);
    assert.match(targets.stdout, /^lab/);
    assert.equal(r.http.sessions(), 1);
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('call --session: a session file that cannot be written ends the session it opened', async () => {
  const r = await start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-call-'));
  try {
    const res = await cli(['call', 'desktop_targets', '--session', path.join(dir, 'missing', 'session.json')], { DCM_URL: r.url, DCM_HTTP_BEARER: BEARER });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /cannot write the session file/);
    assert.equal(r.http.sessions(), 0, 'no session is left behind');
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('call --session: a session the server no longer knows is replaced by a new one', async () => {
  const r = await start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-call-'));
  const sessionFile = path.join(dir, 'session.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ url: r.url, sessionId: 'gone-session', protocolVersion: '2025-06-18' }));
  try {
    const res = await cli(['call', 'desktop_targets', '--session', sessionFile], { DCM_URL: r.url, DCM_HTTP_BEARER: BEARER });
    assert.equal(res.code, 0, res.stderr);
    const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as { sessionId: string };
    assert.notEqual(saved.sessionId, 'gone-session');
    assert.equal(r.http.sessions(), 1);
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
