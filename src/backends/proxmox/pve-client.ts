// The PVE REST calls of the proxmox backend (§8.2.1, §8.2.4). Every PVE error is mapped here, once.
import { fetch, type Dispatcher } from 'undici';
import type { Clock, Logger } from '../../api/common.js';
import type { MediaImage, PowerAction, PowerReading, PowerState } from '../../api/facets.js';
import { abortedError, err, isControlError, type ControlError } from '../../core/errors.js';
import { MAX_JSON_BYTES, readBody, redirectOf } from '../../core/http-body.js';
import { tlsError } from '../../core/tls.js';
import type { ProxmoxConfig } from './config.js';

/** One API request may take this long before it counts as unreachable. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Task polling: first look after this long, then at most this interval. */
const TASK_POLL_FIRST_MS = 200;
const TASK_POLL_MAX_MS = 1_000;

/** What the request was for: decides the code a lock refusal maps to. */
export type Purpose = 'read' | 'console' | 'power' | 'media';

export interface VmStatus {
  status: string;
  qmpstatus: string | null;
  lock: string | null;
  name: string | null;
}
export interface VncProxyTicket {
  /** The node vncproxy was asked on: the console websocket must go to the same node. */
  node: string;
  port: number;
  ticket: string;
  user: string;
  /** The one-time VncAuth password, when the PVE version supports generate-password. */
  password: string | null;
}
export interface TaskStatus { running: boolean; exitstatus: string | null }
/** A VM configuration with its digest (PVE's guard against concurrent replacement) and the node it was read on. */
export interface VmConfig { config: Record<string, unknown>; digest: string | null; node: string }

/** PVE's answer for a VM that is not on the node asked (it migrated, or was deleted). */
const VM_MISSING = /Configuration file '[^']*qemu-server\/\d+\.conf' does not exist|\bno such VM\b|\bVM \d+ (?:does not exist|not found)\b/i;

/**
 * A PVE property string: `file=none,media=cdrom`, `local:iso/x.iso,media=cdrom`, `serial0` or
 * `type=serial0,memory=32`. A first element without `=` is the value of defaultKey.
 */
export function parsePveProperty(raw: string, defaultKey: string): Record<string, string> {
  const out: Record<string, string> = {};
  raw.split(',').forEach((part, i) => {
    const eq = part.indexOf('=');
    if (eq < 0) {
      if (i === 0 && part) out[defaultKey] = part;
      return;
    }
    const k = part.slice(0, eq).trim();
    if (k && !(k in out)) out[k] = part.slice(eq + 1);
  });
  return out;
}

const POWER_PATHS: Readonly<Record<PowerAction, string>> = {
  on: 'start', shutdown: 'shutdown', off: 'stop', reset: 'reset', reboot: 'reboot', suspend: 'suspend', resume: 'resume',
};

/** §8.2.1 table: qmpstatus is the truth; status only knows running and stopped. */
export function powerReading(s: VmStatus): PowerReading {
  let state: PowerState;
  const q = s.qmpstatus;
  if (s.status === 'stopped') state = 'off';
  else if (q === 'running') state = 'on';
  else if (q === 'paused') state = 'paused';
  else if (q === 'suspended') state = 'suspended';
  else if (q === 'stopped' || q === 'shutdown' || q === 'prelaunch') state = 'off';
  else state = 'unknown';
  const detail: string[] = [];
  if (state === 'unknown') detail.push(`qmpstatus ${q ?? 'missing'}, status ${s.status}`);
  if (s.lock) detail.push(`locked: ${s.lock}`);
  return detail.length ? { state, detail: detail.join('; ') } : { state };
}

export class PveClient {
  private node: string | null;
  private readonly authorization: string;

  constructor(
    private readonly cfg: ProxmoxConfig,
    private readonly target: string,
    private readonly dispatcher: Dispatcher,
    private readonly clock: Clock,
    private readonly log: Logger,
  ) {
    this.node = cfg.node;
    this.authorization = `PVEAPIToken=${cfg.tokenId}=${cfg.tokenSecret.reveal()}`;
  }

  /** The Authorization header value, for the WebSocket upgrade (§8.2.1 step 5). */
  get authHeader(): string { return this.authorization; }
  /** The node the VM was last found on; null before the first lookup when none is configured. */
  get currentNode(): string | null { return this.node; }

  /* ---- VM ------------------------------------------------------------------------------------ */

