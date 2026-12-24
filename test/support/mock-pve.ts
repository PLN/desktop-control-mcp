// A Proxmox VE API in process (§16.2): HTTPS with a test certificate, the §8.2 endpoints, token checks,
// vncproxy tickets with and without a one-time password, power tasks, ISO media, and a vncwebsocket
// that bridges RFC 6455 frames to a MockRfbServer in QEMU mode over TCP, as PVE bridges to QEMU.
import crypto from 'node:crypto';
import https from 'node:https';
import type http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { MockRfbServer } from './mock-rfb-server.js';
import { makeTestCert, type TestCert } from './test-cert.js';

export interface MockVm {
  node: string;
  status: 'running' | 'stopped';
  qmpstatus: string;
  lock: string | null;
  name: string;
  config: Record<string, string>;
  /** Changes PUT …/config staged instead of applied (a device that cannot be hot-plugged). */
  pending: Record<string, string>;
}
export interface PowerPlan { exitstatus?: string; delayMs?: number }
export interface Fault { method?: string; path: RegExp; status: number; message: string; once?: boolean }
export interface MockPveCall { method: string; path: string; body: Record<string, string>; at: number }

export interface MockPveOptions {
  rfb: MockRfbServer;
  tokenId: string;
  tokenSecret: string;
  vmid?: number;
  node?: string;
  cert?: TestCert;
  /** false: an older PVE that rejects generate-password, so only the VeNCrypt path remains. */
  generatePassword?: boolean;
  /** Security types the console offers with a one-time password: VncAuth and VeNCrypt, or VncAuth only. */
  withPassword?: 'vnc-vencrypt' | 'vnc' | 'vencrypt';
  /** Every request is redirected to this origin. */
  redirectTo?: string;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ACTIONS: Record<string, string> = { start: 'on', shutdown: 'shutdown', stop: 'off', reset: 'reset', reboot: 'reboot', suspend: 'suspend', resume: 'resume' };

export class MockPve {
  readonly cert: TestCert;
  readonly vmid: number;
  readonly vm: MockVm;
  readonly calls: MockPveCall[] = [];
  readonly isos: { volid: string; size: number }[] = [
    { volid: 'local:iso/debian-12.iso', size: 658_505_728 },
    { volid: 'local:iso/virtio-win.iso', size: 612_007_936 },
  ];
  readonly faults: Fault[] = [];
  /** Per power action (PVE path name: start, shutdown, …): how its task ends. */
  readonly powerPlan: Record<string, PowerPlan> = {};
  /** PUT …/config is answered 200 and not applied. */
  ignoreConfigPut = false;
  /** PUT …/config is answered 200 and staged as pending, not applied: only GET without current=1 shows it. */
  stageConfigPut = false;
  /** The next vncwebsocket upgrade is refused with this status line ("403 permission denied - …"). */
  rejectUpgrade: string | null = null;
  /** The next vncwebsocket upgrade succeeds and is then closed by the server with this code and reason. */
  closeAfterUpgrade: { code: number; reason: (issued: { ticket: string; password: string | null }) => string } | null = null;
  /** Called after vncproxy issued a ticket, before it answers (tests make the console echo secrets). */
  onIssue: ((issued: { ticket: string; password: string | null; user: string }) => void) | null = null;
  /** Called before each REST request is answered. */
  onCall: ((c: MockPveCall) => void) | null = null;
  /** Authorization headers of the WebSocket upgrades, and the tickets they carried. */
  readonly upgrades: { authorization: string | undefined; ticketOk: boolean }[] = [];
  /** Tickets and passwords issued by vncproxy. */
  readonly issued: { ticket: string; password: string | null; user: string }[] = [];
  private readonly tasks = new Map<string, { status: 'running' | 'stopped'; exitstatus?: string }>();
  private readonly server: https.Server;
  private readonly sockets = new Set<Duplex>();
  private seq = 0;

