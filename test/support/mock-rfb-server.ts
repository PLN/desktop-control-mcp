// The server side of RFB 3.8, in process on a loopback socket (§16.1). Tests paint a scripted
// framebuffer, choose encodings and faults, and assert on the exact client messages.
//
// The VncAuth check uses Node's own des-ede3-ecb (K||K||K is single DES), independent of src/rfb/des.ts.
import crypto from 'node:crypto';
import net from 'node:net';
import zlib from 'node:zlib';

/**
 * none-fail: security type None is chosen, then SecurityResult reports a failure. vencrypt: only
 * VeNCrypt (19) with the Plain subtype; vnc-vencrypt: VncAuth (2) and VeNCrypt (19) both offered.
 */
export type MockSecurity = 'none' | 'vnc' | 'refuse' | 'too-many' | 'rfb33' | 'none-fail' | 'vencrypt' | 'vnc-vencrypt';
export type ZrleSub = 'auto' | 'raw' | 'solid' | 'packed' | 'plain-rle' | 'palette-rle';
export interface MockScreen { id: number; x: number; y: number; width: number; height: number; flags: number }
export interface Rect { x: number; y: number; width: number; height: number }

export type ClientMessage =
  | { type: 'pixelformat'; bpp: number; depth: number; bigEndian: boolean; trueColour: boolean; shifts: [number, number, number] }
  | { type: 'encodings'; list: number[] }
  | { type: 'fbur'; incremental: boolean; x: number; y: number; width: number; height: number }
  | { type: 'key'; down: boolean; keysym: number }
  | { type: 'pointer'; mask: number; x: number; y: number }
  | { type: 'cut'; text: string }
  /** QEMU extended key event (type 255, submessage 0). */
  | { type: 'qemukey'; down: boolean; keysym: number; keycode: number };

/** One rectangle of an explicit update. */
export type MockRect =
  | { kind: 'raw'; rect: Rect }
  | { kind: 'copyrect'; rect: Rect; srcX: number; srcY: number }
  | { kind: 'zrle'; rect: Rect; sub?: ZrleSub }
  | { kind: 'desktopsize'; width: number; height: number }
  | { kind: 'eds'; width: number; height: number; status?: number; screens: MockScreen[] }
  | { kind: 'pointerpos'; x: number; y: number }
  | { kind: 'led'; state: number }
  /** QEMU Pointer Motion Change (-257): x is 1 for absolute, 0 for relative. */
  | { kind: 'pointermode'; mode: 'absolute' | 'relative' }
  /** QEMU Extended Key Event acknowledgement (-258). */
  | { kind: 'qemukeys' };

export interface MockRfbOptions {
  width: number;
  height: number;
  name?: string;
  security?: MockSecurity;
  password?: string;
  refuseReason?: string;
  /** Encoding of automatic answers. */
  encoding?: 'raw' | 'zrle';
  zrleSub?: ZrleSub;
  screens?: MockScreen[];
  /** VeNCrypt Plain credentials the server accepts. */
  plain?: { username: string; password: string };
  /**
   * QEMU mode: SetEncodings with -308, -258, -257 or -261 is acknowledged as QEMU does, each in a
   * FramebufferUpdate of its own, in that order. pointer is the guest's device mode; leds the LED bits
   * (bit 0 scroll, bit 1 num, bit 2 caps). extendedKeys false: no -258 acknowledgement; pointerAck
   * false: no -257 one. ackGapMs: a pause before each acknowledgement after the first.
   */
  qemu?: { pointer: 'absolute' | 'relative'; leds?: number; extendedKeys?: boolean; pointerAck?: boolean; ackGapMs?: number };
}

const enc = {
  Raw: 0, CopyRect: 1, ZRLE: 16, DesktopSize: -223, ExtendedDesktopSize: -308, PointerPos: -232,
  QemuPointerMotion: -257, QemuExtendedKey: -258, QemuLed: -261,
} as const;

function u16(n: number): Buffer { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }
function u32(n: number): Buffer { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; }
function s32(n: number): Buffer { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; }
function rectHeader(x: number, y: number, w: number, h: number, e: number): Buffer {
  return Buffer.concat([u16(x), u16(y), u16(w), u16(h), s32(e)]);
}

