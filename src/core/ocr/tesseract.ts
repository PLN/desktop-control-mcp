// Host OCR (§6.4): the system `tesseract` binary, started with execFile (no shell), the image on
// stdin as PNG, TSV on stdout. One recognition at a time per process; children are killed at shutdown.
import { execFile, type ChildProcess } from 'node:child_process';
import sharp from 'sharp';
import type { Logger } from '../../api/common.js';
import type { RawImage } from '../../api/facets.js';
import type { OcrResult, OcrService } from '../../api/services.js';
import { ConfigError, err } from '../errors.js';
import { parseTsv } from './tsv.js';

export const PROBE_TIMEOUT_MS = 2000;
export const DEFAULT_OCR_TIMEOUT_MS = 30_000;
export const DEFAULT_OCR_MAX_PIXELS = 2_500_000;
/** Page segmentation mode 6: one uniform block of text, which suits screen content best. */
export const DEFAULT_PSM = 6;
const MAX_TSV_BYTES = 16 * 1024 * 1024;
const LANG_RE = /^[A-Za-z_]{3,16}$/;

export interface OcrConfig {
  mode: 'auto' | 'host' | 'off';
  bin: string;
  langs: string[];
  /** DCM_OCR_LANGS was set: a language the engine lacks is a configuration error, not a warning. */
  langsExplicit: boolean;
  timeoutMs: number;
  maxPixels: number;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0) throw new ConfigError(`${name}: expected a positive integer, got "${raw}"`);
  return Number(raw);
}

export function parseOcrConfig(env: NodeJS.ProcessEnv): OcrConfig {
  const mode = env.DCM_OCR_ENGINE || 'auto';
  if (mode !== 'auto' && mode !== 'host' && mode !== 'off') throw new ConfigError(`DCM_OCR_ENGINE: expected auto, host or off, got "${mode}"`);
  const langsRaw = env.DCM_OCR_LANGS;
  const langs = (langsRaw || 'eng').split(/[,+]/).map((s) => s.trim()).filter(Boolean);
  for (const l of langs) if (!LANG_RE.test(l)) throw new ConfigError(`DCM_OCR_LANGS: "${l}" is not a tesseract language name`);
  if (langs.length === 0) throw new ConfigError('DCM_OCR_LANGS: names no language');
  return {
    mode,
    bin: env.DCM_OCR_TESSERACT_BIN || 'tesseract',
    langs,
    langsExplicit: Boolean(langsRaw),
    timeoutMs: positive(env, 'DCM_OCR_TIMEOUT_MS', DEFAULT_OCR_TIMEOUT_MS),
    maxPixels: positive(env, 'DCM_OCR_MAX_PIXELS', DEFAULT_OCR_MAX_PIXELS),
  };
}

/**
 * Without this server's own settings: they may hold the HTTP bearer, and tesseract needs none of them.
 * Windows matches names in any case.
 */
function childEnv(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([k]) => !/^(DCM_|CREDENTIALS_DIRECTORY$)/i.test(k));
  return { ...Object.fromEntries(own), OMP_THREAD_LIMIT: '1' };
}