  status(signal: AbortSignal): Promise<VmStatus> {
    return this.onVm('read', signal, async (base) => {
      const d = await this.request<Record<string, unknown>>('GET', `${base}/status/current`, 'read', signal);
      return {
        status: typeof d.status === 'string' ? d.status : 'unknown',
        qmpstatus: typeof d.qmpstatus === 'string' ? d.qmpstatus : null,
        lock: typeof d.lock === 'string' && d.lock ? d.lock : null,
        name: typeof d.name === 'string' ? d.name : null,
      };
    });
  }

  /**
   * The configuration in effect (current=1): without it PVE answers with pending changes applied, and
   * a change that is only staged would read as done.
   */
  async config(signal: AbortSignal, purpose: Purpose = 'read'): Promise<Record<string, unknown>> {
    return (await this.configAt(signal, purpose)).config;
  }

  configAt(signal: AbortSignal, purpose: Purpose = 'read'): Promise<VmConfig> {
    return this.onVm(purpose, signal, async (base, node) => {
      const config = await this.request<Record<string, unknown>>('GET', `${base}/config?current=1`, purpose, signal) ?? {};
      return { config, digest: typeof config.digest === 'string' && config.digest ? config.digest : null, node };
    });
  }

  /** The node the VM is on now: one status read, following a migration. */
  async vmNode(signal: AbortSignal): Promise<string> {
    return this.onVm('read', signal, async (base, node) => {
      await this.request<unknown>('GET', `${base}/status/current`, 'read', signal);
      return node;
    });
  }

  /** Step 4: a short-lived ticket; asks for the one-time password and falls back when PVE refuses the parameter. */
  vncproxy(signal: AbortSignal): Promise<VncProxyTicket> {
    return this.onVm('console', signal, async (base, node) => {
      let d: Record<string, unknown>;
      try {
        d = await this.request<Record<string, unknown>>('POST', `${base}/vncproxy`, 'console', signal, { websocket: '1', 'generate-password': '1' });
      } catch (e) {
        // A PVE version without generate-password rejects the parameter: the VeNCrypt path remains (V9).
        if (!(isControlError(e) && e.body.details?.status === 400 && /generate-password/.test(String(e.body.details?.message ?? '')))) throw e;
        d = await this.request<Record<string, unknown>>('POST', `${base}/vncproxy`, 'console', signal, { websocket: '1' });
      }
      const port = Number(d.port);
      if (!Number.isInteger(port) || typeof d.ticket !== 'string' || !d.ticket) {
        throw err('PROTOCOL_ERROR', 'PVE answered vncproxy without a port and ticket', { target: this.target, cause: 'bad_frame', details: { fields: Object.keys(d) } });
      }
      return {
        node,
        port,
        ticket: d.ticket,
        user: typeof d.user === 'string' ? d.user : this.cfg.tokenId.split('!')[0]!,
        password: typeof d.password === 'string' && d.password ? d.password : null,
      };
    });
  }

  /** The vncwebsocket URL of step 5, on the node that issued the ticket. */
  websocketUrl(t: VncProxyTicket): string {
    const u = new URL(`${this.cfg.apiUrl}/api2/json/nodes/${encodeURIComponent(t.node)}/qemu/${this.cfg.vmid}/vncwebsocket`);
    u.searchParams.set('port', String(t.port));
    u.searchParams.set('vncticket', t.ticket);
    return u.toString().replace(/^https:/, 'wss:');
  }

  /** A refused vncwebsocket upgrade (HTTP status and reason), mapped like any API answer. */
  upgradeError(t: VncProxyTicket, status: number, statusText: string | undefined): ControlError {
    return this.apiError(status, statusText || 'no message', `GET /nodes/${t.node}/qemu/${this.cfg.vmid}/vncwebsocket`, 'console');
  }

  /** The PVE version, for error details; null when it cannot be read. */
  async version(signal: AbortSignal): Promise<string | null> {
    try {
      const d = await this.request<Record<string, unknown>>('GET', '/version', 'read', signal);
      return typeof d.version === 'string' ? d.version : null;
    } catch {
      return null;
    }
  }

  /* ---- power ----------------------------------------------------------------------------- */

