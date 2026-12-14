// The clipboard pack (§9.2) against the mock: the announced clipboard, Latin-1 writes, and a paste
// that is one InputGate transaction.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClientMessage } from '../support/mock-rfb-server.js';
import { errorOf, ok, startHarness } from '../support/harness.js';

const CTRL = 0xffe3;
const V = 0x76;

test('clipboard_get: an ordinary answer before anything was announced, then the announced text', async () => {
  const h = await startHarness({ target: { armClipboard: true } });
  try {
    const none = ok(await h.call('desktop_clipboard_get', {}));
    assert.match(none.text, /no clipboard text has been received yet/);
    assert.equal((none.structured as { text: null }).text, null);
    ok(await h.call('desktop_screenshot', {}));
    h.mock.sendCutText('naïve café');
    let got = '';
    for (let i = 0; i < 50 && !got; i++) {
      const r = ok(await h.call('desktop_clipboard_get', {}));
      got = (r.structured as { text: string | null }).text ?? '';
      if (!got) await new Promise((res) => setTimeout(res, 20));
    }
    assert.equal(got, 'naïve café');
  } finally {
    await h.close();
  }
});

test('clipboard_set: Latin-1 is written; other characters are CLIPBOARD_UNENCODABLE unless lossy', async () => {
  const h = await startHarness({ target: { armClipboard: true } });
  try {
    ok(await h.call('desktop_clipboard_set', { text: 'Grüße' }));
    const bad = errorOf(await h.call('desktop_clipboard_set', { text: 'Tokyo 東京' }));
    assert.equal(bad.code, 'CLIPBOARD_UNENCODABLE');
    assert.equal(bad.input, 'not_sent');
    const lossy = ok(await h.call('desktop_clipboard_set', { text: 'Tokyo 東京', lossy: true }));
    assert.equal((lossy.structured as { replaced: number }).replaced, 2);
    await h.mock.waitFor(() => h.mock.cuts().length === 2);
    assert.deepEqual(h.mock.cuts(), ['Grüße', 'Tokyo ??']);
    assert.equal(h.mock.keys().length, 0, 'set does not paste');
  } finally {
    await h.close();
  }
});

test('desktop_paste: clipboard, 75 ms, Ctrl+V, and no other session\'s input in between', async () => {
  const h = await startHarness({ target: { armClipboard: true } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    const stamps: { m: ClientMessage; at: number }[] = [];
    const push = h.mock.messages.push.bind(h.mock.messages);
    h.mock.messages.push = (...ms: ClientMessage[]) => { for (const m of ms) stamps.push({ m, at: performance.now() }); return push(...ms); };

    const other = h.openSession();
    const paste = h.call('desktop_paste', { text: 'hello' });
    const key = h.call('desktop_key', { key: 'x' }, other);
    const [p, k] = await Promise.all([paste, key]);
    ok(p); ok(k);
    await h.mock.waitFor(() => h.mock.keys().length === 6);
    const seq = stamps.filter((s) => s.m.type === 'cut' || s.m.type === 'key')
      .map((s) => (s.m.type === 'cut' ? `cut:${s.m.text}` : `${(s.m as { down: boolean }).down ? 'd' : 'u'}:${(s.m as { keysym: number }).keysym.toString(16)}`));
    assert.deepEqual(seq, ['cut:hello', `d:${CTRL.toString(16)}`, `d:${V.toString(16)}`, `u:${V.toString(16)}`, `u:${CTRL.toString(16)}`, 'd:78', 'u:78']);
    const cutAt = stamps.find((s) => s.m.type === 'cut')!.at;
    const ctrlAt = stamps.find((s) => s.m.type === 'key')!.at;
    assert.ok(ctrlAt - cutAt >= 70, `the paste key follows the clipboard after the settle time (${Math.round(ctrlAt - cutAt)} ms)`);

    const custom = ok(await h.call('desktop_paste', { text: 'é', pasteKey: 'Shift+Insert' }));
    assert.match(custom.text, /sent Shift\+Insert/);
    assert.equal(errorOf(await h.call('desktop_paste', { text: '東' })).code, 'CLIPBOARD_UNENCODABLE');
  } finally {
    await h.close();
  }
});

test('clipboard tools need the clipboard gate: hidden without armClipboard, and paste needs input as well', async () => {
  const h = await startHarness();
  try {
    const names = h.core.router.listTools(h.session).map((t) => t.name);
    assert.ok(!names.some((n) => n.startsWith('desktop_clipboard') || n === 'desktop_paste'));
    assert.equal(errorOf(await h.call('desktop_clipboard_get', {})).code, 'DISARMED');
  } finally {
    await h.close();
  }
  const g = await startHarness({ target: { armClipboard: true, armInput: false } });
  try {
    assert.equal(errorOf(await g.call('desktop_paste', { text: 'x' })).code, 'DISARMED');
    ok(await g.call('desktop_clipboard_set', { text: 'x' }));
  } finally {
    await g.close();
  }
});

test('desktop_paste: an invalid paste key is refused before the clipboard is touched', async () => {
  const h = await startHarness({ target: { armClipboard: true } });
  try {
    const e = errorOf(await h.call('desktop_paste', { text: 'secret', pasteKey: 'Ctrl+Nope' }));
    assert.equal(e.code, 'KEY_UNKNOWN');
    assert.equal(e.input, 'not_sent');
    assert.deepEqual(h.mock.cuts(), [], 'the remote clipboard was not changed');
  } finally {
    await h.close();
  }
});

test('desktop_paste cancelled after the clipboard was set: sent, not retryable, and no paste key', async () => {
  const h = await startHarness({ target: { armClipboard: true } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    const ac = new AbortController();
    const p = h.core.router.callTool(h.session, 'desktop_paste', { text: 'hello' }, ac.signal);
    await h.mock.waitFor(() => h.mock.cuts().length === 1);
    ac.abort();                                                            // during the 75 ms settle
    const e = errorOf(await p);
    assert.equal(e.input, 'sent');
    assert.equal(e.retryable, false);
    assert.equal(h.mock.keys().length, 0);
  } finally {
    await h.close();
  }
});
