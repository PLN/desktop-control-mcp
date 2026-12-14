// lint:deps (§3.4): the layering holds for src/, and a violation is reported.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const SCRIPT = path.resolve('scripts/check-deps.mjs');

test('src/ satisfies the layering', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('core importing a backend, and one backend importing another, are reported', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-deps-'));
  const w = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  w('core/a.ts', "import type { X } from '../backends/vnc/index.js';\n");
  w('backends/vnc/index.ts', "export type X = 1;\n");
  w('backends/rdp/index.ts', "import { y } from '../vnc/index.js';\n");
  w('api/b.ts', "import { z } from '../core/a.js';\n");
  const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /core must not import backends\/vnc/);
  assert.match(r.stderr, /backends\/rdp must not import backends\/vnc/);
  assert.match(r.stderr, /api must not import core/);
});