  /** Starts the action and returns its task id. A guest shutdown carries PVE's own timeout (§8.2.4). */
  startPower(action: PowerAction, budgetMs: number, signal: AbortSignal): Promise<string> {
    const body: Record<string, string> = {};
    if (action === 'shutdown') body.timeout = String(shutdownTimeoutSeconds(budgetMs));
    return this.onVm('power', signal, async (base) => {
      const upid = await this.request<unknown>('POST', `${base}/status/${POWER_PATHS[action]}`, 'power', signal, body);
      if (typeof upid !== 'string' || !upid.startsWith('UPID:')) {
        throw err('PROTOCOL_ERROR', `PVE answered ${action} without a task id`, { target: this.target, cause: 'bad_frame', details: { answer: upid } });
      }
      return upid;
    });
  }

  /**
   * Polls the task until it has stopped or the deadline (Clock.now()) passes; null on the deadline.
   * No poll starts at or past the deadline, and each one is cut off there, so running out of budget is
   * always this null and never a request timeout.
   */
  async waitTask(upid: string, deadline: number, signal: AbortSignal): Promise<TaskStatus | null> {
    // A task runs on the node in its id (UPID:node:…), which may not be the VM's node after a migration.
    const node = upid.split(':')[1] ?? this.node!;
    let wait = TASK_POLL_FIRST_MS;
    for (;;) {
      let left = deadline - this.clock.now();
      if (left <= 0) return null;
      let d: Record<string, unknown>;
      try {
        d = await this.request<Record<string, unknown>>('GET', `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`, 'power', signal,
          undefined, Math.min(REQUEST_TIMEOUT_MS, Math.max(100, left)));
      } catch (e) {
        if (this.clock.now() >= deadline && !signal.aborted && isControlError(e) && e.body.cause === 'connect_timeout') return null;
        throw e;
      }
      if (d.status !== 'running') return { running: false, exitstatus: typeof d.exitstatus === 'string' ? d.exitstatus : null };
      left = deadline - this.clock.now();
      if (left <= 0) return null;
      await this.clock.sleep(Math.min(wait, left), signal).catch(() => { throw abortedError(signal, 'waiting for the power task was cancelled', { target: this.target }); });
      wait = Math.min(TASK_POLL_MAX_MS, wait * 2);
    }
  }

  /* ---- media ----------------------------------------------------------------------------- */

  /** The ISO images of a storage, as seen from node (default: where the VM was last found). */
  async isoList(storage: string, signal: AbortSignal, onNode?: string): Promise<MediaImage[]> {
    const node = onNode ?? await this.resolveNode(signal);
    const d = await this.request<unknown>('GET', `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content?content=iso`, 'media', signal);
    if (!Array.isArray(d)) return [];
    const out: MediaImage[] = [];
    for (const v of d as Record<string, unknown>[]) {
      if (typeof v?.volid !== 'string') continue;
      const name = v.volid.replace(/^[^:]*:(iso\/)?/, '');
      out.push({ id: v.volid, name, ...(typeof v.size === 'number' ? { bytes: v.size } : {}) });
    }
    return out;
  }

  /**
   * PUT …/config on the node the configuration was read on: synchronous, unlike POST (§8.2.4). It does
   * not follow a migration by itself (a vm_not_found error says the VM moved): what is written was
   * checked against that node, and the caller checks again on the new one.
   */
  async setConfigOn(node: string, params: Record<string, string>, signal: AbortSignal): Promise<void> {
    await this.request<unknown>('PUT', `/nodes/${encodeURIComponent(node)}/qemu/${this.cfg.vmid}/config`, 'media', signal, params);
  }

  /* ---- plumbing -------------------------------------------------------------------------- */

  private async resolveNode(signal: AbortSignal): Promise<string> {
    if (this.node) return this.node;
    return this.locate(signal);
  }

  /** Step 2: the node the cluster says the VM is on. */
  private async locate(signal: AbortSignal): Promise<string> {
    const list = await this.request<unknown>('GET', '/cluster/resources?type=vm', 'read', signal);
    const vm = Array.isArray(list)
      ? (list as Record<string, unknown>[]).find((r) => Number(r?.vmid) === this.cfg.vmid && (r?.type === 'qemu' || r?.type === undefined))
      : undefined;
    if (!vm || typeof vm.node !== 'string') {
      const lxc = Array.isArray(list) && (list as Record<string, unknown>[]).some((r) => Number(r?.vmid) === this.cfg.vmid && r?.type === 'lxc');
      throw err(lxc ? 'CAPABILITY_UNAVAILABLE' : 'UNREACHABLE', lxc
        ? `guest ${this.cfg.vmid} is a container; containers have a terminal, not a framebuffer`
        : `the cluster has no VM ${this.cfg.vmid}`, {
        target: this.target, cause: lxc ? 'serial_console' : 'vm_not_found', retryable: false, details: { vmid: this.cfg.vmid },
      });
    }
    if (vm.node !== this.node) this.log.info('proxmox VM located', { target: this.target, vmid: this.cfg.vmid, node: vm.node, previous: this.node });
    this.node = vm.node;
    return vm.node;
  }

