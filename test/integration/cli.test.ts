// The command line (§11.2): check, tools, call --local, against the built dist/main.js.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { paintPattern } from '../support/harness.js';

const MAIN = path.resolve('dist/main.js');

function run(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [MAIN, ...args], { env: { ...process.env, DCM_LOG_LEVEL: 'error', ...env }, timeout: 20_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

const registry = (port: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ targets: { lab: { backend: 'vnc', armInput: true, ...extra, vnc: { host: '127.0.0.1', port, tls: { mode: 'plain' } } } } });

test('check --probe: the target table and a passive probe that logs in nowhere', async () => {
  const mock = await MockRfbServer.start({ width: 64, height: 48, security: 'vnc', password: 'pw_check' });
  try {
    const r = await run(['check', '--probe'], { DCM_TARGETS: registry(mock.port) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^TARGET\s+BACKEND\s+ENDPOINT/m);
    assert.match(r.stdout, /lab \*\s+vnc\s+vnc 127\.0\.0\.1:\d+\s+plain\s+input/);
    assert.match(r.stdout, /^lab: reachable/m);
    assert.equal(mock.initialized, 0);
    assert.deepEqual(mock.auth, []);
  } finally { await mock.close(); }
});

test('check --probe: a reachable target that cannot be used is a failure, not ready', async () => {
  const mock = await MockRfbServer.start({ width: 64, height: 48, security: 'rfb33' });
  try {
    const r = await run(['check', '--probe'], { DCM_TARGETS: registry(mock.port) });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /^lab: ready/m);
  } finally { await mock.close(); }
});

test('a bad ceiling in the environment is a configuration error: one line, exit code 1', async () => {
  const r = await run(['tools'], { DCM_TARGETS: registry(5900), DCM_STDIO_ARM: 'bogus' });
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
});

test('a configuration error is one line on stderr and exit code 1', async () => {
  const r = await run(['check'], { DCM_TARGETS: '{"targets":{"lab":{"backend":"vnc","vnc":{"host":"h","tls":{"mode":"plain"},"password":"x"}}}}' });
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim().split('\n').length, 1);
  assert.match(r.stderr, /password/);
  assert.ok(!r.stderr.includes('"x"'));
});

test('call --local: a stateless tool runs and writes its image; a stateful one is refused with needs_server', async () => {
  const mock = await MockRfbServer.start({ width: 64, height: 48 });
  paintPattern(mock);
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-cli-')), 'shot.png');
  try {
    const r = await run(['call', '--local', 'desktop_screenshot', '{"format":"png"}', '--out', out], { DCM_TARGETS: registry(mock.port) });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^lab: screenshot/);
    assert.deepEqual([...fs.readFileSync(out).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    const s = await run(['call', '--local', 'desktop_mouse_click', '{"x":1,"y":1}'], { DCM_TARGETS: registry(mock.port) });
    assert.equal(s.code, 1);
    assert.match(s.stdout, /needs_server/);
    assert.equal(mock.pointers().length, 0);

    const d = await run(['call', '--local', 'desktop_type', '{"text":"x"}'], { DCM_TARGETS: registry(mock.port), DCM_CLI_ARM: '' });
    assert.equal(d.code, 1);
    assert.match(d.stdout, /DISARMED|no tool/);
    assert.equal(mock.keys().length, 0);
  } finally { await mock.close(); }
});

test('tools lists per transport ceiling, and for cli only what call --local runs', async () => {
  const r = await run(['tools', '--json'], { DCM_TARGETS: registry(5900), DCM_STDIO_ARM: '' });
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout) as { transport: string; tools: { name: string }[] }[];
  const stdio = report.find((x) => x.transport === 'mcp-stdio')!;
  const cli = report.find((x) => x.transport === 'cli')!;
  assert.ok(!stdio.tools.some((t) => t.name === 'desktop_key'));
  assert.ok(!stdio.tools.some((t) => t.name === 'desktop_type'));
  assert.deepEqual(cli.tools.map((t) => t.name).filter((n) => ['desktop_type', 'desktop_screenshot', 'desktop_key', 'desktop_mouse_click', 'desktop_release_all'].includes(n)).sort(), ['desktop_screenshot', 'desktop_type']);
});