function reverseBits(b: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) if (b & (1 << i)) r |= 1 << (7 - i);
  return r;
}

/** The expected VncAuth response, computed with OpenSSL's DES. */
export function expectedVncResponse(password: string, challenge: Uint8Array): Buffer {
  const key = Buffer.alloc(8);
  for (let i = 0; i < 8 && i < password.length; i++) key[i] = reverseBits(password.charCodeAt(i) & 0xff);
  const c = crypto.createCipheriv('des-ede3-ecb', Buffer.concat([key, key, key]), null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(challenge), c.final()]);
}

/** Byte-at-a-time reader over a socket. */
class SocketReader {
  private chunks: Buffer[] = [];
  private len = 0;
  private waiter: (() => void) | null = null;
  ended = false;
  constructor(sock: net.Socket) {
    sock.on('data', (d: Buffer) => { this.chunks.push(d); this.len += d.length; this.waiter?.(); });
    const end = () => { this.ended = true; this.waiter?.(); };
    sock.on('end', end);
    sock.on('close', end);
    sock.on('error', end);
  }
  async read(n: number): Promise<Buffer> {
    while (this.len < n) {
      if (this.ended) throw new Error('client went away');
      await new Promise<void>((r) => { this.waiter = r; });
      this.waiter = null;
    }
    const all = Buffer.concat(this.chunks);
    this.chunks = [all.subarray(n)];
    this.len -= n;
    return all.subarray(0, n);
  }
}

class Conn {
  pf = { shifts: [0, 8, 16] as [number, number, number], bigEndian: false };
  deflate: zlib.Deflate | null = null;
  incrementalPending = false;
  held: Buffer[] = [];
  tail: Buffer | null = null;
  /** Builds and writes run one after another: ZRLE shares one deflate stream per connection. */
  chain: Promise<unknown> = Promise.resolve();
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }
  constructor(readonly sock: net.Socket) {}
}

export class MockRfbServer {
  readonly messages: ClientMessage[] = [];
  /** Called with every client message as it is recorded (a test's model of the machine reacts here). */
  onMessage: ((m: ClientMessage) => void) | null = null;
  /** Authentication attempts and their outcome. */
  readonly auth: { ok: boolean; type?: 'plain'; username?: string }[] = [];
  width: number;
  height: number;
  fb: Uint8Array;
  screens: MockScreen[];
  encoding: 'raw' | 'zrle';
  zrleSub: ZrleSub;
  /** Answer each non-incremental request with pixels plus −308 for the current size and screens. */
  edsOnFull = false;
  /** With edsOnFull: the −308 goes in an update of its own, before the one with the pixels. */
  edsSeparate = false;
  /** Ignore non-incremental requests (a stalled first frame). */
  ignoreFull = false;
  /** Queue answers to incremental requests until releaseHeld(). */
  holdIncremental = false;
  /**
   * Queue answers to non-incremental requests, built from the framebuffer as it is now; they go out
   * ahead of the next answer (or with releaseHeld()).
   */
  holdFull = false;
  connections = 0;
  /** Connections that completed the handshake (ServerInit sent). */
  initialized = 0;
  readonly sockets = new Set<Conn>();
  private readonly raw = new Set<net.Socket>();
  private dirty: Rect | null = null;
  private waiters: (() => void)[] = [];

  private constructor(private readonly server: net.Server, readonly opts: MockRfbOptions) {
    this.width = opts.width;
    this.height = opts.height;
    this.fb = new Uint8Array(opts.width * opts.height * 4);
    this.screens = opts.screens ?? [{ id: 1, x: 0, y: 0, width: opts.width, height: opts.height, flags: 0 }];
    this.encoding = opts.encoding ?? 'raw';
    this.zrleSub = opts.zrleSub ?? 'auto';
  }

