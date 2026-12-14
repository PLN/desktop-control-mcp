// Pseudo-encodings: metadata rectangles that carry no pixels (§8.1.4).
import type { StreamReader } from '../reader.js';

export interface RfbScreen { id: number; x: number; y: number; width: number; height: number; flags: number }

/** ExtendedDesktopSize (-308) payload: u8 count, 3 padding, then 16 bytes per screen. */
export async function readExtendedDesktopSize(reader: StreamReader, signal?: AbortSignal): Promise<RfbScreen[]> {
  const head = await reader.bytes(4, signal);
  const count = head[0]!;
  const body = await reader.bytes(count * 16, signal);
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const screens: RfbScreen[] = [];
  for (let i = 0; i < count; i++) {
    const o = i * 16;
    screens.push({
      id: v.getUint32(o), x: v.getUint16(o + 4), y: v.getUint16(o + 6),
      width: v.getUint16(o + 8), height: v.getUint16(o + 10), flags: v.getUint32(o + 12),
    });
  }
  return screens;
}

/** Screen lists are compared by geometry and id; flags are unused by the specification. */
export function sameScreens(a: readonly RfbScreen[] | null, b: readonly RfbScreen[] | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  return a.every((s, i) => {
    const t = b[i]!;
    return s.id === t.id && s.x === t.x && s.y === t.y && s.width === t.width && s.height === t.height;
  });
}