  /**
   * Runs fn against the VM's API path. When the node answers that the VM is not there (it migrated),
   * the cluster is asked once where it is now and fn runs again (§8.2.1 step 2).
   */
  private async onVm<T>(purpose: Purpose, signal: AbortSignal, fn: (base: string, node: string) => Promise<T>): Promise<T> {
    const node = await this.resolveNode(signal);
    try {
      return await fn(`/nodes/${encodeURIComponent(node)}/qemu/${this.cfg.vmid}`, node);
    } catch (e) {
      if (!isVmMissing(e)) throw e;
      const moved = await this.locate(signal);
      if (moved === node) throw e;
      return fn(`/nodes/${encodeURIComponent(moved)}/qemu/${this.cfg.vmid}`, moved);
    }
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT', path: string, purpose: Purpose, signal: AbortSignal, body?: Record<string, string>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const url = `${this.cfg.apiUrl}/api2/json${path}`;
    const what = `${method} ${path.replace(/\?.*$/, '')}`;
    const sig = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let res: Awaited<ReturnType<typeof fetch>>;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        redirect: 'manual',
        dispatcher: this.dispatcher,
        signal: sig,
        headers: {
          authorization: this.authorization,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        ...(body ? { body: new URLSearchParams(body).toString() } : {}),
      });
      text = (await readBody(res, MAX_JSON_BYTES, this.target, what)).toString('utf8');
    } catch (e) {
      throw this.transportError(e, what, signal, sig, timeoutMs);
    }
    const to = redirectOf(res);
    if (to !== null) {
      throw err('BACKEND_FAILED', `${this.cfg.apiUrl} redirects ${what} to ${to}; redirects are not followed, so set proxmox.apiUrl to the address of the PVE API itself`, {
        target: this.target, cause: 'api_error', retryable: false, details: { status: res.status, request: what },
      });
    }
    let json: { data?: unknown; message?: unknown; errors?: unknown } = {};
    try {
      json = text ? JSON.parse(text) as typeof json : {};
    } catch {
      if (res.ok) throw err('PROTOCOL_ERROR', `PVE answered ${what} with something that is not JSON`, { target: this.target, cause: 'bad_frame', details: { status: res.status } });
    }
    if (res.ok) return json.data as T;
    throw this.apiError(res.status, pveMessage(res.statusText, json), what, purpose);
  }

  private transportError(e: unknown, what: string, outer: AbortSignal, sig: AbortSignal, timeoutMs: number): ControlError {
    if (isControlError(e)) return e;
    if (outer.aborted) return abortedError(outer, `the call was cancelled during ${what}`, { target: this.target });
    const tls = tlsError(e, this.cfg.tls.mode, this.target, { endpoint: `${this.cfg.host}:${this.cfg.port}`, request: what });
    if (tls) return tls;
    const details = { endpoint: `${this.cfg.host}:${this.cfg.port}`, request: what, message: describeError(e) };
    if (sig.aborted) return err('UNREACHABLE', `the PVE API did not answer ${what} within ${Math.round(timeoutMs / 100) / 10} s`, { target: this.target, cause: 'connect_timeout', details, next: [{ tool: 'desktop_status', args: { target: this.target } }] });
    const codes = errorCodes(e);
    const cause = codes.includes('ECONNREFUSED') ? 'refused'
      : codes.includes('ENOTFOUND') || codes.includes('EAI_AGAIN') ? 'dns'
        : codes.includes('ETIMEDOUT') || codes.includes('UND_ERR_CONNECT_TIMEOUT') ? 'connect_timeout'
          : 'refused';
    return err('UNREACHABLE', `the PVE API cannot be reached (${details.message})`, { target: this.target, cause, details: { ...details, codes }, next: [{ tool: 'desktop_status', args: { target: this.target } }] });
  }

  /** The §8.2.1 error table. */
  private apiError(status: number, message: string, what: string, purpose: Purpose): ControlError {
    const details: Record<string, unknown> = { status, message, request: what, node: this.node, vmid: this.cfg.vmid };
    if (status === 401) {
      return err('AUTH_FAILED', 'PVE rejected the API token (wrong secret, expired or deleted token)', { target: this.target, cause: 'token_rejected', retryable: false, details });
    }
    if (status === 403) {
      const m = /\(([^,()]+),\s*([A-Za-z][\w.]*)\)/.exec(message);
      if (m) Object.assign(details, { path: m[1], privilege: m[2] });
      return err('AUTH_FAILED', `the API token lacks a privilege for ${what}${m ? `: ${m[2]} on ${m[1]}` : ''}`, { target: this.target, cause: 'permission_denied', retryable: false, details });
    }
    if (status === 595) {
      return err('UNREACHABLE', `PVE cannot reach the node that runs this VM (${message})`, { target: this.target, cause: 'refused', details, next: [{ tool: 'desktop_status', args: { target: this.target } }] });
    }
    const lock = /\blocked\b(?:\s*\(([^)]+)\))?/i.exec(message);
    if (lock) {
      details.lock = lock[1] ?? 'unknown';
      const code = purpose === 'power' ? 'POWER_FAILED' : purpose === 'media' ? 'MEDIA_FAILED' : 'BACKEND_FAILED';
      return err(code, `PVE refused: the VM is locked (${details.lock as string})`, { target: this.target, cause: 'vm_locked', retryable: false, details, next: [{ tool: 'desktop_status', args: { target: this.target } }] });
    }
    // "not running" means no picture only for the console and reads; a power or media request that PVE
    // refuses because the VM is stopped is that request failing (below).
    if (/not running/i.test(message) && (purpose === 'console' || purpose === 'read')) {
      return err('NO_PICTURE', 'no picture: the VM is not running', {
        target: this.target, cause: 'host_off', retryable: false, details,
        ...(this.cfg.powerActions.includes('on') ? { next: [{ tool: 'desktop_power', args: { target: this.target, action: 'on' } }] } : {}),
      });
    }
    // Only PVE's answer about the VM itself: a missing ISO, storage or disk is not a moved VM.
    if (VM_MISSING.test(message) && status >= 400 && status < 600 && /\/qemu\//.test(what)) {
      details.vmMissing = true;
      return err('UNREACHABLE', `node ${this.node ?? '?'} has no VM ${this.cfg.vmid}`, { target: this.target, cause: 'vm_not_found', retryable: false, details });
    }
    if (purpose === 'power') return err('POWER_FAILED', `PVE refused ${what}: ${message}`, { target: this.target, cause: message, retryable: false, details });
    if (purpose === 'media') return err('MEDIA_FAILED', `PVE refused ${what}: ${message}`, { target: this.target, cause: message, retryable: false, details });
    return err('BACKEND_FAILED', `PVE refused ${what}: ${message}`, { target: this.target, cause: 'api_error', retryable: status >= 500, details });
  }
}

