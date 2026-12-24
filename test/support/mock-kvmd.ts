// A kvmd in process (§16.2) for the pikvm backend: HTTPS with a test certificate (or plain HTTP), the
// X-KVMD-User/X-KVMD-Passwd check, the streamer whose capture runs only while a stream WebSocket is
// open, HID state that is reset whenever a WebSocket session is added or removed (as kvmd does), a
// snapshot endpoint that hangs while the source has no signal (V12), HID events, MSD and ATX.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import sharp from 'sharp';
import type { Point } from '../../src/api/geometry.js';
import { ARROW, drawSprite } from './sim-desktop.js';
import { makeTestCert, type TestCert } from './test-cert.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface MockKvmdOptions {
  username?: string;
  password: string;
  /** Plain HTTP instead of HTTPS. */
  plain?: boolean;
  cert?: TestCert;
  width?: number;
  height?: number;
  /** Absolute HID: commanded picture pixel c (from −32768..32767) lands at a × c + b. Default identity. */
  affine?: { ax: number; bx: number; ay: number; by: number };
  /** Wrong credentials are answered with this status. */
  authStatus?: 401 | 403;
  /** Every request is redirected to this origin. */
  redirectTo?: string;
}

export interface HidEvent { kind: 'key' | 'print' | 'move' | 'relative' | 'button' | 'wheel'; at: number; [k: string]: unknown }
export interface KvmdCall { method: string; path: string; query: Record<string, string>; at: number }

export class MockKvmd {
  readonly cert: TestCert;
  readonly username: string;
  readonly width: number;
  readonly height: number;
  readonly calls: KvmdCall[] = [];
  readonly hidEvents: HidEvent[] = [];
  /** HID resets kvmd made when a WebSocket session was added or removed, with what they released. */
  readonly resets: { reason: 'ws-open' | 'ws-close' | 'mouse-output'; keys: string[]; buttons: string[] }[] = [];
  readonly authFailures: { user: string | undefined }[] = [];
  wsOpens = 0;
  wsCloses = 0;
  /** Source signal: false makes the snapshot endpoint hang while capture runs, as kvmd 4.244 does. */
  signal = true;
  hid = {
    online: true, keyboard: true, mouse: true, absolute: true,
    available: ['usb', 'usb_rel'] as string[],
    leds: { caps: false, num: false, scroll: false },
  };
  inactivity = 12;
  /** /api/hid answers 500 while set. */
  failHid = false;
  /** A key-down of this key brings the source signal back (a display woken by a key press). */
  wakeOnKey: string | null = null;
  /** HID input requests are held open this long before kvmd answers (0: at once). */
  inputDelayMs = 0;
  /** Snapshots are answered this much later (a slow capture). */
  snapshotDelayMs = 0;
  /**
   * A HID input request fails with 500: 'before' without acting on it, 'after' once it was applied
   * (the client cannot tell which).
   */
  inputFault: ((path: string, query: Record<string, string>) => 'before' | 'after' | null) | null = null;
  msd = {
    enabled: true, busy: false,
    images: { 'debian-12.iso': { size: 658_505_728, complete: true }, 'tools.img': { size: 64_000_000, complete: true }, 'partial.iso': { size: 10, complete: false } } as Record<string, { size: number; complete: boolean }>,
    drive: { connected: false, image: null as string | null, cdrom: true, rw: false },
  };
  /** set_params answers ok and changes nothing (a silent non-apply). */
  msdIgnoreParams = false;
  atx = { power: true, busy: false, hdd: false };
  readonly keysDown = new Set<string>();
  readonly buttonsDown = new Set<string>();
  cursor: Point;
  /** Mouse output switches take effect this much later. */
  modeSwitchDelayMs = 50;
  private readonly server: http.Server | https.Server;
  private readonly sockets = new Set<Duplex>();
  private readonly streams = new Set<Duplex>();
  private readonly hangs = new Set<http.ServerResponse>();

