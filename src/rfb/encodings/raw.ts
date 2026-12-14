// Raw encoding (0): width x height x 4 bytes of R, G, B, X.
import type { Framebuffer, FbRect } from '../framebuffer.js';
import type { StreamReader } from '../reader.js';

export async function decodeRaw(reader: StreamReader, fb: Framebuffer, r: FbRect, signal?: AbortSignal): Promise<void> {
  fb.check(r);
  if (r.width === 0 || r.height === 0) return;
  const data = await reader.bytes(r.width * r.height * 4, signal);
  fb.putRgbx(r, data);
}
