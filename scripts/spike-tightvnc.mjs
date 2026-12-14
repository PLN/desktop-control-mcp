#!/usr/bin/env node
// Phase 0 spikes V1 to V7 and V13 to V16 (design §0.2, §15.1) against one TightVNC server.
//
// Throwaway, manual and never run by the build or the tests. It needs `npm run build` first: it uses the
// project's own RFB engine from dist/. Nothing is assumed about the host: --host, --port and
// --password-file are required. Checks that send keyboard or pointer input refuse to run without
// --allow-input. Screenshots go to --out (default: a new directory in the OS temporary directory).
//
//   node scripts/spike-tightvnc.mjs --host 192.0.2.10 --port 5900 --password-file ./vnc.pw --check V1
//   node scripts/spike-tightvnc.mjs --host ... --port ... --password-file ... --check V4 --allow-input
//
// Each check prints one JSON line with what was observed, and for checks a person must judge, the
// question to answer by looking at the remote screen or the saved screenshots. Copy the results into
// docs/spikes.md together with the command used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';

const dist = new URL('../dist/', import.meta.url);
const load = async (p) => import(new URL(p, dist).href).catch((e) => {
  console.error(`cannot load dist/${p} (${e.message}); run npm run build first`);
  process.exit(2);
});
const { RfbConnection } = await load('rfb/connection.js');
const { TcpStream } = await load('rfb/tcp-stream.js');
const { Encoding } = await load('rfb/messages.js');
const { readSecretFile } = await load('core/secrets.js');
const { parseCombo } = await load('core/keys/names.js');
const { KeyStrokeMapper, charKeysym } = await load('backends/vnc/keysym.js');

const CHECKS = {
  V1: { input: false, run: v1 },
  V2: { input: false, run: v2 },
  V3: { input: false, run: v3 },
  V4: { input: true, run: v4 },
  V5: { input: true, run: v5 },
  V6: { input: true, run: v6 },
  V7: { input: true, run: v7 },
  V13: { input: true, run: v13 },
  V14: { input: true, run: v14 },
  V15: { input: true, run: v15 },
  V16: { input: true, run: v16 },
};