  private constructor(readonly opts: MockPveOptions) {
    this.cert = opts.cert ?? makeTestCert();
    this.vmid = opts.vmid ?? 104;
    this.vm = {
      node: opts.node ?? 'pve1', status: 'running', qmpstatus: 'running', lock: null, name: 'test-vm',
      config: { name: 'test-vm', vga: 'std', ide2: 'none,media=cdrom', tablet: '1', scsi0: 'local-lvm:vm-104-disk-0,size=32G' },
      pending: {},
    };
    this.server = https.createServer({ cert: this.cert.cert, key: this.cert.key }, (req, res) => { void this.handle(req, res); });
    this.server.on('upgrade', (req, socket) => this.upgrade(req, socket));
    this.server.on('connection', (s: net.Socket) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
  }

  static async start(opts: MockPveOptions): Promise<MockPve> {
    const m = new MockPve(opts);
    await new Promise<void>((r) => m.server.listen(0, '127.0.0.1', r));
    return m;
  }

  get port(): number { return (this.server.address() as net.AddressInfo).port; }
  get url(): string { return `https://127.0.0.1:${this.port}`; }

  /** The VM moves to another node: the old node answers that its configuration does not exist. */
  migrate(node: string): void { this.vm.node = node; }

  fail(f: Fault): void { this.faults.push({ once: true, ...f }); }

  callsTo(re: RegExp, method?: string): MockPveCall[] {
    return this.calls.filter((c) => re.test(c.path) && (!method || c.method === method));
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /* ---- REST ---------------------------------------------------------------------------------- */

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    const path = url.pathname.replace(/^\/api2\/json/, '') + (url.search ? url.search : '');
    const method = req.method ?? 'GET';
    const call = { method, path, body, at: Date.now() };
    this.calls.push(call);
    this.onCall?.(call);
    if (this.opts.redirectTo) { res.writeHead(307, { location: this.opts.redirectTo + req.url }).end(); return; }
    const send = (status: number, data: unknown, message?: string, extra: Record<string, unknown> = {}) => {
      if (message) res.statusMessage = message;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data, ...extra }));
    };
    if (req.headers.authorization !== `PVEAPIToken=${this.opts.tokenId}=${this.opts.tokenSecret}`) {
      send(401, null, 'authentication failure');
      return;
    }
    const fault = this.faults.find((f) => f.path.test(path) && (!f.method || f.method === method));
    if (fault) {
      if (fault.once) this.faults.splice(this.faults.indexOf(fault), 1);
      send(fault.status, null, fault.message);
      return;
    }
    const p = url.pathname.replace(/^\/api2\/json/, '');
    let m: RegExpExecArray | null;
    if (p === '/version' && method === 'GET') { send(200, { version: '8.2.4', release: '8.2' }); return; }
    if (p === '/cluster/resources' && method === 'GET') {
      send(200, [
        { id: `qemu/${this.vmid}`, type: 'qemu', vmid: this.vmid, node: this.vm.node, name: this.vm.name, status: this.vm.status },
        { id: 'lxc/200', type: 'lxc', vmid: 200, node: this.vm.node, name: 'ct', status: 'running' },
      ]);
      return;
    }
    if ((m = /^\/nodes\/([^/]+)\/tasks\/([^/]+)\/status$/.exec(p)) && method === 'GET') {
      const t = this.tasks.get(decodeURIComponent(m[2]!));
      if (!t) { send(500, null, 'no such task'); return; }
      send(200, { status: t.status, ...(t.exitstatus !== undefined ? { exitstatus: t.exitstatus } : {}) });
      return;
    }
    if ((m = /^\/nodes\/([^/]+)\/storage\/([^/]+)\/content$/.exec(p)) && method === 'GET') {
      send(200, this.isos.map((i) => ({ volid: i.volid, size: i.size, format: 'iso', content: 'iso' })));
      return;
    }
    if (!(m = /^\/nodes\/([^/]+)\/qemu\/(\d+)(\/.*)$/.exec(p))) { send(501, null, `Method '${method} ${p}' not implemented`); return; }
    const [, node, vmid, rest] = m;
    if (Number(vmid) !== this.vmid || node !== this.vm.node) {
      send(500, null, `Configuration file 'nodes/${node}/qemu-server/${vmid}.conf' does not exist`);
      return;
    }
    const vm = this.vm;
    if (rest === '/status/current' && method === 'GET') {
      send(200, { vmid: this.vmid, name: vm.name, status: vm.status, qmpstatus: vm.qmpstatus, ...(vm.lock ? { lock: vm.lock } : {}) });
      return;
    }
    if (rest === '/config' && method === 'GET') {
      // Without current=1 PVE shows pending changes as if applied.
      const current = url.searchParams.get('current') === '1';
      send(200, { ...vm.config, ...(current ? {} : vm.pending), digest: this.digest() });
      return;
    }
    if (rest === '/config' && method === 'PUT') {
      if (vm.lock) { send(500, null, `VM is locked (${vm.lock})`); return; }
      const { digest, ...changes } = body;
      if (digest !== undefined && digest !== this.digest()) { send(500, null, 'detected modified configuration - file changed by other user? Try again.'); return; }
      for (const [k, v] of Object.entries(changes)) {
        if (k === 'ide2' || /^(ide|sata|scsi)\d+$/.test(k)) {
          const volume = v.split(',')[0]!;
          if (volume !== 'none' && !this.isos.some((i) => i.volid === volume)) { send(500, null, `volume '${volume}' does not exist`); return; }
        }
      }
      if (this.stageConfigPut) Object.assign(vm.pending, changes);
      else if (!this.ignoreConfigPut) Object.assign(vm.config, changes);
      send(200, null);
      return;
    }
    if (rest === '/vncproxy' && method === 'POST') {
      if (body['generate-password'] !== undefined && this.opts.generatePassword === false) {
        send(400, null, 'Parameter verification failed.', { errors: { 'generate-password': 'property is not defined in schema and the schema does not allow additional properties' } });
        return;
      }
      if (vm.status !== 'running') { send(500, null, `VM ${this.vmid} not running`); return; }
      const ticket = `PVEVNC:${crypto.randomBytes(4).toString('hex').toUpperCase()}::${crypto.randomBytes(180).toString('base64')}`;
      const password = body['generate-password'] === '1' ? crypto.randomBytes(6).toString('base64').slice(0, 8) : null;
      const user = this.opts.tokenId.split('!')[0]!;
      this.issued.push({ ticket, password, user });
      // The console offers what QEMU offers behind PVE's proxy for this ticket.
      const rfb = this.opts.rfb;
      if (password) {
        rfb.opts.security = this.opts.withPassword ?? 'vnc-vencrypt';
        rfb.opts.password = password;
      } else {
        rfb.opts.security = 'vencrypt';
      }
      rfb.opts.plain = { username: user, password: ticket };
      this.onIssue?.({ ticket, password, user });
      send(200, { port: String(5900 + this.seq % 100), ticket, user, cert: '', ...(password ? { password } : {}) });
      return;
    }
    if ((m = /^\/status\/(start|shutdown|stop|reset|reboot|suspend|resume)$/.exec(rest!)) && method === 'POST') {
      if (vm.lock) { send(500, null, `VM is locked (${vm.lock})`); return; }
      const action = m[1]!;
      const upid = `UPID:${vm.node}:0000${(++this.seq).toString(16).padStart(4, '0')}:00000000:00000000:qm${action}:${this.vmid}:${this.opts.tokenId}:`;
      const plan = this.powerPlan[action] ?? {};
      this.tasks.set(upid, { status: 'running' });
      setTimeout(() => {
        const exitstatus = plan.exitstatus ?? 'OK';
        if (exitstatus === 'OK') this.apply(ACTIONS[action]!);
        this.tasks.set(upid, { status: 'stopped', exitstatus });
      }, plan.delayMs ?? 50).unref();
      send(200, upid);
      return;
    }
    send(501, null, `Method '${method} ${p}' not implemented`);
  }

  /** PVE's config digest: changes whenever the configuration does. */
  digest(): string {
    return crypto.createHash('sha1').update(JSON.stringify([this.vm.config, this.vm.pending])).digest('hex');
  }

  private apply(action: string): void {
    const vm = this.vm;
    switch (action) {
      case 'on': vm.status = 'running'; vm.qmpstatus = 'running'; break;
      case 'shutdown': case 'off': vm.status = 'stopped'; vm.qmpstatus = 'stopped'; this.opts.rfb.kick(); break;
      case 'reset': case 'reboot': vm.status = 'running'; vm.qmpstatus = 'running'; break;
      case 'suspend': vm.qmpstatus = 'paused'; break;
      case 'resume': vm.qmpstatus = 'running'; break;
    }
  }

  /* ---- vncwebsocket ------------------------------------------------------------------------- */

  private upgrade(req: http.IncomingMessage, socket: Duplex): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const url = new URL(req.url ?? '/', 'https://x');
    const ticket = url.searchParams.get('vncticket');
    const ticketOk = this.issued.some((i) => i.ticket === ticket);
    this.upgrades.push({ authorization: req.headers.authorization, ticketOk });
    const reject = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (this.rejectUpgrade) { const r = this.rejectUpgrade; this.rejectUpgrade = null; reject(r); return; }
    if (req.headers.authorization !== `PVEAPIToken=${this.opts.tokenId}=${this.opts.tokenSecret}`) { reject('401 authentication failure'); return; }
    if (!/\/nodes\/[^/]+\/qemu\/\d+\/vncwebsocket$/.test(url.pathname) || !ticketOk) { reject('403 permission denied - invalid vncticket'); return; }
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
    if (!protocols.includes('binary')) { reject('400 no binary subprotocol'); return; }
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: binary\r\n\r\n`);
    if (this.closeAfterUpgrade) {
      const c = this.closeAfterUpgrade;
      this.closeAfterUpgrade = null;
      const issued = this.issued.find((i) => i.ticket === ticket)!;
      const reason = Buffer.from(c.reason(issued), 'utf8');
      const code = Buffer.alloc(2);
      code.writeUInt16BE(c.code);
      socket.end(frame(0x8, Buffer.concat([code, reason])));
      return;
    }
    const tcp = net.connect(this.opts.rfb.port, '127.0.0.1');
    this.sockets.add(tcp);
    tcp.on('close', () => { this.sockets.delete(tcp); if (!socket.destroyed) { socket.write(frame(0x8, Buffer.from([0x03, 0xe8]))); socket.end(); } });
    tcp.on('error', () => {});
    tcp.on('data', (d: Buffer) => { if (!socket.destroyed) socket.write(frame(0x2, d)); });
    let buf = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const f = parseFrame(buf);
        if (!f) break;
        buf = buf.subarray(f.used);
        if (f.opcode === 0x8) { socket.write(frame(0x8, f.payload.subarray(0, 2))); socket.end(); tcp.end(); return; }
        if (f.opcode === 0x9) { socket.write(frame(0xa, f.payload)); continue; }
        if (f.opcode === 0x2 || f.opcode === 0x0) tcp.write(f.payload);
      }
    });
    socket.on('close', () => tcp.destroy());
  }
}

/** One unmasked server frame, FIN set. */
function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n])
    : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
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