/** The node answered that the VM is not there: it may have migrated. */
export function isVmMissing(e: unknown): boolean {
  return isControlError(e) && e.body.details?.vmMissing === true;
}

/** PVE's own timeout for a guest shutdown: 15 s shorter than the budget, at least 1 s (§8.2.4). */
export function shutdownTimeoutSeconds(budgetMs: number): number {
  return Math.max(1, Math.floor((budgetMs - 15_000) / 1000));
}

/** PVE puts its message in the status line; parameter errors come as an `errors` object in the body. */
function pveMessage(statusText: string, json: { message?: unknown; errors?: unknown }): string {
  const parts: string[] = [];
  if (typeof json.message === 'string' && json.message.trim()) parts.push(json.message.trim());
  else if (statusText) parts.push(statusText);
  if (json.errors && typeof json.errors === 'object') {
    for (const [k, v] of Object.entries(json.errors as Record<string, unknown>)) parts.push(`${k}: ${String(v).trim()}`);
  }
  return parts.join('; ') || 'no message';
}

function errorCodes(e: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const c = cur as { code?: unknown; cause?: unknown };
    if (typeof c.code === 'string') out.push(c.code);
    cur = c.cause;
  }
  return out;
}

function describeError(e: unknown): string {
  const msgs: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const m = (cur as { message?: unknown }).message;
    if (typeof m === 'string' && m && !msgs.includes(m)) msgs.push(m);
    cur = (cur as { cause?: unknown }).cause;
  }
  return msgs.join(': ') || String(e);
}
