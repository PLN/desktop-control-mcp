// Network-byte-order readers (§8.1.1): StreamReader over a ByteStream, BufferReader over bytes.
import type { ByteStream } from './byte-stream.js';
import { RfbError } from './errors.js';

/** Reads big-endian fields from a ByteStream and counts the bytes it has consumed. */
export class StreamReader {
  consumed = 0;
  constructor(readonly stream: ByteStream) {}

  async bytes(n: number, signal?: AbortSignal): Promise<Uint8Array> {
    const b = await this.stream.read(n, signal);
    this.consumed += n;
    return b;
  }
  async u8(signal?: AbortSignal): Promise<number> { return (await this.bytes(1, signal))[0]!; }
  async u16(signal?: AbortSignal): Promise<number> { const b = await this.bytes(2, signal); return (b[0]! << 8) | b[1]!; }
  async u32(signal?: AbortSignal): Promise<number> { const b = await this.bytes(4, signal); return new DataView(b.buffer, b.byteOffset, 4).getUint32(0); }
  async s32(signal?: AbortSignal): Promise<number> { const b = await this.bytes(4, signal); return new DataView(b.buffer, b.byteOffset, 4).getInt32(0); }
  /** Bytes the peer has sent that this reader has not consumed yet. */
  unread(): number { return this.stream.bytesReceived - this.consumed; }
}

/** Reads big-endian fields from an in-memory buffer; running past the end is a bad frame. */
export class BufferReader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  private need(n: number): void {
    if (this.pos + n > this.buf.length) {
      throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `truncated data: needed ${n} bytes at offset ${this.pos} of ${this.buf.length}`);
    }
  }
  remaining(): number { return this.buf.length - this.pos; }
  u8(): number { this.need(1); return this.buf[this.pos++]!; }
  u16(): number { this.need(2); const v = (this.buf[this.pos]! << 8) | this.buf[this.pos + 1]!; this.pos += 2; return v; }
  u32(): number { this.need(4); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).getUint32(0); this.pos += 4; return v; }
  s32(): number { this.need(4); const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).getInt32(0); this.pos += 4; return v; }
  bytes(n: number): Uint8Array { this.need(n); const v = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return v; }
}