const { values } = parseArgs({
  options: {
    host: { type: 'string' },
    port: { type: 'string' },
    'password-file': { type: 'string' },
    check: { type: 'string', multiple: true },
    'allow-input': { type: 'boolean' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help || !values.host || !values.port || !values['password-file'] || !values.check?.length) {
  console.error(`Usage: node scripts/spike-tightvnc.mjs --host <host> --port <port> --password-file <file> --check <V1..V7|V13..V16|all> [--allow-input] [--out <dir>]
Checks: ${Object.entries(CHECKS).map(([k, v]) => `${k}${v.input ? ' (input)' : ''}`).join(', ')}`);
  process.exit(values.help ? 0 : 2);
}
const host = values.host;
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error('--port: expected 1..65535'); process.exit(2); }
const password = readSecretFile(values['password-file'], '--password-file').value;
const outDir = values.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-spike-'));
fs.mkdirSync(outDir, { recursive: true });
const wanted = values.check.includes('all') ? Object.keys(CHECKS) : values.check;
for (const id of wanted) {
  if (!CHECKS[id]) { console.error(`unknown check ${id}`); process.exit(2); }
  if (CHECKS[id].input && !values['allow-input']) { console.error(`${id} sends input to the remote desktop: add --allow-input`); process.exit(2); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}.${p.month}${p.day}.${p.hour}${p.minute}.${p.second}`;
};

async function open(encodings = [Encoding.ZRLE, Encoding.CopyRect, Encoding.Raw, Encoding.DesktopSize, Encoding.ExtendedDesktopSize]) {
  const stream = await TcpStream.connect(host, port, { timeoutMs: 10_000 });
  return RfbConnection.open({ stream, password: () => password, shared: true, encodings, latencyHintMs: 200, maxFramebufferPixels: 33_177_600 });
}

async function save(conn, name, region) {
  const f = await conn.capture({ maxAgeMs: 0, ...(region ? { region } : {}) });
  const file = path.join(outDir, `${stamp()}-${name}.png`);
  await sharp(Buffer.from(f.data), { raw: { width: f.width, height: f.height, channels: 4 } }).png().toFile(file);
  return file;
}

async function key(conn, mapper, code, down) {
  const sym = mapper.keysym(code, down);
  await conn.keyEvent(sym, down);
  return sym;
}
/** Sends the combination and returns the keysyms in the order sent, as hex. */
async function combo(conn, text) {
  const mapper = new KeyStrokeMapper();
  const codes = parseCombo(text);
  const sent = [];
  for (const c of codes) sent.push(`+0x${(await key(conn, mapper, c, true)).toString(16)}`);
  await sleep(60);
  for (const c of [...codes].reverse()) sent.push(`-0x${(await key(conn, mapper, c, false)).toString(16)}`);
  return sent;
}
async function typeBare(conn, text) {
  for (const ch of text) {
    const sym = charKeysym(ch);
    await conn.keyEvent(sym, true);
    await conn.keyEvent(sym, false);
    await sleep(15);
  }
}
async function centre(conn) {
  const x = Math.floor(conn.width / 2), y = Math.floor(conn.height / 2);
  await conn.pointerEvent(0, x, y);
  return { x, y };
}
function report(id, observed, question) {
  console.log(JSON.stringify({ check: id, at: stamp(), host, port, observed, ...(question ? { question } : {}) }));
}

async function v1() {
  const out = {};
  for (const [name, list] of [['zrle', [Encoding.ZRLE]], ['copyrect+raw', [Encoding.CopyRect, Encoding.Raw]], ['raw', [Encoding.Raw]]]) {
    const conn = await open(list);
    try {
      const t0 = performance.now();
      await conn.capture({ maxAgeMs: 0 });
      const full = Math.round(performance.now() - t0);
      const region = { x: Math.floor(conn.width / 4), y: Math.floor(conn.height / 4), width: 200, height: 100 };
      const t1 = performance.now();
      await conn.capture({ maxAgeMs: 0, region });
      out[name] = { describe: conn.describe(), firstAndRefreshMs: full, subRectRefreshMs: Math.round(performance.now() - t1), blank: conn.blank() };
    } catch (e) {
      out[name] = { error: `${e.code ?? ''} ${e.cause_ ?? ''} ${e.message}` };
    } finally { conn.close(); }
  }
  report('V1', out);
}

async function v2() {
  const conn = await open();
  try { report('V2', { screenshot: await save(conn, 'v2-cursor') }, 'Is the mouse pointer drawn into the screenshot (Cursor pseudo-encoding not requested)?'); }
  finally { conn.close(); }
}

async function v3() {
  const conn = await open();
  try {
    await conn.capture({ maxAgeMs: 0 });
    await sleep(500);
    report('V3', { screens: conn.screens, layoutRev: conn.layoutRev, size: { width: conn.width, height: conn.height } });
  } finally { conn.close(); }
}

async function v4() {
  const conn = await open();
  try {
    const text = 'Hello World! ABC abc @#$%^&*()_+ {}|:"<>?';
    const before = await save(conn, 'v4-before');
    await typeBare(conn, text);
    await sleep(500);
    report('V4', { typed: text, before, after: await save(conn, 'v4-after') }, 'With Notepad focused: does the text appear exactly as typed (case and shifted symbols) without a client Shift?');
  } finally { conn.close(); }
}

async function v5() {
  const conn = await open();
  try {
    await combo(conn, 'Ctrl+Alt+Delete');
    await sleep(1500);
    report('V5', { sent: 'Ctrl+Alt+Delete', after: await save(conn, 'v5-sas') }, 'Did the secure attention screen appear, and can the Winlogon/UAC desktop be seen and operated? Was SoftwareSASGeneration needed?');
  } finally { conn.close(); }
}

async function v6() {
  const conn = await open();
  try {
    const mapper = new KeyStrokeMapper();
    await key(conn, mapper, 'F15', true);
    await sleep(40);
    await key(conn, mapper, 'F15', false);
    await sleep(2000);
    report('V6', { sent: 'F15', after: await save(conn, 'v6-after-f15') }, 'With the display asleep beforehand: did F15 wake it? Does Windows count it as activity (idle timer reset)?');
  } finally { conn.close(); }
}

async function v7() {
  const conn = await open([Encoding.ZRLE, Encoding.CopyRect, Encoding.Raw, Encoding.PointerPos]);
  try {
    await conn.capture({ maxAgeMs: 0 });
    const seen = [];
    conn.on('pointerPos', (p) => seen.push({ x: p.x, y: p.y }));
    const c = await centre(conn);
    await conn.capture({ maxAgeMs: 0 });
    await conn.pointerEvent(0, c.x + 40, c.y + 20);
    await conn.capture({ maxAgeMs: 0 });
    await sleep(1000);
    report('V7', { commanded: [c, { x: c.x + 40, y: c.y + 20 }], pointerPosReports: seen });
  } finally { conn.close(); }
}

async function v13() {
  const conn = await open();
  try {
    await typeBare(conn, 'aBc');
    await sleep(500);
    report('V13', { typed: 'aBc', after: await save(conn, 'v13-capslock') }, 'With Caps Lock ON at the host and Notepad focused: did "aBc" arrive with exactly that case?');
  } finally { conn.close(); }
}

async function v14() {
  const conn = await open();
  try {
    const shots = {};
    for (const c of ['Ctrl+Shift+Escape', 'Ctrl+Shift+T', 'Alt+Shift+Tab']) {
      const keysyms = await combo(conn, c);
      await sleep(1200);
      shots[c] = { keysyms, after: await save(conn, `v14-${c.replace(/\+/g, '-')}`) };
    }
    // With Shift down, Tab is sent as ISO_Left_Tab (0xfe20), the shifted keysym of the Tab key, not Tab (0xff09).
    // Record whether the server took 0xfe20 as Shift+Tab for the reverse window switch.
    report('V14', shots, 'Did each combination act as sent: Task Manager; reopen closed tab (browser focused); reverse window switch? Alt+Shift+Tab sends ISO_Left_Tab 0xfe20, not Tab 0xff09: note whether the server honoured it.');
  } finally { conn.close(); }
}

async function v15() {
  const conn = await open();
  try {
    const text = 'é ß € ж';
    await typeBare(conn, text);
    await sleep(500);
    report('V15', { typed: text, keysyms: [...text].map((ch) => '0x' + charKeysym(ch).toString(16)), after: await save(conn, 'v15-non-ascii') }, 'With Notepad focused: which characters arrived? Note the active Windows keyboard layout.');
  } finally { conn.close(); }
}

async function v16() {
  const conn = await open();
  try {
    await conn.capture({ maxAgeMs: 0 });
    const c = await centre(conn);
    const before = await save(conn, 'v16-before');
    for (const bit of [32, 64, 32, 64, 64, 64]) {
      await conn.pointerEvent(bit, c.x, c.y);
      await conn.pointerEvent(0, c.x, c.y);
      await sleep(100);
    }
    report('V16', { sent: 'button bits 5 and 6 (left, right, left, right, right, right)', before, after: await save(conn, 'v16-after') }, 'Over a horizontally scrollable window: did the view scroll horizontally?');
  } finally { conn.close(); }
}

for (const id of wanted) {
  try {
    await CHECKS[id].run();
  } catch (e) {
    report(id, { error: `${e.code ?? ''} ${e.cause_ ?? ''} ${e.message}`.trim() });
  }
}
console.error(`screenshots: ${outDir}`);