  private constructor(readonly opts: MockKvmdOptions) {
    this.cert = opts.cert ?? makeTestCert();
    this.username = opts.username ?? 'admin';
    this.width = opts.width ?? 320;
    this.height = opts.height ?? 200;
    this.cursor = { x: Math.floor(this.width / 2), y: Math.floor(this.height / 2) };
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => { void this.handle(req, res); };
    this.server = opts.plain ? http.createServer(handler) : https.createServer({ cert: this.cert.cert, key: this.cert.key }, handler);
    this.server.on('upgrade', (req, socket) => this.upgrade(req, socket as Duplex));
    this.server.on('connection', (s: net.Socket) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
  }

  static async start(opts: MockKvmdOptions): Promise<MockKvmd> {
    const m = new MockKvmd(opts);
    await new Promise<void>((r) => m.server.listen(0, '127.0.0.1', r));
    return m;
  }

  get port(): number { return (this.server.address() as net.AddressInfo).port; }
  get url(): string { return `${this.opts.plain ? 'http' : 'https'}://127.0.0.1:${this.port}`; }
  /** kvmd runs its capture process while a stream client is connected. */
  get streaming(): boolean { return this.streams.size > 0; }

  callsTo(re: RegExp, method?: string): KvmdCall[] {
    return this.calls.filter((c) => re.test(c.path) && (!method || c.method === method));
  }

  events(kind: HidEvent['kind']): HidEvent[] { return this.hidEvents.filter((e) => e.kind === kind); }

  /** kvmd closes every stream session (a restart). */
  dropStreams(): void {
    for (const s of this.streams) { s.write(frame(0x8, Buffer.from([0x03, 0xe9]))); s.end(); }
  }

  async close(): Promise<void> {
    for (const r of this.hangs) r.destroy();
    for (const s of this.sockets) s.destroy();
    for (const s of this.streams) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /* ---- HTTP ------------------------------------------------------------------------------- */

  private authOk(req: http.IncomingMessage): boolean {
    const user = req.headers['x-kvmd-user'];
    const ok = user === this.username && req.headers['x-kvmd-passwd'] === this.opts.password;
    if (!ok) this.authFailures.push({ user: typeof user === 'string' ? user : undefined });
    return ok;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const query = Object.fromEntries(url.searchParams.entries());
    const method = req.method ?? 'GET';
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    this.calls.push({ method, path: url.pathname, query, at: Date.now() });
    let json = (status: number, result: unknown) => {
      const text = JSON.stringify({ ok: status < 400, result });
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (this.opts.redirectTo) { res.writeHead(307, { location: this.opts.redirectTo + req.url }).end(); return; }
    const error = (status: number, name: string, msg: string) => json(status, { error: name, error_msg: msg });
    if (!this.authOk(req)) { error(this.opts.authStatus ?? 401, 'UnauthorizedError', 'Unauthorized'); return; }
    const p = url.pathname;
    const fault = p.startsWith('/api/hid/events/') || p === '/api/hid/print' ? this.inputFault?.(p, query) ?? null : null;
    if (fault === 'before') { error(500, 'HidError', 'HID failed'); return; }
    if (fault === 'after') {
      const orig = json;
      json = () => orig(500, { error: 'HidError', error_msg: 'HID failed after the event' });
    }
    const input = async () => { if (this.inputDelayMs) await new Promise((r) => setTimeout(r, this.inputDelayMs)); };
    const bool = (v: string | undefined) => v === '1' || v === 'true';
    switch (`${method} ${p}`) {
      case 'GET /api/streamer': {
        const streamer = this.streaming ? {
          source: { online: this.signal, resolution: this.signal ? { width: this.width, height: this.height } : { width: 640, height: 480 }, captured_fps: this.signal ? 30 : 0, desired_fps: 30 },
        } : null;
        json(200, { streamer }); return;
      }
      case 'GET /api/streamer/snapshot': {
        if (!this.streaming) { error(503, 'UnavailableError', 'Service Unavailable'); return; }
        if (!this.signal) { this.hangs.add(res); res.on('close', () => this.hangs.delete(res)); return; }
        if (this.snapshotDelayMs) await new Promise((r) => setTimeout(r, this.snapshotDelayMs));
        const jpeg = await this.jpeg();
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length });
        res.end(jpeg); return;
      }
      case 'GET /api/hid': {
        if (this.failHid) { error(500, 'HidError', 'HID state unavailable'); return; }
        json(200, this.hidState()); return;
      }
      case 'GET /api/hid/inactivity': json(200, { inactivity: this.inactivity }); return;
      case 'POST /api/hid/events/send_key': {
        await input();
        const down = bool(query.state);
        if (down) this.keysDown.add(query.key!); else this.keysDown.delete(query.key!);
        if (down && query.key === this.wakeOnKey) setTimeout(() => { this.signal = true; }, 200);
        this.hidEvents.push({ kind: 'key', at: Date.now(), key: query.key, down });
        json(200, {}); return;
      }
      case 'POST /api/hid/print': {
        await input();
        this.hidEvents.push({ kind: 'print', at: Date.now(), text: body, limit: query.limit, keymap: query.keymap });
        json(200, {}); return;
      }
      case 'POST /api/hid/events/send_mouse_move': {
        await input();
        const hx = Number(query.to_x);
        const hy = Number(query.to_y);
        const c = { x: ((hx + 32768) * (this.width - 1)) / 65535, y: ((hy + 32768) * (this.height - 1)) / 65535 };
        const a = this.opts.affine ?? { ax: 1, bx: 0, ay: 1, by: 0 };
        this.cursor = { x: Math.round(a.ax * c.x + a.bx), y: Math.round(a.ay * c.y + a.by) };
        this.hidEvents.push({ kind: 'move', at: Date.now(), to_x: hx, to_y: hy, absolute: this.hid.absolute });
        json(200, {}); return;
      }
      case 'POST /api/hid/events/send_mouse_relative': {
        await input();
        const dx = Number(query.delta_x);
        const dy = Number(query.delta_y);
        this.cursor = { x: Math.min(this.width - 1, Math.max(0, this.cursor.x + dx)), y: Math.min(this.height - 1, Math.max(0, this.cursor.y + dy)) };
        this.hidEvents.push({ kind: 'relative', at: Date.now(), dx, dy, absolute: this.hid.absolute });
        json(200, {}); return;
      }
      case 'POST /api/hid/events/send_mouse_button': {
        await input();
        const down = bool(query.state);
        if (down) this.buttonsDown.add(query.button!); else this.buttonsDown.delete(query.button!);
        this.hidEvents.push({ kind: 'button', at: Date.now(), button: query.button, down, pos: { ...this.cursor } });
        json(200, {}); return;
      }
      case 'POST /api/hid/events/send_mouse_wheel': {
        await input();
        this.hidEvents.push({ kind: 'wheel', at: Date.now(), dx: Number(query.delta_x), dy: Number(query.delta_y) });
        json(200, {}); return;
      }
      case 'POST /api/hid/set_params': {
        const out = query.mouse_output;
        if (!out || !this.hid.available.includes(out)) { error(400, 'ValidatorError', `bad mouse_output ${out}`); return; }
        setTimeout(() => {
          this.hid.absolute = out === 'usb';
          this.reset('mouse-output');
        }, this.modeSwitchDelayMs);
        json(200, {}); return;
      }
      case 'GET /api/msd': json(200, this.msdState()); return;
      case 'POST /api/msd/set_params': {
        if (this.msd.drive.connected) { error(400, 'MsdConnectedError', 'Mass-storage is already connected to Server'); return; }
        if (query.image && !this.msd.images[query.image]) { error(400, 'MsdUnknownImageError', 'The image is not found in the storage'); return; }
        if (!this.msdIgnoreParams) {
          if (query.image !== undefined) this.msd.drive.image = query.image;
          if (query.cdrom !== undefined) this.msd.drive.cdrom = bool(query.cdrom);
          if (query.rw !== undefined) this.msd.drive.rw = bool(query.rw);
        }
        json(200, {}); return;
      }
      case 'POST /api/msd/set_connected': {
        const want = bool(query.connected);
        if (want && !this.msd.drive.image) { error(400, 'MsdImageNotSelected', 'The image is not selected'); return; }
        this.msd.drive.connected = want;
        json(200, {}); return;
      }
      case 'GET /api/atx': json(200, { enabled: true, busy: this.atx.busy, leds: { power: this.atx.power, hdd: this.atx.hdd } }); return;
      case 'POST /api/atx/power': {
        const action = query.action;
        if (action === 'on') this.atx.power = true;
        else if (action === 'off' || action === 'off_hard') this.atx.power = false;
        else if (action === 'reset_hard') this.atx.power = true;
        else { error(400, 'ValidatorError', `bad action ${action}`); return; }
        json(200, {}); return;
      }
      default:
        error(404, 'NotFoundError', `no ${method} ${p}`);
    }
  }

  private hidState(): Record<string, unknown> {
    const h = this.hid;
    return {
      online: h.online, enabled: true, busy: false,
      keyboard: { online: h.keyboard, leds: { ...h.leds }, outputs: { active: 'usb', available: ['usb'] } },
      mouse: { online: h.mouse, absolute: h.absolute, outputs: { active: h.absolute ? 'usb' : 'usb_rel', available: [...h.available] } },
      jiggler: { enabled: false, active: false, interval: 60 },
    };
  }

  private msdState(): Record<string, unknown> {
    const m = this.msd;
    return {
      enabled: m.enabled, online: true, busy: m.busy,
      drive: { connected: m.drive.connected, cdrom: m.drive.cdrom, rw: m.drive.rw, image: m.drive.image ? { name: m.drive.image, size: m.images[m.drive.image]?.size ?? 0, complete: true } : null },
      storage: { images: Object.fromEntries(Object.entries(m.images).map(([k, v]) => [k, { size: v.size, complete: v.complete, removable: true, in_storage: true }])) },
    };
  }

  /** kvmd clears HID state when a WebSocket session is added or removed: held keys and buttons are let go. */
  private reset(reason: 'ws-open' | 'ws-close' | 'mouse-output'): void {
    this.resets.push({ reason, keys: [...this.keysDown], buttons: [...this.buttonsDown] });
    this.keysDown.clear();
    this.buttonsDown.clear();
  }

  /** The picture: a desktop with a few panels, and the cursor where the HID put it. */
  async jpeg(): Promise<Buffer> {
    const w = this.width;
    const h = this.height;
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const panel = (x > 20 && x < 120 && y > 20 && y < 80) || (x > 200 && x < 300 && y > 120 && y < 180);
        data[o] = panel ? 230 : 40; data[o + 1] = panel ? 230 : 100; data[o + 2] = panel ? 230 : 160; data[o + 3] = 255;
      }
    }
    drawSprite(data, w, h, ARROW, this.cursor.x, this.cursor.y);
    return sharp(Buffer.from(data), { raw: { width: w, height: h, channels: 4 } }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  }

