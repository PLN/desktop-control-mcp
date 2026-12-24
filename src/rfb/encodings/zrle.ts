// ZRLE encoding (16): one zlib stream for the whole connection, 64 x 64 tiles (§8.1.4).
//
// With the pixel format of messages.ts a compact pixel (CPIXEL) is 3 bytes: R, G, B.
import zlib from 'node:zlib';
import { RfbError } from '../errors.js';
import type { Framebuffer, FbRect } from '../framebuffer.js';
import { BufferReader, type StreamReader } from '../reader.js';

const TILE = 64;
const MAX_COMPRESSED = 64 * 1024 * 1024;
const COMPRESSED_SLACK = 64 * 1024;

/** The most one rectangle can decompress to: per 64 x 64 tile a sub-encoding byte and at most 4 bytes per pixel. */
export function maxZrleBytes(width: number, height: number): number {
  return Math.ceil(width / TILE) * Math.ceil(height / TILE) * (1 + TILE * TILE * 4);
}

interface Inflation {
  limit: number;
  size: number;
  out: Buffer[];
  fail(e: Error): void;
}

export class ZrleDecoder {
  private readonly inflater = zlib.createInflate();
  private current: Inflation | null = null;
  private error: Error | null = null;
  private closed = false;

  constructor() {
    this.inflater.on('data', (c: Buffer) => {
      const cur = this.current;
      if (!cur) return;
      cur.size += c.length;
      if (cur.size > cur.limit) {
        cur.fail(new RfbError('PROTOCOL_ERROR', 'bad_frame', `ZRLE rectangle decompresses to more than ${cur.limit} bytes`));
        return;
      }
      cur.out.push(c);
    });
    // A permanent listener: an 'error' with no listener would be an uncaught exception.
    this.inflater.on('error', (e: Error) => { this.error = e; });
    this.inflater.on('close', () => { this.closed = true; });
  }

  async decode(reader: StreamReader, fb: Framebuffer, r: FbRect, signal?: AbortSignal): Promise<void> {
    fb.check(r);
    const length = await reader.u32(signal);
    // zlib adds a few bytes per 16 KiB block at worst, so a rectangle never needs more than its pixels do.
    if (length > Math.min(MAX_COMPRESSED, maxZrleBytes(r.width, r.height) + COMPRESSED_SLACK)) {
      throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `ZRLE rectangle claims ${length} compressed bytes`);
    }
    const compressed = await reader.bytes(length, signal);
    const raw = await this.inflate(compressed, maxZrleBytes(r.width, r.height));
    paintTiles(new BufferReader(raw), fb, r);
  }

  close(): void {
    this.inflater.destroy();
  }

  /**
   * Feeds one rectangle's compressed bytes and returns everything they decompress to. The server
   * ends each rectangle with a sync flush, so its output is complete once the flush has run. Corrupt
   * input or close() mid-decode emit 'error' or 'close' and never run the flush callback: both
   * settle the call here instead.
   */
  private inflate(data: Uint8Array, limit: number): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      if (this.error) { reject(zlibError(this.error)); return; }
      if (this.closed) { reject(closedError()); return; }
      let settled = false;
      const onError = (e: Error) => cur.fail(zlibError(e));
      const onClose = () => cur.fail(closedError());
      const finish = () => {
        settled = true;
        this.current = null;
        this.inflater.off('error', onError);
        this.inflater.off('close', onClose);
      };
      const cur: Inflation = {
        limit, size: 0, out: [],
        fail: (e) => {
          if (settled) return;
          finish();
          // The stream's state is unknown after a failure: no later rectangle may use it.
          this.error ??= e;
          this.inflater.destroy();
          reject(e);
        },
      };
      this.current = cur;
      this.inflater.once('error', onError);
      this.inflater.once('close', onClose);
      this.inflater.write(data);
      this.inflater.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        // Output pushed while the flush completed is emitted before the next macrotask.
        setImmediate(() => {
          if (settled) return;
          if (this.error) { cur.fail(zlibError(this.error)); return; }
          finish();
          resolve(cur.out.length === 1 ? cur.out[0]! : Buffer.concat(cur.out));
        });
      });
    });
  }
}