  static async start(opts: MockRfbOptions): Promise<MockRfbServer> {
    const server = net.createServer();
    const mock = new MockRfbServer(server, opts);
    server.on('connection', (s) => { void mock.serve(s); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return mock;
  }

  get port(): number { return (this.server.address() as net.AddressInfo).port; }

  /* ---- painting ------------------------------------------------------------------------------ */

  /** Paints a rectangle (a colour, or a function of the pixel) and marks it dirty. */
  paint(r: Rect, colour: [number, number, number] | ((x: number, y: number) => [number, number, number])): void {
    for (let y = r.y; y < r.y + r.height; y++) {
      for (let x = r.x; x < r.x + r.width; x++) {
        const [cr, cg, cb] = typeof colour === 'function' ? colour(x, y) : colour;
        const o = (y * this.width + x) * 4;
        this.fb[o] = cr; this.fb[o + 1] = cg; this.fb[o + 2] = cb; this.fb[o + 3] = 255;
      }
    }
    this.markDirty(r);
  }

  pixel(x: number, y: number): [number, number, number] {
    const o = (y * this.width + x) * 4;
    return [this.fb[o]!, this.fb[o + 1]!, this.fb[o + 2]!];
  }

  private markDirty(r: Rect): void {
    if (!this.dirty) this.dirty = { ...r };
    else {
      const x0 = Math.min(this.dirty.x, r.x), y0 = Math.min(this.dirty.y, r.y);
      const x1 = Math.max(this.dirty.x + this.dirty.width, r.x + r.width), y1 = Math.max(this.dirty.y + this.dirty.height, r.y + r.height);
      this.dirty = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }
    for (const c of this.sockets) if (c.incrementalPending) void this.answerIncremental(c);
  }

  /** Resizes the framebuffer (contents cleared) and tells clients through DesktopSize or ExtendedDesktopSize. */
  async resize(width: number, height: number, via: 'desktopsize' | 'eds', screens?: MockScreen[]): Promise<void> {
    this.width = width;
    this.height = height;
    this.fb = new Uint8Array(width * height * 4);
    this.screens = screens ?? [{ id: 1, x: 0, y: 0, width, height, flags: 0 }];
    this.dirty = null;
    const rect: MockRect = via === 'desktopsize' ? { kind: 'desktopsize', width, height } : { kind: 'eds', width, height, screens: this.screens };
    await this.sendUpdate([rect]);
  }

  /* ---- explicit sends ------------------------------------------------------------------------ */

  /** Sends one FramebufferUpdate with exactly these rectangles to every client. */
  async sendUpdate(rects: readonly MockRect[]): Promise<void> {
    await Promise.all([...this.sockets].map((c) => c.serial(async () => this.write(c, await this.buildUpdate(c, rects)))));
  }

  async buildUpdateFor(rects: readonly MockRect[]): Promise<Buffer> {
    const c = [...this.sockets][0];
    if (!c) throw new Error('no client');
    return c.serial(() => this.buildUpdate(c, rects));
  }

  /**
   * One ZRLE rectangle whose decompressed payload is exactly these bytes, compressed through the
   * connection's own zlib stream (faults: payloads larger than the rectangle can hold).
   */
  async sendZrlePayload(rect: Rect, payload: Buffer): Promise<void> {
    await Promise.all([...this.sockets].map((c) => c.serial(async () => {
      const compressed = await this.compress(c, payload);
      this.write(c, Buffer.concat([Buffer.from([0, 0]), u16(1), rectHeader(rect.x, rect.y, rect.width, rect.height, enc.ZRLE), u32(compressed.length), compressed]));
    })));
  }

  /** ServerCutText (type 3) with Latin-1 text, to every client. */
  sendCutText(text: string): void {
    const body = Buffer.from(text, 'latin1');
    this.sendRaw(Buffer.concat([Buffer.from([3, 0, 0, 0]), u32(body.length), body]));
  }

  cuts(): string[] {
    return this.messages.filter((m): m is Extract<ClientMessage, { type: 'cut' }> => m.type === 'cut').map((m) => m.text);
  }

  /** Raw bytes to every client (faults: unknown message types, partial rectangles). */
  sendRaw(bytes: Uint8Array): void {
    for (const c of this.sockets) c.sock.write(bytes);
  }

  /** Sends the queued answers to incremental requests. With splitAt, only the first bytes now. */
  releaseHeld(splitAt?: number): void {
    for (const c of this.sockets) {
      const all = Buffer.concat(c.held);
      c.held = [];
      if (splitAt !== undefined && splitAt < all.length) {
        c.sock.write(all.subarray(0, splitAt));
        c.tail = all.subarray(splitAt);
      } else {
        c.sock.write(all);
      }
    }
  }

  /** Sends what releaseHeld(splitAt) kept back. */
  flushTail(): void {
    for (const c of this.sockets) if (c.tail) { c.sock.write(c.tail); c.tail = null; }
  }

  heldCount(): number {
    let n = 0;
    for (const c of this.sockets) n += c.held.length;
    return n;
  }

  /** QEMU mode: the guest switched its pointing device; announced through -257 to clients that asked. */
  async setPointerMode(mode: 'absolute' | 'relative'): Promise<void> {
    if (!this.opts.qemu) throw new Error('mock: not in QEMU mode');
    this.opts.qemu.pointer = mode;
    await this.sendUpdate([{ kind: 'pointermode', mode }]);
  }

  /** QEMU mode: new LED state, announced through -261. */
  async setLeds(state: number): Promise<void> {
    if (!this.opts.qemu) throw new Error('mock: not in QEMU mode');
    this.opts.qemu.leds = state;
    await this.sendUpdate([{ kind: 'led', state }]);
  }

  qemuKeys(): { down: boolean; keysym: number; keycode: number }[] {
    return this.messages.filter((m): m is Extract<ClientMessage, { type: 'qemukey' }> => m.type === 'qemukey').map(({ down, keysym, keycode }) => ({ down, keysym, keycode }));
  }

  /** Destroys every client connection. */
  kick(): void {
    for (const s of this.raw) s.destroy();
  }

  async close(): Promise<void> {
    this.kick();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Resolves when pred holds over the recorded messages. */
  async waitFor(pred: (m: readonly ClientMessage[]) => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pred(this.messages)) {
      if (Date.now() > deadline) throw new Error(`mock: condition not met within ${timeoutMs} ms; messages: ${JSON.stringify(this.messages.slice(-10))}`);
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 20); });
    }
  }

  keys(): { down: boolean; keysym: number }[] {
    return this.messages.filter((m): m is Extract<ClientMessage, { type: 'key' }> => m.type === 'key').map(({ down, keysym }) => ({ down, keysym }));
  }

  pointers(): { mask: number; x: number; y: number }[] {
    return this.messages.filter((m): m is Extract<ClientMessage, { type: 'pointer' }> => m.type === 'pointer').map(({ mask, x, y }) => ({ mask, x, y }));
  }

  requests(): Extract<ClientMessage, { type: 'fbur' }>[] {
    return this.messages.filter((m): m is Extract<ClientMessage, { type: 'fbur' }> => m.type === 'fbur');
  }

  /* ---- protocol ------------------------------------------------------------------------------ */

  private record(m: ClientMessage): void {
    this.messages.push(m);
    this.onMessage?.(m);
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  private write(c: Conn, data: Buffer): void {
    if (c.tail) { c.sock.write(c.tail); c.tail = null; }
    c.sock.write(data);
  }

  private async serve(sock: net.Socket): Promise<void> {
    sock.setNoDelay(true);
    sock.on('error', () => {});
    this.raw.add(sock);
    sock.on('close', () => this.raw.delete(sock));
    this.connections++;
    const rd = new SocketReader(sock);
    const c = new Conn(sock);
    try {
      const sec = this.opts.security ?? 'none';
      if (sec === 'rfb33') {
        sock.write('RFB 003.003\n');
        await rd.read(12);
        sock.end();
        return;
      }
      sock.write('RFB 003.008\n');
      await rd.read(12);
      if (sec === 'refuse') {
        const reason = Buffer.from(this.opts.refuseReason ?? 'connections are not accepted now', 'latin1');
        sock.end(Buffer.concat([Buffer.from([0]), u32(reason.length), reason]));
        return;
      }
      const types = sec === 'none' || sec === 'none-fail' ? [1] : sec === 'vencrypt' ? [19] : sec === 'vnc-vencrypt' ? [2, 19] : [2];
      sock.write(Buffer.from([types.length, ...types]));
      const chosen = (await rd.read(1))[0]!;
      if (!types.includes(chosen)) { sock.end(); return; }
      if (chosen === 19) {
        if (!(await this.veNCryptPlain(sock, rd))) return;
      } else if (chosen === 2) {
        const challenge = crypto.randomBytes(16);
        sock.write(challenge);
        const response = await rd.read(16);
        const ok = (sec === 'vnc' || sec === 'vnc-vencrypt') && expectedVncResponse(this.opts.password ?? '', challenge).equals(response);
        this.auth.push({ ok });
        if (!ok) {
          const reason = Buffer.from(sec === 'too-many' ? 'Too many authentication failures' : 'Authentication failed', 'latin1');
          sock.end(Buffer.concat([u32(1), u32(reason.length), reason]));
          return;
        }
      }
      if (sec === 'none-fail') {
        const reason = Buffer.from('this server accepts no connections now', 'latin1');
        sock.end(Buffer.concat([u32(1), u32(reason.length), reason]));
        return;
      }
      sock.write(u32(0));
      await rd.read(1);                                     // ClientInit: shared flag
      const name = Buffer.from(this.opts.name ?? 'mock', 'latin1');
      // Native format: 32 bpp, depth 24, little-endian, shifts 16/8/0 (the client replaces it).
      const pf = Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]);
      sock.write(Buffer.concat([u16(this.width), u16(this.height), pf, u32(name.length), name]));
      this.initialized++;
      this.sockets.add(c);
      sock.on('close', () => { this.sockets.delete(c); c.deflate?.destroy(); });
      await this.messageLoop(c, rd);
    } catch {
      sock.destroy();
    }
  }

  /** VeNCrypt 0.2 with the Plain subtype (256) only. Returns false after a failure was sent. */
  private async veNCryptPlain(sock: net.Socket, rd: SocketReader): Promise<boolean> {
    sock.write(Buffer.from([0, 2]));
    const v = await rd.read(2);
    if (v[0] !== 0 || v[1] !== 2) { sock.end(Buffer.from([1])); return false; }
    sock.write(Buffer.concat([Buffer.from([0, 1]), u32(256)]));
    const sub = (await rd.read(4)).readUInt32BE(0);
    // Plain has no acceptance byte (only the TLS subtypes do): the credentials follow at once.
    if (sub !== 256) { sock.end(); return false; }
    const lens = await rd.read(8);
    const username = (await rd.read(lens.readUInt32BE(0))).toString('utf8');
    const password = (await rd.read(lens.readUInt32BE(4))).toString('utf8');
    const want = this.opts.plain;
    const ok = !!want && want.username === username && want.password === password;
    this.auth.push({ ok, type: 'plain', username });
    if (!ok) {
      const reason = Buffer.from('Authentication failed', 'latin1');
      sock.end(Buffer.concat([u32(1), u32(reason.length), reason]));
      return false;
    }
    return true;
  }

  private async messageLoop(c: Conn, rd: SocketReader): Promise<void> {
    for (;;) {
      const type = (await rd.read(1))[0];
      switch (type) {
        case 0: {
          const b = await rd.read(19);
          const p = b.subarray(3);
          c.pf = { shifts: [p[10]!, p[11]!, p[12]!], bigEndian: p[2] !== 0 };
          this.record({ type: 'pixelformat', bpp: p[0]!, depth: p[1]!, bigEndian: p[2] !== 0, trueColour: p[3] !== 0, shifts: [p[10]!, p[11]!, p[12]!] });
          break;
        }
        case 2: {
          const b = await rd.read(3);
          const n = b.readUInt16BE(1);
          const list = await rd.read(n * 4);
          const out: number[] = [];
          for (let i = 0; i < n; i++) out.push(list.readInt32BE(i * 4));
          this.record({ type: 'encodings', list: out });
          const q = this.opts.qemu;
          if (q) {
            // QEMU acknowledges its pseudo-encodings right away, each in an update of its own.
            const acks: MockRect[] = [];
            if (out.includes(enc.ExtendedDesktopSize)) acks.push({ kind: 'eds', width: this.width, height: this.height, screens: this.screens });
            if (out.includes(enc.QemuExtendedKey) && q.extendedKeys !== false) acks.push({ kind: 'qemukeys' });
            if (out.includes(enc.QemuPointerMotion) && q.pointerAck !== false) acks.push({ kind: 'pointermode', mode: q.pointer });
            if (out.includes(enc.QemuLed)) acks.push({ kind: 'led', state: q.leds ?? 0 });
            const gap = q.ackGapMs ?? 0;
            const send = async () => {
              for (const [i, a] of acks.entries()) {
                if (i > 0 && gap > 0) await new Promise((r) => setTimeout(r, gap));
                if (c.sock.destroyed) return;
                await c.serial(async () => this.write(c, await this.buildUpdate(c, [a])));
              }
            };
            // As QEMU: the acknowledgements go out before the next client message is handled.
            await send();
          }
          break;
        }
        case 3: {
          const b = await rd.read(9);
          const m = { type: 'fbur' as const, incremental: b[0] !== 0, x: b.readUInt16BE(1), y: b.readUInt16BE(3), width: b.readUInt16BE(5), height: b.readUInt16BE(7) };
          this.record(m);
          if (m.incremental) {
            c.incrementalPending = true;
            if (this.dirty) await this.answerIncremental(c);
          } else if (!this.ignoreFull) {
            await this.answerFull(c, m);
          }
          break;
        }
        case 4: {
          const b = await rd.read(7);
          this.record({ type: 'key', down: b[0] !== 0, keysym: b.readUInt32BE(3) });
          break;
        }
        case 5: {
          const b = await rd.read(5);
          this.record({ type: 'pointer', mask: b[0]!, x: b.readUInt16BE(1), y: b.readUInt16BE(3) });
          break;
        }
        case 6: {
          const b = await rd.read(7);
          const text = await rd.read(b.readUInt32BE(3));
          this.record({ type: 'cut', text: text.toString('latin1') });
          break;
        }
        case 255: {
          const b = await rd.read(11);
          if (b[0] !== 0 || !this.opts.qemu) { c.sock.destroy(); return; }
          this.record({ type: 'qemukey', down: b.readUInt16BE(1) !== 0, keysym: b.readUInt32BE(3), keycode: b.readUInt32BE(7) });
          break;
        }
        default:
          c.sock.destroy();
          return;
      }
    }
  }

  private answerFull(c: Conn, m: Rect): Promise<void> {
    return c.serial(() => this.answerFullNow(c, m));
  }

  private async answerFullNow(c: Conn, m: Rect): Promise<void> {
    const r = clip(m, this.width, this.height);
    const d = this.dirty;
    if (d && r && d.x >= r.x && d.y >= r.y && d.x + d.width <= r.x + r.width && d.y + d.height <= r.y + r.height) this.dirty = null;
    const rects: MockRect[] = [];
    if (r) rects.push(this.encoding === 'zrle' ? { kind: 'zrle', rect: r, sub: this.zrleSub } : { kind: 'raw', rect: r });
    const eds: MockRect = { kind: 'eds', width: this.width, height: this.height, screens: this.screens };
    if (this.edsOnFull && !this.edsSeparate) rects.push(eds);
    if (this.holdFull) {
      if (this.edsOnFull && this.edsSeparate) c.held.push(await this.buildUpdate(c, [eds]));
      c.held.push(await this.buildUpdate(c, rects));
      return;
    }
    // Answers already queued for this client go first: the server writes its socket in order.
    if (c.held.length) this.releaseHeldFor(c);
    if (this.edsOnFull && this.edsSeparate) this.write(c, await this.buildUpdate(c, [eds]));
    this.write(c, await this.buildUpdate(c, rects));
  }

  private releaseHeldFor(c: Conn): void {
    const all = Buffer.concat(c.held);
    c.held = [];
    this.write(c, all);
  }

  private async answerIncremental(c: Conn): Promise<void> {
    const d = this.dirty && clip(this.dirty, this.width, this.height);
    if (!d || !c.incrementalPending) return;
    c.incrementalPending = false;
    this.dirty = null;
    await c.serial(() => this.answerIncrementalNow(c, d));
  }

  private async answerIncrementalNow(c: Conn, d: Rect): Promise<void> {
    const bytes = await this.buildUpdate(c, [this.encoding === 'zrle' ? { kind: 'zrle', rect: d, sub: this.zrleSub } : { kind: 'raw', rect: d }]);
    if (this.holdIncremental) c.held.push(bytes);
    else this.write(c, bytes);
  }

  private async buildUpdate(c: Conn, rects: readonly MockRect[]): Promise<Buffer> {
    const parts: Buffer[] = [Buffer.from([0, 0]), u16(rects.length)];
    for (const r of rects) {
      switch (r.kind) {
        case 'raw': {
          const { x, y, width, height } = r.rect;
          parts.push(rectHeader(x, y, width, height, enc.Raw));
          const px = Buffer.alloc(width * height * 4);
          let o = 0;
          for (let yy = y; yy < y + height; yy++) for (let xx = x; xx < x + width; xx++) { px.writeUInt32LE(this.pixelValue(c, xx, yy), o); o += 4; }
          parts.push(px);
          break;
        }
        case 'copyrect': {
          const { x, y, width, height } = r.rect;
          const copy = new Uint8Array(width * height * 4);
          for (let yy = 0; yy < height; yy++) copy.set(this.fb.subarray(((r.srcY + yy) * this.width + r.srcX) * 4, ((r.srcY + yy) * this.width + r.srcX + width) * 4), yy * width * 4);
          for (let yy = 0; yy < height; yy++) this.fb.set(copy.subarray(yy * width * 4, (yy + 1) * width * 4), ((y + yy) * this.width + x) * 4);
          parts.push(rectHeader(x, y, width, height, enc.CopyRect), u16(r.srcX), u16(r.srcY));
          break;
        }
        case 'zrle': {
          const { x, y, width, height } = r.rect;
          const payload = this.zrlePayload(c, r.rect, r.sub ?? 'auto');
          const compressed = await this.compress(c, payload);
          parts.push(rectHeader(x, y, width, height, enc.ZRLE), u32(compressed.length), compressed);
          break;
        }
        case 'desktopsize':
          parts.push(rectHeader(0, 0, r.width, r.height, enc.DesktopSize));
          break;
        case 'eds': {
          parts.push(rectHeader(0, r.status ?? 0, r.width, r.height, enc.ExtendedDesktopSize));
          parts.push(Buffer.from([r.screens.length, 0, 0, 0]));
          for (const s of r.screens) parts.push(u32(s.id), u16(s.x), u16(s.y), u16(s.width), u16(s.height), u32(s.flags));
          break;
        }
        case 'pointerpos':
          parts.push(rectHeader(r.x, r.y, 0, 0, enc.PointerPos));
          break;
        case 'led':
          parts.push(rectHeader(0, 0, 0, 0, enc.QemuLed), Buffer.from([r.state]));
          break;
        case 'pointermode':
          parts.push(rectHeader(r.mode === 'absolute' ? 1 : 0, 0, this.width, this.height, enc.QemuPointerMotion));
          break;
        case 'qemukeys':
          parts.push(rectHeader(0, 0, 0, 0, enc.QemuExtendedKey));
          break;
      }
    }
    return Buffer.concat(parts);
  }

  private pixelValue(c: Conn, x: number, y: number): number {
    const o = (y * this.width + x) * 4;
    const [rs, gs, bs] = c.pf.shifts;
    return ((this.fb[o]! << rs) | (this.fb[o + 1]! << gs) | (this.fb[o + 2]! << bs)) >>> 0;
  }

  /** CPIXEL: the three low bytes of the little-endian pixel. */
  private cpixel(c: Conn, x: number, y: number): Buffer {
    const v = this.pixelValue(c, x, y);
    return Buffer.from([v & 255, (v >>> 8) & 255, (v >>> 16) & 255]);
  }

  private zrlePayload(c: Conn, r: Rect, sub: ZrleSub): Buffer {
    const out: Buffer[] = [];
    for (let ty = r.y; ty < r.y + r.height; ty += 64) {
      const th = Math.min(64, r.y + r.height - ty);
      for (let tx = r.x; tx < r.x + r.width; tx += 64) {
        const tw = Math.min(64, r.x + r.width - tx);
        const px: Buffer[] = [];
        for (let yy = ty; yy < ty + th; yy++) for (let xx = tx; xx < tx + tw; xx++) px.push(this.cpixel(c, xx, yy));
        out.push(encodeTile(px, tw, th, sub));
      }
    }
    return Buffer.concat(out);
  }

  private compress(c: Conn, data: Buffer): Promise<Buffer> {
    if (!c.deflate) c.deflate = zlib.createDeflate();
    const d = c.deflate;
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      const on = (b: Buffer) => chunks.push(b);
      d.on('data', on);
      d.write(data);
      d.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        setImmediate(() => { d.off('data', on); resolve(Buffer.concat(chunks)); });
      });
    });
  }
}

