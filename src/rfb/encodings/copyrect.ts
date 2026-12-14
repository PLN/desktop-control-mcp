// CopyRect encoding (1): u16 source x, u16 source y. Overlapping moves are safe (Framebuffer.copy).
import type { Framebuffer, FbRect } from '../framebuffer.js';
import type { StreamReader } from '../reader.js';

export async function decodeCopyRect(reader: StreamReader, fb: Framebuffer, r: FbRect, signal?: AbortSignal): Promise<void> {
  fb.check(r);
  const sx = await reader.u16(signal);
  const sy = await reader.u16(signal);
  fb.copy({ x: sx, y: sy }, r);
}
