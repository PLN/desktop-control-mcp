// WebSocketStream (§8.1.1) against a minimal RFC 6455 server: a write resolves once its bytes left the
// process, a cancelled read keeps what had arrived, and unread data has an upper bound.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import { test } from 'node:test';
import { isRfbError } from '../../src/rfb/errors.js';
import { MAX_RECEIVE_BUFFER, WebSocketStream } from '../../src/rfb/ws-stream.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Accepts one upgrade with subprotocol binary and hands the raw socket to the test. */
async function wsServer(): Promise<{ url: string; socket: Promise<net.Socket>; close(): Promise<void> }> {
  const server = http.createServer();
  let resolveSocket!: (s: net.Socket) => void;
  const socket = new Promise<net.Socket>((r) => { resolveSocket = r; });
  const sockets = new Set<net.Socket>();
  server.on('upgrade', (req, s: net.Socket) => {
    sockets.add(s);
    s.on('error', () => {});
    const accept = crypto.createHash('sha1').update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: binary\r\n\r\n`);
    resolveSocket(s);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/`,
    socket,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** One unmasked binary frame from the server. */
function frame(payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x82, n])
    : n < 65536 ? Buffer.from([0x82, 126, n >> 8, n & 0xff])
      : Buffer.concat([Buffer.from([0x82, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, payload]);
}

test('write: resolves only once the bytes left undici\'s queue; a cancelled wait is never an abort', async () => {
  const srv = await wsServer();
  try {
    const stream = await WebSocketStream.connect(srv.url, { outerTls: 'none', describe: 'ws test', timeoutMs: 5000 });
    // The server reads: Linux takes no 8 MB into the socket buffers of a peer that does not.
    (await srv.socket).resume();
    const ws = (stream as unknown as { ws: { bufferedAmount: number } }).ws;
    const big = new Uint8Array(8 * 1024 * 1024);
    const p = stream.write(big);
    assert.ok(ws.bufferedAmount > 0, 'the message is queued in undici when send() returns');
    await p;
    assert.equal(ws.bufferedAmount, 0, 'the write resolved once the queue was empty');
    // The caller gives up while the message is queued: it may still go out, so the rejection is a
    // TIMEOUT the input layer reports as "unknown", never an abort it would report as "not sent".
    const ac = new AbortController();
    ac.abort();
    const r = await stream.write(big, ac.signal).then(() => 'drained', (x: unknown) => x);
    if (r !== 'drained') {
      assert.ok(isRfbError(r), String(r));
      assert.deepEqual([r.code, r.cause_], ['TIMEOUT', 'write_drain']);
    } else {
      assert.equal(ws.bufferedAmount, 0);
    }
    stream.close();
  } finally {
    await srv.close();
  }
});

test('read: a cancelled read keeps the bytes that had arrived for it', async () => {
  const srv = await wsServer();
  try {
    const stream = await WebSocketStream.connect(srv.url, { outerTls: 'none', describe: 'ws test', timeoutMs: 5000 });
    const sock = await srv.socket;
    const ac = new AbortController();
    const p = stream.read(6, ac.signal);
    sock.write(frame(Buffer.from([1, 2, 3])));
    await sleep(50);
    ac.abort();
    await assert.rejects(p);
    sock.write(frame(Buffer.from([4, 5, 6])));
    assert.deepEqual([...await stream.read(6)], [1, 2, 3, 4, 5, 6]);
    stream.close();
  } finally {
    await srv.close();
  }
});

test('read: more unread data than the bound ends the stream with PROTOCOL_ERROR/buffer_overflow', async () => {
  const srv = await wsServer();
  try {
    const stream = await WebSocketStream.connect(srv.url, { outerTls: 'none', describe: 'ws test', timeoutMs: 5000 });
    const sock = await srv.socket;
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i <= MAX_RECEIVE_BUFFER / chunk.length; i++) sock.write(frame(chunk));
    for (let i = 0; i < 500 && stream.bytesReceived <= MAX_RECEIVE_BUFFER; i++) await sleep(10);
    assert.ok(stream.bytesReceived > MAX_RECEIVE_BUFFER);
    const error = await stream.read(1).then(() => null, (x: unknown) => x);
    assert.ok(isRfbError(error), String(error));
    assert.deepEqual([error.code, error.cause_], ['PROTOCOL_ERROR', 'buffer_overflow']);
  } finally {
    await srv.close();
  }
});
