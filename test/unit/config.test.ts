// Registry, secrets and redaction (§10): the refusals a bad configuration must meet, and what never leaks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { vncBackend } from '../../src/backends/vnc/index.js';
import { ConfigError } from '../../src/core/errors.js';
import { ProcessRedactor, REDACTED, stripUrlCredentials } from '../../src/core/redact.js';
import { parseRegistry } from '../../src/core/registry.js';
import { readSecretFile } from '../../src/core/secrets.js';
import { tempFile } from '../support/harness.js';

function parse(doc: unknown, redactor = new ProcessRedactor()) {
  return parseRegistry(typeof doc === 'string' ? doc : JSON.stringify(doc), 'test', { env: {}, backends: [vncBackend], redactor });
}
const vnc = (extra: Record<string, unknown> = {}) => ({ host: 'desk.example', tls: { mode: 'plain' }, ...extra });
function configError(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (e: unknown) => e instanceof ConfigError && pattern.test(e.message));
}

test('registry: defaults, arm flags off unless set, endpoint and transport', () => {
  const r = parse({ targets: { desk: { backend: 'vnc', vnc: vnc() } } });
  const t = r.targets.get('desk')!;
  assert.equal(r.default, 'desk');
  assert.equal(t.arm.size, 0);
  assert.equal(t.endpoint, 'vnc desk.example:5900');
  assert.equal(t.transport, 'plain');
  assert.ok(r.warnings.some((w) => /without transport encryption/.test(w)));
});

test('registry: refusals', () => {
  configError(() => parse({ targets: { desk: { backend: 'vnc', vnc: vnc({ password: 'x' }) } } }), /password/);
  configError(() => parse({ targets: { desk: { backend: 'vnc', vnc: { host: 'h' } } } }), /tls/);
  configError(() => parse('{"targets":{"a":{"backend":"vnc","vnc":{"host":"h","tls":{"mode":"plain"}}},"a":{}}}'), /duplicate key/);
  configError(() => parse({ default: 'a', targets: { a: { backend: 'vnc', vnc: vnc() }, b: { backend: 'vnc', vnc: vnc({ port: 5900 }) } } }), /same endpoint/);
  configError(() => parse({ targets: { a: { backend: 'vnc', vnc: vnc() }, b: { backend: 'vnc', vnc: vnc({ port: 5901 }) } } }), /default/);
  configError(() => parse({ targets: { Bad: { backend: 'vnc', vnc: vnc() } } }), /Bad|name/);
  configError(() => parse({ targets: { a: { backend: 'vnc', vnc: vnc(), colour: 'red' } } }), /colour/);
  configError(() => parse({ targets: { a: { backend: 'vnc', vnc: vnc(), pikvm: {} } } }), /does not belong/);
  configError(() => parse({ default: 'nope', targets: { a: { backend: 'vnc', vnc: vnc() } } }), /nope/);
});

test('secrets: the file value is trimmed of one line end and registered with the redactor', () => {
  const file = tempFile('pass_word_9\r\n');
  const redactor = new ProcessRedactor();
  const r = parse({ targets: { desk: { backend: 'vnc', vnc: vnc({ passwordFile: file }) } } }, redactor);
  assert.ok(r.targets.get('desk'));
  assert.equal(readSecretFile(file, 'f').value, 'pass_word_9');
  assert.equal(redactor.scrub('auth with pass_word_9 failed'), `auth with ${REDACTED} failed`);
  configError(() => readSecretFile(tempFile('\n'), 'f'), /empty/);
});

test('redactor: plain, URL-encoded and base64 forms; short values are left alone; TTL', async () => {
  const r = new ProcessRedactor();
  r.add('s3cret/value+1');
  assert.equal(r.scrub('a s3cret/value+1 b'), `a ${REDACTED} b`);
  assert.equal(r.scrub(`q=${encodeURIComponent('s3cret/value+1')}`), `q=${REDACTED}`);
  assert.equal(r.scrub(Buffer.from('s3cret/value+1').toString('base64')), REDACTED);
  r.add('ab');
  assert.equal(r.scrub('tab'), 'tab');
  r.add('ticket_123', { ttlMs: 20 });
  assert.equal(r.scrub('ticket_123'), REDACTED);
  await new Promise((res) => setTimeout(res, 40));
  assert.equal(r.scrub('ticket_123'), 'ticket_123');
});

test('URLs lose user info and credential query values, and keep the rest', () => {
  const out = stripUrlCredentials('GET https://user:pw@pve.example:8006/api?vncticket=abc&node=pv1 failed');
  assert.ok(!out.includes('pw@'));
  assert.ok(!out.includes('abc'));
  assert.ok(out.includes('pve.example:8006'));
  assert.ok(out.includes('node=pv1'));
});
