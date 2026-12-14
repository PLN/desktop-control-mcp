// Opens an RfbConnection to a mock server.
import { RfbConnection, type RfbConnectionOptions } from '../../src/rfb/connection.js';
import { Encoding } from '../../src/rfb/messages.js';
import { TcpStream } from '../../src/rfb/tcp-stream.js';
import type { MockRfbServer } from './mock-rfb-server.js';

export const ENCODINGS = [Encoding.ZRLE, Encoding.CopyRect, Encoding.Raw, Encoding.DesktopSize, Encoding.ExtendedDesktopSize, Encoding.PointerPos];

export async function openConn(mock: MockRfbServer, o: Partial<Omit<RfbConnectionOptions, 'stream'>> = {}): Promise<RfbConnection> {
  const stream = await TcpStream.connect('127.0.0.1', mock.port, { timeoutMs: 2000 });
  return RfbConnection.open({
    stream, shared: true, encodings: ENCODINGS, latencyHintMs: 40, maxFramebufferPixels: 33_177_600, ...o,
  });
}

/** RGB of a pixel of an RGBA buffer. */
export function rgb(data: Uint8Array, width: number, x: number, y: number): [number, number, number] {
  const o = (y * width + x) * 4;
  return [data[o]!, data[o + 1]!, data[o + 2]!];
}

/** Asserts that a captured frame equals the mock's framebuffer, pixel for pixel. */
export function sameAsMock(data: Uint8Array, mock: MockRfbServer): boolean {
  for (let i = 0; i < mock.width * mock.height; i++) {
    const o = i * 4;
    if (data[o] !== mock.fb[o] || data[o + 1] !== mock.fb[o + 1] || data[o + 2] !== mock.fb[o + 2]) return false;
  }
  return true;
}
