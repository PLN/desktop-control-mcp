// Keyboard service (§7.2): presses with guaranteed release, owned holds, truthful typing.
import type { Clock } from '../../api/common.js';
import type { KeyboardFacet } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { DomCode, KeyLayout } from '../../api/keys.js';
import type { KeyboardService, TypeReport } from '../../api/services.js';
import { cleanupSignal } from '../clock.js';
import { err, isControlError, override, toControlError, withDefaults, type ControlError } from '../errors.js';
import type { InputGateImpl } from '../input-gate.js';
import { parseCombo } from './names.js';

export const MAX_HOLD_MS = 5000;
export const MAX_DRAIN_WAIT_MS = 30_000;
export const DEFAULT_INTER_KEY_DELAY_MS = 8;

export interface KeyboardHost {
  readonly target: string;
  readonly clock: Clock;
  readonly layout: KeyLayout;
  readonly gate: InputGateImpl;
  keyboard(): KeyboardFacet | undefined;
  /**
   * Aborts when the connection this call runs on is lost. Input of one connection is never sent on
   * the next: what it would have released goes to the reconnect cleanup record instead.
   */
  live(): AbortSignal;
  /**
   * Keys whose release could not be written go to the cleanup record (§4.1): released on reconnect, and
   * while the connection lives by retries, the end of a session, and shutdown.
   */
  unreleased(ids: readonly string[]): void;
  /** Keys whose state is known again (released, or held by a session): they leave the cleanup record. */
  cleared?(ids: readonly string[]): void;
  /**
   * Keys in the reconnect cleanup record: a key-down whose arrival is unknown, or a key-up that could
   * not be written. They may be held on the target (see PointerHost.pendingButtons).
   */
  pendingKeys?(): readonly string[];
}

export class KeyboardServiceImpl implements KeyboardService {
  constructor(private readonly host: KeyboardHost) {}

  async press(combo: string, opts: { holdMs?: number }, signal: AbortSignal): Promise<{ keys: string[] }> {
    const codes = parseCombo(combo);
    const facet = this.facet();
    const holdMs = Math.min(Math.max(0, opts.holdMs ?? 0), MAX_HOLD_MS);
    const live = this.host.live();
    const sig = AbortSignal.any([signal, live]);
    // A key the caller already holds (desktop_key down) is part of the chord but not ours to press
    // or release: Shift held for a selection stays held after Shift+Click-like combinations.
    const held = new Set(this.host.gate.held().map((h) => h.id));
    const pressed: DomCode[] = [];          // keys that may be down at the target because of this call
    let failure: unknown = null;
    try {
      for (const code of codes) {
        if (held.has(`key ${code}`)) continue;
        try {
          await facet.key({ code, down: true }, sig);
        } catch (e) {
          if (!notSent(e)) pressed.push(code);
          throw e;
        }
        pressed.push(code);
        this.host.gate.noteInput('keyboard');
      }
      if (holdMs > 0) await this.host.clock.sleep(holdMs, sig);
    } catch (e) {
      failure = e;
    }
    // Release in reverse order, on a signal of its own: the call's signal may already be aborted.
    let stuck = await this.release([...pressed].reverse(), live);
    // The connection was replaced while a key-down was settling: the newer connection has already
    // run its reconnect cleanup, so what this call may have left down is released there now, before
    // the input slot is given up (a Shift left in the key mapper would shift every later key).
    if (stuck.length) stuck = await this.releaseOnNewer(stuck, live);
    if (stuck.length) {
      this.host.unreleased(stuck);
      throw unknownState(this.host.target, `could not release ${stuck.join(', ')}; they may still be held on the target`, stuck);
    }
    this.host.cleared?.(pressed.map((code) => `key ${code}`));
    if (failure) throw partial(failure, pressed.length > 0);
    return { keys: codes };
  }

  async down(key: string, session: Session, signal: AbortSignal): Promise<{ key: string }> {
    const code = this.single(key);
    const id = `key ${code}`;
    const live = this.host.live();
    try {
      await this.facet().key({ code, down: true }, AbortSignal.any([signal, live]));
    } catch (e) {
      if (notSent(e)) throw e;
      // The key-down may have arrived. The caller was not told it is held, so it is released; unless
      // the session was holding it already, which this repeat does not change.
      if (!this.host.gate.held().some((h) => h.id === id)) this.host.unreleased([id]);
      throw partial(e, true, 'unknown');
    }
    if (live.aborted) {
      this.host.unreleased([id]);
      throw partial(live.reason ?? err('SESSION_LOST', 'the connection was replaced while the key-down was being written', { target: this.host.target }), true, 'unknown');
    }
    this.host.gate.noteInput('keyboard');
    this.host.gate.noteHeld(id, session, true);
    this.host.cleared?.([id]);              // held on purpose now: an earlier doubt must not release it
    return { key: code };
  }