function closedError(): RfbError {
  return new RfbError('SESSION_LOST', 'closed', 'the connection was closed while a ZRLE rectangle was being decoded');
}

function zlibError(e: Error): RfbError {
  if (e instanceof RfbError) return e;
  return new RfbError('PROTOCOL_ERROR', 'bad_frame', `ZRLE zlib stream is corrupt: ${e.message}`);
}

function badTile(msg: string): RfbError {
  return new RfbError('PROTOCOL_ERROR', 'bad_frame', `ZRLE: ${msg}`);
}

function paintTiles(br: BufferReader, fb: Framebuffer, r: FbRect): void {
  const stride = fb.width * 4;
  const data = fb.data;
  const palette = new Uint8Array(128 * 3);
  for (let ty = r.y; ty < r.y + r.height; ty += TILE) {
    const th = Math.min(TILE, r.y + r.height - ty);
    for (let tx = r.x; tx < r.x + r.width; tx += TILE) {
      const tw = Math.min(TILE, r.x + r.width - tx);
      const put = (i: number, p: Uint8Array, po: number) => {
        const o = (ty + Math.floor(i / tw)) * stride + (tx + (i % tw)) * 4;
        data[o] = p[po]!; data[o + 1] = p[po + 1]!; data[o + 2] = p[po + 2]!; data[o + 3] = 255;
      };
      const sub = br.u8();
      const n = tw * th;
      if (sub === 0) {
        const px = br.bytes(n * 3);
        for (let i = 0; i < n; i++) put(i, px, i * 3);
      } else if (sub === 1) {
        const px = br.bytes(3);
        fb.fill({ x: tx, y: ty, width: tw, height: th }, px[0]!, px[1]!, px[2]!);
      } else if (sub >= 2 && sub <= 16) {
        palette.set(br.bytes(sub * 3));
        const bits = sub === 2 ? 1 : sub <= 4 ? 2 : 4;
        const rowBytes = Math.ceil((tw * bits) / 8);
        const mask = (1 << bits) - 1;
        for (let row = 0; row < th; row++) {
          const packed = br.bytes(rowBytes);
          for (let col = 0; col < tw; col++) {
            const bit = col * bits;
            const idx = (packed[bit >> 3]! >> (8 - bits - (bit & 7))) & mask;
            if (idx >= sub) throw badTile(`palette index ${idx} of ${sub}`);
            put(row * tw + col, palette, idx * 3);
          }
        }
      } else if (sub === 128) {
        let i = 0;
        while (i < n) {
          const px = br.bytes(3);
          const run = runLength(br);
          if (i + run > n) throw badTile('plain RLE run overruns the tile');
          for (let k = 0; k < run; k++) put(i + k, px, 0);
          i += run;
        }
      } else if (sub >= 130) {
        const size = sub - 128;
        palette.set(br.bytes(size * 3));
        let i = 0;
        while (i < n) {
          const b = br.u8();
          const idx = b & 0x7f;
          if (idx >= size) throw badTile(`palette RLE index ${idx} of ${size}`);
          const run = b & 0x80 ? runLength(br) : 1;
          if (i + run > n) throw badTile('palette RLE run overruns the tile');
          for (let k = 0; k < run; k++) put(i + k, palette, idx * 3);
          i += run;
        }
      } else {
        throw badTile(`unknown tile sub-encoding ${sub}`);
      }
    }
  }
  if (br.remaining() !== 0) throw badTile(`${br.remaining()} bytes left after the last tile`);
}

function runLength(br: BufferReader): number {
  let len = 1;
  let b: number;
  do {
    b = br.u8();
    len += b;
  } while (b === 255);
  return len;
}
