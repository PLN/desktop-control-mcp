#!/usr/bin/env node
// lint:deps (§3.4): enforces the layering of src/. Value and type imports are both checked.
//   api       -> api
//   rfb       -> rfb
//   core      -> api, core
//   backends  -> api, core, rfb, and its own backend directory (never another backend)
//   frontends -> api, core, frontends
//   cli       -> api, core, cli
//   compose   -> anything but main
//   main      -> anything
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', process.argv[2] ?? 'src');

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gm;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|mts)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/** "backends/vnc/index.ts" -> { layer: 'backends', sub: 'vnc' }; "compose.ts" -> { layer: 'compose' } */
function where(file) {
  const parts = relative(root, file).split(sep);
  if (parts.length === 1) return { layer: parts[0].replace(/\.(ts|mts)$/, '') };
  return { layer: parts[0], sub: parts.length > 2 ? parts[1] : undefined };
}

function allowed(from, to) {
  switch (from.layer) {
    case 'api': return to.layer === 'api';
    case 'rfb': return to.layer === 'rfb';
    case 'core': return to.layer === 'api' || to.layer === 'core';
    case 'backends':
      if (to.layer === 'backends') return to.sub === from.sub;
      return ['api', 'core', 'rfb'].includes(to.layer);
    case 'frontends': return ['api', 'core', 'frontends'].includes(to.layer);
    case 'cli': return ['api', 'core', 'cli'].includes(to.layer);
    case 'compose': return to.layer !== 'main';
    case 'main': return true;
    default: return false;
  }
}

const problems = [];
let checked = 0;
for (const file of walk(root)) {
  const from = where(file);
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (!spec || !spec.startsWith('.')) continue;
    checked++;
    const target = resolve(dirname(file), spec);
    const rel = relative(root, target);
    if (rel.startsWith('..')) { problems.push(`${relative(root, file)}: imports ${spec}, outside src/`); continue; }
    const to = where(target);
    if (!allowed(from, to)) problems.push(`${relative(root, file)}: ${from.layer}${from.sub ? '/' + from.sub : ''} must not import ${to.layer}${to.sub ? '/' + to.sub : ''} (${spec})`);
  }
}
if (problems.length) {
  console.error(`lint:deps: ${problems.length} layering violation(s):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`lint:deps: ${checked} relative imports checked, layering holds.`);