  async up(key: string, session: Session, signal: AbortSignal): Promise<{ key: string }> {
    const code = this.single(key);
    const live = this.host.live();
    try {
      await this.facet().key({ code, down: false }, AbortSignal.any([signal, live]));
    } catch (e) {
      throw markInput(e, 'unknown');
    }
    if (live.aborted) {
      throw partial(live.reason ?? err('SESSION_LOST', 'the connection was replaced while the key-up was being written', { target: this.host.target }), true, 'unknown');
    }
    this.host.gate.noteInput('keyboard');
    this.host.gate.noteHeld(`key ${code}`, session, false);
    this.host.cleared?.([`key ${code}`]);
    return { key: code };
  }

  async type(text: string, opts: { delayMs?: number; wait: boolean }, signal: AbortSignal): Promise<TypeReport> {
    const facet = this.facet();
    const normalised = text.replace(/\r\n?/g, '\n');
    this.preflight(normalised, facet);
    const warnings: string[] = [];
    if (facet.textPath === 'layout' && facet.leds?.()?.caps) {
      warnings.push('Caps Lock is on at the target: letters are inverted on this keyboard path');
    }
    const sig = AbortSignal.any([signal, this.host.live()]);
    let outcome;
    try {
      outcome = await facet.type({ text: normalised, interKeyDelayMs: opts.delayMs ?? facet.defaultInterKeyDelayMs ?? DEFAULT_INTER_KEY_DELAY_MS }, sig);
    } catch (e) {
      const unreleased = isControlError(e) ? e.body.details?.unreleased : undefined;
      if (Array.isArray(unreleased) && unreleased.length) this.host.unreleased(unreleased as string[]);
      throw markInput(e, 'unknown');
    }
    this.host.gate.noteInput('keyboard');
    if (outcome.delivery === 'queued') {
      this.host.gate.noteQueued(outcome.drainMs);
      if (opts.wait && outcome.drainMs <= MAX_DRAIN_WAIT_MS) {
        try {
          await this.host.clock.sleep(outcome.drainMs, sig);
        } catch (e) {
          // The text was accepted: whether it all replayed, or was cut short (kvmd resets its HID when
          // the session drops), is not known. Never retryable: a retry would type it twice.
          const ce = toControlError(e);
          throw err('INPUT_STATE_UNKNOWN', `the text was queued on the target, but waiting for it to replay was interrupted (${ce.body.code}: ${ce.body.situation}); it may still be replaying, or it was cut short`, {
            target: this.host.target, cause: 'interrupted_drain', input: 'sent', retryable: false,
            details: { chars: outcome.chars, drainMs: outcome.drainMs, interruptedBy: ce.body.code },
            next: [{ tool: 'desktop_screenshot', args: { target: this.host.target } }],
          });
        }
        return { chars: outcome.chars, delivery: 'sent', drainMs: 0, warnings };
      }
    }
    return { chars: outcome.chars, delivery: outcome.delivery, drainMs: outcome.drainMs, warnings };
  }

  /** Releases every held key on the target, whoever holds it. Runs inside an InputGate slot. */
  async releaseAll(signal: AbortSignal): Promise<readonly string[]> {
    const r = await this.host.gate.releaseNow((h) => h.id.startsWith('key '), 'desktop_release_all');
    const released = [...r.released];
    const failed = [...r.failed];
    // The cleanup record's keys too (a key-down whose arrival is unknown): the target may hold them now.
    const pending = (this.host.pendingKeys?.() ?? []).filter((id) => id.startsWith('key '));
    const facet = this.host.keyboard();
    for (const id of pending) {
      if (released.includes(id) || failed.some((f) => f.id === id) || r.recorded.includes(id)) continue;
      if (!facet) break;
      try {
        await facet.key({ code: id.slice('key '.length) as DomCode, down: false }, AbortSignal.any([signal, cleanupSignal()]));
        this.host.cleared?.([id]);
        released.push(id);
      } catch (e) {
        const ce = toControlError(e);
        failed.push({ id, error: `${ce.body.code}${ce.body.cause ? `/${ce.body.cause}` : ''}: ${ce.body.situation}` });
      }
    }
    if (failed.length || r.recorded.length) throw releaseFailed(this.host.target, released, failed, r.recorded);
    return released;
  }