function run(bin: string, args: readonly string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, env: childEnv() }, (e, stdout, stderr) => {
      if (e) reject(e); else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** `tesseract --version` and `--list-langs`, 2 s each. Older versions print the list on stderr. */
export async function probeTesseract(bin: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ version: string; langs: string[] } | { error: string }> {
  try {
    const v = await run(bin, ['--version'], timeoutMs);
    const version = (v.stdout || v.stderr).split(/\r?\n/)[0]?.trim() ?? 'tesseract';
    const l = await run(bin, ['--list-langs'], timeoutMs);
    const langs = (l.stdout + '\n' + l.stderr).split(/\r?\n/).map((s) => s.trim())
      .filter((s) => LANG_RE.test(s) && s !== 'osd');
    return { version, langs: [...new Set(langs)] };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { error: code === 'ENOENT' ? `${bin} was not found` : (e as Error).message.split('\n')[0] ?? String(e) };
  }
}

/** An engine that is not there: OCR tools are not listed, desktop_wait_for answers OCR_UNAVAILABLE. */
export function unavailableOcr(maxPixels = DEFAULT_OCR_MAX_PIXELS, reason = 'text recognition is not available on this server'): OcrService {
  return {
    available: false, engine: 'off', langs: [], defaultLangs: [], maxPixels,
    async recognize() {
      throw err('OCR_UNAVAILABLE', reason, { next: [{ tool: 'desktop_screenshot', args: {} }] });
    },
    shutdown() {},
  };
}

/**
 * Probes the binary (§6.4). `off`, or `auto` without a usable binary: unavailable. `host` without
 * one is a configuration error, and so is a language named in DCM_OCR_LANGS that the engine lacks.
 */
export async function createOcrService(cfg: OcrConfig, log: Logger): Promise<OcrService> {
  if (cfg.mode === 'off') return unavailableOcr(cfg.maxPixels, 'text recognition is switched off on this server (DCM_OCR_ENGINE=off)');
  const probe = await probeTesseract(cfg.bin);
  if ('error' in probe) {
    if (cfg.mode === 'host') throw new ConfigError(`DCM_OCR_ENGINE=host: ${probe.error}`);
    log.info('text recognition is not available', { reason: probe.error });
    return unavailableOcr(cfg.maxPixels, `text recognition is not available on this server: ${probe.error}`);
  }
  const missing = cfg.langs.filter((l) => !probe.langs.includes(l));
  if (missing.length) {
    const msg = `tesseract lacks the language(s) ${missing.join(', ')} (it has: ${probe.langs.join(', ') || 'none'})`;
    if (cfg.mode === 'host' || cfg.langsExplicit) throw new ConfigError(`DCM_OCR_LANGS: ${msg}`);
    log.warn('text recognition is not available', { reason: msg });
    return unavailableOcr(cfg.maxPixels, `text recognition is not available on this server: ${msg}`);
  }
  log.info('text recognition available', { engine: probe.version, langs: probe.langs, defaultLangs: cfg.langs });
  return new HostTesseract(cfg, probe.langs, log);
}

/** One at a time per process: a waiting caller gives up when its signal aborts. */
export class Semaphore {
  private busy = false;
  private readonly waiters: (() => void)[] = [];

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw signal.reason;
    if (this.busy) {
      await new Promise<void>((resolve, reject) => {
        const go = () => { signal.removeEventListener('abort', onAbort); resolve(); };
        const onAbort = () => {
          const i = this.waiters.indexOf(go);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(go);
      });
    } else {
      this.busy = true;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next(); else this.busy = false;
    };
  }
}

export class HostTesseract implements OcrService {
  readonly available = true;
  readonly engine = 'host' as const;
  readonly defaultLangs: readonly string[];
  readonly maxPixels: number;
  private readonly sem = new Semaphore();
  private readonly children = new Set<ChildProcess>();
  private closed = false;

  constructor(private readonly cfg: OcrConfig, readonly langs: readonly string[], private readonly log: Logger) {
    this.defaultLangs = cfg.langs;
    this.maxPixels = cfg.maxPixels;
  }

  async recognize(image: RawImage, opts: { langs?: readonly string[] }, signal: AbortSignal): Promise<OcrResult> {
    if (this.closed) throw err('OCR_UNAVAILABLE', 'the server is shutting down');
    const langs = opts.langs?.length ? opts.langs : this.defaultLangs;
    const release = await this.sem.acquire(signal);
    const started = performance.now();
    try {
      // Checked again after each wait: no child is started at shutdown or for a call that gave up.
      this.checkOpen(signal);
      const png = await sharp(image.data, { raw: { width: image.width, height: image.height, channels: 4 }, limitInputPixels: this.maxPixels + 1 })
        .removeAlpha().png({ compressionLevel: 1 }).toBuffer();
      this.checkOpen(signal);
      const tsv = await this.exec(['stdin', 'stdout', '-l', langs.join('+'), '--psm', String(DEFAULT_PSM), 'tsv'], png, signal);
      const parsed = parseTsv(tsv);
      return { text: parsed.text, words: parsed.words, langs, engine: 'host', durationMs: Math.round(performance.now() - started), truncated: parsed.truncated };
    } finally {
      release();
    }
  }

  private checkOpen(signal: AbortSignal): void {
    if (this.closed) throw err('OCR_UNAVAILABLE', 'the server is shutting down');
    if (signal.aborted) throw signal.reason;
  }

  private exec(args: string[], input: Buffer, signal: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    const both = AbortSignal.any([signal, timeout]);
    return new Promise((resolve, reject) => {
      const child = execFile(this.cfg.bin, args, {
        encoding: 'buffer', maxBuffer: MAX_TSV_BYTES, windowsHide: true, signal: both, killSignal: 'SIGKILL',
        env: childEnv(),
      }, (e, stdout, stderr) => {
        this.children.delete(child);
        if (!e) { resolve(stdout.toString('utf8')); return; }
        if (timeout.aborted && !signal.aborted) {
          reject(err('OCR_TIMEOUT', `text recognition took longer than ${this.cfg.timeoutMs} ms`, { retryable: false, details: { timeoutMs: this.cfg.timeoutMs } }));
          return;
        }
        if (signal.aborted) { reject(signal.reason); return; }
        const message = stderr.toString('utf8').trim().split(/\r?\n/).slice(-3).join(' ') || e.message;
        this.log.warn('tesseract failed', { message });
        reject(err('OCR_UNAVAILABLE', `text recognition failed: ${message}`, { details: { message } }));
      });
      this.children.add(child);
      child.stdin?.on('error', () => {});   // a child that exits early closes its stdin
      child.stdin?.end(input);
    });
  }

  shutdown(): void {
    this.closed = true;
    for (const c of this.children) c.kill('SIGKILL');
    this.children.clear();
  }
}
