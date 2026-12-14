// End to end: the built server (dist/main.js) on stdio, driven by the MCP SDK client, against the mock.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { paintPattern } from '../support/harness.js';

const MAIN = path.resolve('dist/main.js');

test('MCP stdio: list tools, screenshot, type, and a held key released when the client goes away', async () => {
  const mock = await MockRfbServer.start({ width: 320, height: 200 });
  // An early failure must not leave the mock listening: the test runner would never exit.
  try {
    paintPattern(mock);
    const registry = { targets: { lab: { backend: 'vnc', armInput: true, vnc: { host: '127.0.0.1', port: mock.port, tls: { mode: 'plain' }, frameLatencyMs: 30 } } } };
    const stderr: string[] = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN],
      env: { ...process.env as Record<string, string>, DCM_TARGETS: JSON.stringify(registry), DCM_LOG_LEVEL: 'info', DCM_OCR_ENGINE: 'off' },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (d: Buffer) => stderr.push(d.toString()));
    const client = new Client({ name: 'dcm-test', version: '0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      // Without OCR, read_text and click_text are not listed; without armClipboard, neither is the clipboard.
      assert.deepEqual(names, [
        'desktop_guide', 'desktop_keep_awake', 'desktop_key', 'desktop_mouse_click', 'desktop_mouse_drag', 'desktop_mouse_move',
        'desktop_mouse_scroll', 'desktop_release_all', 'desktop_screenshot', 'desktop_status', 'desktop_targets', 'desktop_type',
        'desktop_wait_for',
      ]);
      const { prompts } = await client.listPrompts();
      assert.deepEqual(prompts.map((p) => p.name), ['getting-started', 'coordinates-and-displays', 'find-and-click', 'fill-a-form', 'wait-instead-of-sleeping']);
      const guide = await client.getPrompt({ name: 'wait-instead-of-sleeping' });
      const guideText = (guide.messages[0]!.content as { text: string }).text;
      assert.match(guideText, /desktop_wait_for/);
      assert.match(guideText, /text and gone need text recognition/);
      // A screenshot can send a key (wake: true): it is not advertised as read-only.
      assert.equal(tools.find((t) => t.name === 'desktop_screenshot')!.annotations?.readOnlyHint, false);
      assert.equal(tools.find((t) => t.name === 'desktop_status')!.annotations?.readOnlyHint, true);
      assert.equal(tools.find((t) => t.name === 'desktop_key')!.annotations?.readOnlyHint, false);

      const shot = await client.callTool({ name: 'desktop_screenshot', arguments: { maxWidth: 160 } });
      const content = shot.content as { type: string; text?: string; mimeType?: string; data?: string }[];
      assert.equal(content[0]!.type, 'text');
      assert.match(content[0]!.text!, /^lab: screenshot/);
      assert.equal(content[1]!.type, 'image');
      assert.equal(content[1]!.mimeType, 'image/jpeg');
      assert.ok(Buffer.from(content[1]!.data!, 'base64').length > 100);
      assert.match((shot.structuredContent as { frameId: string }).frameId, /^f_/);

      const bad = await client.callTool({ name: 'desktop_key', arguments: { key: 'NoSuchKey' } });
      assert.equal(bad.isError, true);
      assert.equal((bad.structuredContent as { error: { code: string } }).error.code, 'KEY_UNKNOWN');

      await client.callTool({ name: 'desktop_type', arguments: { text: 'ok' } });
      await client.callTool({ name: 'desktop_key', arguments: { key: 'Shift', action: 'down' } });
      await mock.waitFor(() => mock.keys().length === 5);
    } finally {
      const t0 = Date.now();
      await client.close();
      assert.ok(Date.now() - t0 < 2000, 'the server exits by itself when stdin closes');
    }
    await mock.waitFor(() => mock.keys().length === 6);
    assert.deepEqual(mock.keys().map((k) => k.keysym), [0x6f, 0x6f, 0x6b, 0x6b, 0xffe1, 0xffe1]);
    assert.equal(mock.keys().at(-1)!.down, false, 'Shift released when the session ended');
    assert.ok(stderr.join('').includes('"msg":"transport started"'), 'logs go to stderr');
  } finally {
    await mock.close();
  }
});

test('MCP stdio: the client going away in the middle of a held combo releases every key of it', async () => {
  const mock = await MockRfbServer.start({ width: 64, height: 48 });
  const registry = { targets: { lab: { backend: 'vnc', armInput: true, vnc: { host: '127.0.0.1', port: mock.port, tls: { mode: 'plain' } } } } };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN],
    env: { ...process.env as Record<string, string>, DCM_TARGETS: JSON.stringify(registry), DCM_LOG_LEVEL: 'error' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'dcm-test', version: '0' });
  try {
    await client.connect(transport);
    const pending = client.callTool({ name: 'desktop_key', arguments: { key: 'Ctrl+Shift+1', holdMs: 3000 } }).catch(() => undefined);
    await mock.waitFor(() => mock.keys().length === 3);
    const t0 = Date.now();
    await client.close();
    await pending;
    await mock.waitFor(() => mock.keys().length === 6);
    assert.ok(Date.now() - t0 < 2000, 'released well before the hold would have ended');
    assert.deepEqual(mock.keys().map((k) => [k.keysym, k.down]), [
      [0xffe3, true], [0xffe1, true], [0x21, true],
      [0x21, false], [0xffe1, false], [0xffe3, false],
    ]);
  } finally {
    await mock.close();
  }
});