  /* ---- WebSocket ---------------------------------------------------------------------------- */

  private upgrade(req: http.IncomingMessage, socket: Duplex): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const url = new URL(req.url ?? '/', 'http://x');
    const reject = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (!this.authOk(req)) { reject(`${this.opts.authStatus ?? 401} Unauthorized`); return; }
    if (url.pathname !== '/api/ws') { reject('404 Not Found'); return; }
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.wsOpens++;
    this.reset('ws-open');
    const stream = url.searchParams.get('stream') === '1';
    if (stream) this.streams.add(socket);
    const send = (type: string, event: unknown) => { if (!socket.destroyed) socket.write(frame(0x1, Buffer.from(JSON.stringify({ event_type: type, event }), 'utf8'))); };
    send('hid', this.hidState());
    send('streamer', { streamer: null });
    let closed = false;
    const onClose = () => {
      if (closed) return;
      closed = true;
      this.streams.delete(socket);
      this.wsCloses++;
      this.reset('ws-close');
    };
    let buf = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const f = parseFrame(buf);
        if (!f) break;
        buf = buf.subarray(f.used);
        if (f.opcode === 0x8) { socket.write(frame(0x8, f.payload.subarray(0, 2))); socket.end(); onClose(); return; }
        if (f.opcode === 0x9) socket.write(frame(0xa, f.payload));
      }
    });
    socket.on('close', onClose);
  }
}

/** One unmasked server frame, FIN set. */
function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff]);
  return Buffer.concat([head, payload]);
}

/** One client frame (masked), or null when more bytes are needed. */
function parseFrame(b: Buffer): { opcode: number; payload: Buffer; used: number } | null {
  if (b.length < 2) return null;
  const opcode = b[0]! & 0x0f;
  const masked = (b[1]! & 0x80) !== 0;
  let n = b[1]! & 0x7f;
  let o = 2;
  if (n === 126) { if (b.length < 4) return null; n = b.readUInt16BE(2); o = 4; }
  else if (n === 127) { if (b.length < 10) return null; n = Number(b.readBigUInt64BE(2)); o = 10; }
  const maskLen = masked ? 4 : 0;
  if (b.length < o + maskLen + n) return null;
  const payload = Buffer.from(b.subarray(o + maskLen, o + maskLen + n));
  if (masked) {
    const key = b.subarray(o, o + 4);
    for (let i = 0; i < n; i++) payload[i] = payload[i]! ^ key[i & 3]!;
  }
  return { opcode, payload, used: o + maskLen + n };
}
