// RFB message numbers and client-to-server encoders (Appendix B).

export const ClientMsg = {
  SetPixelFormat: 0,
  SetEncodings: 2,
  FramebufferUpdateRequest: 3,
  KeyEvent: 4,
  PointerEvent: 5,
  ClientCutText: 6,
  /** QEMU client message; submessage 0 is the extended key event (§8.2.2). */
  Qemu: 255,
} as const;

export const ServerMsg = {
  FramebufferUpdate: 0,
  SetColourMapEntries: 1,
  Bell: 2,
  ServerCutText: 3,
} as const;

export const Encoding = {
  Raw: 0,
  CopyRect: 1,
  ZRLE: 16,
  DesktopSize: -223,
  ExtendedDesktopSize: -308,
  PointerPos: -232,
  Cursor: -239,                 // never requested (§8.1.4, D5)
  QemuPointerMotionChange: -257,
  QemuExtendedKeyEvent: -258,
  QemuLedState: -261,
} as const;

export interface PixelFormat {
  bitsPerPixel: number;
  depth: number;
  bigEndian: boolean;
  trueColour: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
  redShift: number;
  greenShift: number;
  blueShift: number;
}

/** 32 bpp, depth 24, little-endian, true colour, shifts R 0, G 8, B 16: wire bytes are R, G, B, X. */
export const RGBX_FORMAT: PixelFormat = {
  bitsPerPixel: 32, depth: 24, bigEndian: false, trueColour: true,
  redMax: 255, greenMax: 255, blueMax: 255, redShift: 0, greenShift: 8, blueShift: 16,
};

export function encodePixelFormat(pf: PixelFormat): Uint8Array {
  const b = new Uint8Array(16);
  const v = new DataView(b.buffer);
  b[0] = pf.bitsPerPixel; b[1] = pf.depth; b[2] = pf.bigEndian ? 1 : 0; b[3] = pf.trueColour ? 1 : 0;
  v.setUint16(4, pf.redMax); v.setUint16(6, pf.greenMax); v.setUint16(8, pf.blueMax);
  b[10] = pf.redShift; b[11] = pf.greenShift; b[12] = pf.blueShift;
  return b;
}

export function decodePixelFormat(b: Uint8Array): PixelFormat {
  const v = new DataView(b.buffer, b.byteOffset, 16);
  return {
    bitsPerPixel: b[0]!, depth: b[1]!, bigEndian: b[2] !== 0, trueColour: b[3] !== 0,
    redMax: v.getUint16(4), greenMax: v.getUint16(6), blueMax: v.getUint16(8),
    redShift: b[10]!, greenShift: b[11]!, blueShift: b[12]!,
  };
}

export function setPixelFormat(pf: PixelFormat): Uint8Array {
  const b = new Uint8Array(20);
  b[0] = ClientMsg.SetPixelFormat;
  b.set(encodePixelFormat(pf), 4);
  return b;
}

export function setEncodings(list: readonly number[]): Uint8Array {
  const b = new Uint8Array(4 + 4 * list.length);
  const v = new DataView(b.buffer);
  b[0] = ClientMsg.SetEncodings;
  v.setUint16(2, list.length);
  list.forEach((e, i) => v.setInt32(4 + 4 * i, e));
  return b;
}

export function framebufferUpdateRequest(incremental: boolean, x: number, y: number, w: number, h: number): Uint8Array {
  const b = new Uint8Array(10);
  const v = new DataView(b.buffer);
  b[0] = ClientMsg.FramebufferUpdateRequest;
  b[1] = incremental ? 1 : 0;
  v.setUint16(2, x); v.setUint16(4, y); v.setUint16(6, w); v.setUint16(8, h);
  return b;
}

export function keyEvent(down: boolean, keysym: number): Uint8Array {
  const b = new Uint8Array(8);
  b[0] = ClientMsg.KeyEvent;
  b[1] = down ? 1 : 0;
  new DataView(b.buffer).setUint32(4, keysym >>> 0);
  return b;
}

/**
 * QEMU extended key event: u8 255, u8 0 (submessage), u16 down, u32 keysym, u32 keycode. The keycode is
 * the QEMU key number (XT set-1 make code, bit 7 for 0xE0 keys); the keysym is always the key's real
 * keysym, which QEMU uses instead when the VM has an explicit keyboard layout (§8.2.2).
 */
export function qemuExtendedKeyEvent(down: boolean, keysym: number, keycode: number): Uint8Array {
  const b = new Uint8Array(12);
  const v = new DataView(b.buffer);
  b[0] = ClientMsg.Qemu;
  b[1] = 0;
  v.setUint16(2, down ? 1 : 0);
  v.setUint32(4, keysym >>> 0);
  v.setUint32(8, keycode >>> 0);
  return b;
}

export function pointerEvent(mask: number, x: number, y: number): Uint8Array {
  const b = new Uint8Array(6);
  const v = new DataView(b.buffer);
  b[0] = ClientMsg.PointerEvent;
  b[1] = mask & 0xff;
  v.setUint16(2, x); v.setUint16(4, y);
  return b;
}

/** Latin-1 bytes; the caller has already refused or replaced what Latin-1 cannot carry. */
export function clientCutText(latin1: Uint8Array): Uint8Array {
  const b = new Uint8Array(8 + latin1.length);
  b[0] = ClientMsg.ClientCutText;
  new DataView(b.buffer).setUint32(4, latin1.length);
  b.set(latin1, 8);
  return b;
}

export function latin1Encode(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0xff) throw new RangeError(`character at ${i} is outside Latin-1`);
    out[i] = c;
  }
  return out;
}

export function latin1Decode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}