  /** Key-ups for keys this call pressed; on a lost connection they are not sent but recorded. */
  private async release(codes: readonly DomCode[], live: AbortSignal): Promise<string[]> {
    const facet = this.facet();
    const stuck: string[] = [];
    for (const code of codes) {
      if (live.aborted) { stuck.push(`key ${code}`); continue; }
      try {
        await facet.key({ code, down: false }, cleanupSignal());
      } catch {
        stuck.push(`key ${code}`);
      }
    }
    return stuck;
  }

  /**
   * Key-ups on the connection that replaced `was`, when there is one. Returns the ids still not
   * released; the released ones leave the reconnect cleanup record.
   */
  private async releaseOnNewer(ids: readonly string[], was: AbortSignal): Promise<string[]> {
    const current = this.host.live();
    if (current === was || current.aborted) return [...ids];
    const facet = this.facet();
    const stuck: string[] = [];
    const released: string[] = [];
    for (const id of ids) {
      const code = id.slice('key '.length) as DomCode;
      if (current.aborted) { stuck.push(id); continue; }
      try {
        await facet.key({ code, down: false }, AbortSignal.any([cleanupSignal(), current]));
        if (current.aborted) stuck.push(id); else released.push(id);
      } catch {
        stuck.push(id);
      }
    }
    if (released.length) this.host.cleared?.(released);
    return stuck;
  }

  /** The whole text is checked before the first key is sent: half a password is worse than none. */
  private preflight(text: string, facet: KeyboardFacet): void {
    const chars = [...text];
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const cp = ch.codePointAt(0)!;
      const control = (cp < 0x20 && ch !== '\n' && ch !== '\t') || (cp >= 0x7f && cp < 0xa0);
      const untypable = facet.textPath === 'layout' ? this.host.layout.lookup(ch) === undefined : control;
      if (untypable) {
        throw err('TEXT_UNTYPABLE', `character ${JSON.stringify(ch)} (U+${cp.toString(16).toUpperCase().padStart(4, '0')}) at index ${i} cannot be typed on this target; nothing was sent`, {
          target: this.host.target, input: 'not_sent', details: { index: i, codePoint: cp, path: facet.textPath, layout: this.host.layout.id },
        });
      }
    }
  }

  private single(key: string): DomCode {
    const codes = parseCombo(key);
    if (codes.length !== 1) {
      throw err('INVALID_ARGUMENT', `"${key}" is a combination; down and up take exactly one key (hold several with several calls)`, {
        target: this.host.target, cause: 'combo_not_allowed', input: 'not_sent',
      });
    }
    return codes[0]!;
  }

  private facet(): KeyboardFacet {
    const k = this.host.keyboard();
    if (!k) throw err('CAPABILITY_UNAVAILABLE', 'this target has no keyboard', { target: this.host.target, cause: 'no_facet', input: 'not_sent' });
    return k;
  }
}

function markInput(e: unknown, input: 'not_sent' | 'unknown'): unknown {
  return isControlError(e) ? withDefaults(e, { input }) : e;
}

export function notSent(e: unknown): boolean {
  return isControlError(e) && e.body.input === 'not_sent';
}

/**
 * The failure of a call that may already have delivered input: never "not sent", never retryable.
 * A repeated key press or click is worse than a reported doubt (§4.2).
 */
export function partial(e: unknown, delivered: boolean, input?: 'sent' | 'unknown'): unknown {
  if (!delivered) return markInput(e, 'not_sent');
  const ce = isControlError(e) ? e : toControlError(e);
  const was = ce.body.input;
  return override(ce, { input: input ?? (was === 'unknown' ? 'unknown' : 'sent'), retryable: false });
}

export function unknownState(target: string, situation: string, unreleased: readonly string[]): ControlError {
  return err('INPUT_STATE_UNKNOWN', situation, {
    target, cause: 'reset_after_send', input: 'unknown', retryable: false,
    next: [{ tool: 'desktop_release_all', args: { target } }, { tool: 'desktop_screenshot', args: { target } }],
    details: { unreleased },
  });
}

export function releaseFailed(target: string, released: readonly string[], failed: readonly { id: string; error: string }[], recorded: readonly string[] = []): ControlError {
  const ids = [...failed.map((f) => f.id), ...recorded];
  return err('INPUT_STATE_UNKNOWN', `could not release ${ids.join(', ')}; they may still be held on the target`, {
    target, cause: 'release_failed', input: 'unknown', retryable: false,
    next: [{ tool: 'desktop_screenshot', args: { target } }],
    details: { released, failed, ...(recorded.length ? { recordedForReconnect: recorded } : {}) },
  });
}
