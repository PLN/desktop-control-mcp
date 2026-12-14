#!/usr/bin/env node
// Writes THIRD-PARTY-NOTICES.txt (§14): every production package that is installed, with its declared
// license and the text of its license and notice files. The sharp platform packages bundle libvips
// and its dependencies (LGPL-3.0-or-later and others); their bundled-library versions are listed too.
// Usage: node scripts/gen-notices.mjs [output-file]   (default THIRD-PARTY-NOTICES.txt)
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] ?? 'THIRD-PARTY-NOTICES.txt';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));

const NOTICE_FILE = /^(licen[cs]e|copying|notice|third[-_]party[-_]notices?)(\.(md|txt|markdown))?$/i;
const RULE = '='.repeat(100);

const entries = [];
const problems = [];
for (const [path, meta] of Object.entries(lock.packages ?? {})) {
  if (!path || meta.dev || meta.devOptional) continue;
  // Optional platform packages of other systems are in the lockfile but not installed here.
  if (!existsSync(join(path, 'package.json'))) continue;
  const own = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  const name = own.name ?? path.replace(/^.*node_modules\//, '');
  const license = typeof own.license === 'string' ? own.license : meta.license;
  if (!license) problems.push(`${name}@${own.version}: no license declared`);
  const files = readdirSync(path).filter((f) => NOTICE_FILE.test(f)).sort();
  const texts = files.map((f) => ({ file: f, text: readFileSync(join(path, f), 'utf8').replace(/\r\n/g, '\n').trimEnd() }));
  if (name.startsWith('@img/sharp') && existsSync(join(path, 'versions.json'))) {
    const versions = JSON.parse(readFileSync(join(path, 'versions.json'), 'utf8'));
    texts.push({
      file: 'versions.json (bundled libraries)',
      text: [
        'This package bundles libvips and the libraries it uses, as shared libraries:',
        ...Object.entries(versions).sort(([a], [b]) => a.localeCompare(b)).map(([lib, v]) => `  ${lib} ${v}`),
        '',
        'libvips is licensed under the GNU Lesser General Public License, version 3 or later. The source',
        'code of these libraries, and the build that produced them, is at https://github.com/lovell/sharp-libvips',
        `for the version ${own.version}; the license of each library is in its own distribution.`,
      ].join('\n'),
    });
  }
  if (texts.length === 0 && license) {
    texts.push({ file: '(no license file in the package)', text: `Declared license: ${license}. See ${own.homepage ?? own.repository?.url ?? 'the package registry'}.` });
  }
  entries.push({ name, version: own.version, license: license ?? 'UNKNOWN', homepage: own.homepage, texts });
}

if (problems.length) {
  for (const p of problems) console.error(`gen-notices: ${p}`);
  process.exit(1);
}

entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
// One entry per name and version: nested copies of one release carry the same text.
const seen = new Set();
const unique = entries.filter((e) => { const k = `${e.name}@${e.version}`; if (seen.has(k)) return false; seen.add(k); return true; });

const lines = [
  `Third-party notices for ${pkg.name} ${pkg.version}`,
  '',
  `${pkg.name} is licensed under ${pkg.license}; see LICENSE and NOTICE. It includes the following`,
  `third-party packages (${unique.length}), installed for ${process.platform}-${process.arch}:`,
  '',
  ...unique.map((e) => `  ${e.name} ${e.version} (${e.license})`),
  '',
];
for (const e of unique) {
  lines.push(RULE, `${e.name} ${e.version}`, `License: ${e.license}${e.homepage ? `\nHomepage: ${e.homepage}` : ''}`, RULE, '');
  for (const t of e.texts) lines.push(`--- ${t.file} ---`, '', t.text, '');
}
writeFileSync(out, lines.join('\n'));
console.log(`gen-notices: ${unique.length} packages written to ${out}`);
