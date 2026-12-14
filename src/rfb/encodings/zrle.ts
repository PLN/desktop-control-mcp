// ZRLE encoding (16): one zlib stream for the whole connection, 64 x 64 tiles (§8.1.4).
//
// With the pixel format of messages.ts a compact pixel (CPIXEL) is 3 bytes: R, G, B.
import zlib from 'node:zlib';
import { RfbError } from '../errors.js';
import type { Framebuffer, FbRect } from '../framebuffer.js';
import { BufferReader, type StreamReader } from '../reader.js';

const TILE = 64;
const MAX_COMPRESSED = 64 * 1024 * 1024;

export class ZrleDecoder {
  private readonly inflater = zlib.createInflate();
  private out: Buffer[] = [];
  private error: Error | null = null;

  constructor() {
    this.inflater.on('data', (c: Buffer) => this.out.push(c));
    this.inflater.on('error', (e: Error) => { this.error = e; });
  }

  async decode(reader: StreamReader, fb: Framebuffer, r: FbRect, signal?: AbortSignal): Promise<void> {
    fb.check(r);
    const length = await reader.u32(signal);
    if (length > MAX_COMPRESSED) {
      throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `ZRLE rectangle claims ${length} compressed bytes`);
    }
    const compressed = await reader.bytes(length, signal);
    const raw = await this.inflate(compressed);
    paintTiles(new BufferReader(raw), fb, r);
  }

  close(): void {
    this.inflater.destroy();
  }

  /**
   * Feeds one rectangle's compressed bytes and returns everything they decompress to. The server
   * ends each rectangle with a sync flush, so its output is complete once the flush has run.
   */
  private inflate(data: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      if (this.error) { reject(zlibError(this.error)); return; }
      this.inflater.write(data);
      this.inflater.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        // Output pushed while the flush completed is emitted before the next macrotask.
        setImmediate(() => {
          if (this.error) { reject(zlibError(this.error)); return; }
          const result = this.out.length === 1 ? this.out[0]! : Buffer.concat(this.out);
          this.out = [];
          resolve(result);
        });
      });
    });
  }
}

function zlibError(e: Error): RfbError {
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