function clip(r: Rect, w: number, h: number): Rect | null {
  const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y);
  const x1 = Math.min(w, r.x + r.width), y1 = Math.min(h, r.y + r.height);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
}

/** One ZRLE tile in the requested sub-encoding (falling back to raw when the tile does not fit it). */
export function encodeTile(px: Buffer[], tw: number, th: number, sub: ZrleSub): Buffer {
  const keys = px.map((p) => p.toString('hex'));
  const palette = [...new Set(keys)];
  const index = new Map(palette.map((k, i) => [k, i]));
  const raw = () => Buffer.concat([Buffer.from([0]), ...px]);
  const runs = (): { k: string; n: number }[] => {
    const out: { k: string; n: number }[] = [];
    for (const k of keys) {
      const last = out[out.length - 1];
      if (last && last.k === k) last.n++; else out.push({ k, n: 1 });
    }
    return out;
  };
  const runLength = (n: number): Buffer => {
    const b: number[] = [];
    let left = n - 1;
    while (left >= 255) { b.push(255); left -= 255; }
    b.push(left);
    return Buffer.from(b);
  };
  let mode = sub;
  if (mode === 'auto') mode = palette.length === 1 ? 'solid' : palette.length <= 16 ? 'packed' : 'raw';
  if (mode === 'solid' && palette.length !== 1) mode = 'raw';
  if (mode === 'packed' && (palette.length < 2 || palette.length > 16)) mode = 'raw';
  if (mode === 'palette-rle' && (palette.length < 2 || palette.length > 127)) mode = 'raw';
  switch (mode) {
    case 'raw': return raw();
    case 'solid': return Buffer.concat([Buffer.from([1]), px[0]!]);
    case 'packed': {
      const n = palette.length;
      const bits = n <= 2 ? 1 : n <= 4 ? 2 : 4;
      const pal = palette.map((k) => Buffer.from(k, 'hex'));
      const rowBytes = Math.ceil((tw * bits) / 8);
      const packed = Buffer.alloc(rowBytes * th);
      for (let y = 0; y < th; y++) {
        for (let x = 0; x < tw; x++) {
          const i = index.get(keys[y * tw + x]!)!;
          const bit = x * bits;
          packed[y * rowBytes + (bit >> 3)]! |= i << (8 - bits - (bit & 7));
        }
      }
      return Buffer.concat([Buffer.from([n]), ...pal, packed]);
    }
    case 'plain-rle': {
      const parts: Buffer[] = [Buffer.from([128])];
      for (const r of runs()) parts.push(Buffer.from(r.k, 'hex'), runLength(r.n));
      return Buffer.concat(parts);
    }
    case 'palette-rle': {
      const parts: Buffer[] = [Buffer.from([128 + palette.length]), ...palette.map((k) => Buffer.from(k, 'hex'))];
      for (const r of runs()) {
        const i = index.get(r.k)!;
        if (r.n === 1) parts.push(Buffer.from([i]));
        else parts.push(Buffer.from([i | 128]), runLength(r.n));
      }
      return Buffer.concat(parts);
    }
  }
  return raw();
}
