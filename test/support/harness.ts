// In-process server around a mock RFB target: buildCore with a registry that points at the mock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session, ToolResult } from '../../src/api/frontend.js';
import type { Gate } from '../../src/api/common.js';
import type { OcrService } from '../../src/api/services.js';
import { buildCore, type Core } from '../../src/compose.js';
import { MockRfbServer, type MockRfbOptions } from './mock-rfb-server.js';

export interface Harness {
  mock: MockRfbServer;
  core: Core;
  session: Session;
  logs: string[];
  call(name: string, args?: Record<string, unknown>, session?: Session): Promise<ToolResult>;
  openSession(ceiling?: readonly Gate[]): Session;
  close(): Promise<void>;
}

export interface HarnessOptions {
  mock?: Partial<MockRfbOptions>;
  /** Extra fields of the target entry. */
  target?: Record<string, unknown>;
  /** Extra fields of the vnc block. */
  vnc?: Record<string, unknown>;
  env?: Record<string, string>;
  ceiling?: readonly Gate[];
  /** More registry targets (they need not be reachable). */
  extraTargets?: Record<string, Record<string, unknown>>;
  /** The OCR engine (default: none). */
  ocr?: OcrService;
}

let fileSeq = 0;
export function tempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcm-test-'));
  const p = path.join(dir, `f${++fileSeq}`);
  fs.writeFileSync(p, content, { mode: 0o600 });
  return p;
}

export function paintPattern(mock: MockRfbServer): void {
  mock.paint({ x: 0, y: 0, width: mock.width, height: mock.height }, (x, y) => [(x * 7) & 255, (y * 5) & 255, ((x + y) * 3) & 255]);
}

export async function startHarness(o: HarnessOptions = {}): Promise<Harness> {
  const mock = await MockRfbServer.start({ width: 320, height: 200, ...o.mock });
  paintPattern(mock);
  const vnc: Record<string, unknown> = { host: '127.0.0.1', port: mock.port, tls: { mode: 'plain' }, frameLatencyMs: 30, ...o.vnc };
  if (o.mock?.security === 'vnc' || o.mock?.security === 'too-many') vnc.passwordFile ??= tempFile(o.mock.password ?? 'wrong_pw');
  const registry = { default: 'lab', targets: { lab: { backend: 'vnc', armInput: true, idleLingerMs: 60_000, ...o.target, vnc }, ...o.extraTargets } };
  const logs: string[] = [];
  const core = buildCore({ env: { DCM_TARGETS: JSON.stringify(registry), DCM_LOG_LEVEL: 'debug', ...o.env }, write: (l) => logs.push(l), ...(o.ocr ? { ocr: o.ocr } : {}) });
  const openSession = (ceiling: readonly Gate[] = o.ceiling ?? ['input', 'clipboard', 'media', 'power']) =>
    core.router.openSession({ transport: 'test', ceiling: new Set(ceiling) });
  const session = openSession();
  return {
    mock, core, session, logs, openSession,
    call: (name, args = {}, s = session) => core.router.callTool(s, name, args, new AbortController().signal),
    async close() {
      await core.shutdown();
      await mock.close();
    },
  };
}

export function errorOf(r: ToolResult): { code: string; cause?: string; input?: string; [k: string]: unknown } {
  if (!r.isError) throw new Error(`expected an error, got: ${r.text}`);
  return (r.structured as { error: { code: string; cause?: string } }).error;
}

export function ok(r: ToolResult): ToolResult {
  if (r.isError) throw new Error(`tool failed: ${r.text}`);
  return r;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
