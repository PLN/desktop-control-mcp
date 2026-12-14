#!/usr/bin/env node
// lint:scripts: no package in the lockfile may have install scripts unless package.json "allowScripts"
// names it with its exact version ("pkg@1.2.3": true | false, §14). CI installs with --ignore-scripts;
// this keeps that from hiding a dependency that needs one.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const allow = pkg.allowScripts ?? {};
const offenders = [];
for (const [path, meta] of Object.entries(lock.packages ?? {})) {
  if (!path || !meta.hasInstallScript) continue;
  const name = path.replace(/^.*node_modules\//, '');
  // §14: the map names each package with its exact version, set to true (may run) or false (must
  // not, and CI installs with --ignore-scripts anyway). Either value counts as reviewed.
  const key = `${name}@${meta.version}`;
  if (typeof allow[key] !== 'boolean') offenders.push(key);
}
for (const [key, value] of Object.entries(allow)) {
  if (!/^(@[^/@]+\/)?[^/@]+@[^@\s]+$/.test(key) || typeof value !== 'boolean') {
    console.error(`lint:scripts: allowScripts entry "${key}" must be "package@exact-version": true | false`);
    process.exit(1);
  }
}
if (offenders.length) {
  console.error('lint:scripts: packages with install scripts that allowScripts does not name:');
  for (const o of offenders) console.error(`  ${o}`);
  process.exit(1);
}
console.log('lint:scripts: no unapproved install scripts.');
