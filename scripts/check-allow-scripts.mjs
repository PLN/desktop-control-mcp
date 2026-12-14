#!/usr/bin/env node
// lint:scripts: no package in the lockfile may run install scripts unless package.json "allowScripts"
// names it. CI installs with --ignore-scripts; this keeps that from hiding a dependency that needs one.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const allow = pkg.allowScripts ?? {};
const offenders = [];
for (const [path, meta] of Object.entries(lock.packages ?? {})) {
  if (!path || !meta.hasInstallScript) continue;
  const name = path.replace(/^.*node_modules\//, '');
  if (!allow[name]) offenders.push(`${name}@${meta.version}`);
}
if (offenders.length) {
  console.error('lint:scripts: packages with install scripts that allowScripts does not name:');
  for (const o of offenders) console.error(`  ${o}`);
  process.exit(1);
}
console.log('lint:scripts: no unapproved install scripts.');
