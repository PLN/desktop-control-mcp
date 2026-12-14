// Keyboard service (§7.2): presses with guaranteed release, owned holds, truthful typing.
import type { Clock } from '../../api/common.js';
import type { KeyboardFacet } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { DomCode, KeyLayout } from '../../api/keys.js';
import type { KeyboardService, TypeReport } from '../../api/services.js';
import { cleanupSignal } from '../clock.js';
import { err, isControlError, withDefaults } from '../errors.js';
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
  /** Keys whose release could not be written go to the reconnect cleanup record (§4.1). */
  unreleased(ids: readonly string[]): void;
}

export class KeyboardServiceImpl implements KeyboardService {
  constructor(private readonly host: KeyboardHost) {}

  async press(combo: string, opts: { holdMs?: number }, signal: AbortSignal): Promise<{ keys: string[] }> {
    const codes = parseCombo(combo);
    const facet = this.facet();
    const holdMs = Math.min(Math.max(0, opts.holdMs ?? 0), MAX_HOLD_MS);
    const pressed: DomCode[] = [];
    let failure: unknown = null;
    try {
      for (const code of codes) {
        await facet.key({ code, down: true }, signal);
        pressed.push(code);
        this.host.gate.noteInput('keyboard');
      }
      if (holdMs > 0) await this.host.clock.sleep(holdMs, signal);
    } catch (e) {
      failure = e;
    } finally {
      // Release in reverse order, on a signal of its own: the call's signal may already be aborted.
      const cleanup = cleanupSignal();
      const stuck: string[] = [];
      for (const code of [...pressed].reverse()) {
        try {
          await facet.key({ code, down: false }, cleanup);
        } catch {
          stuck.push(`key ${code}`);
        }
      }
      if (stuck.length) {
        this.host.unreleased(stuck);
        throw err('INPUT_STATE_UNKNOWN', `could not release ${stuck.join(', ')}; they may still be held on the target`, {
          target: this.host.target, cause: 'reset_after_send', input: 'unknown',
          next: [{ tool: 'desktop_release_all', args: { target: this.host.target } }, { tool: 'desktop_screenshot', args: { target: this.host.target } }],
        });
      }
    }
    if (failure) throw markInput(failure, pressed.length > 0 ? 'unknown' : 'not_sent');
    return { keys: codes };
  }

  async down(key: string, session: Session, signal: AbortSignal): Promise<{ key: string }> {
    const code = this.single(key);
    try {
      await this.facet().key({ code, down: true }, signal);
    } catch (e) {
      throw markInput(e, 'unknown');
    }
    this.host.gate.noteInput('keyboard');
    this.host.gate.noteHeld(`key ${code}`, session, true);
    return { key: code };
  }

  async up(key: string, session: Session, signal: AbortSignal): Promise<{ key: string }> {
    const code = this.single(key);
    try {
      await this.facet().key({ code, down: false }, signal);
    } catch (e) {
      throw markInput(e, 'unknown');
    }
    this.host.gate.noteInput('keyboard');
    this.host.gate.noteHeld(`key ${code}`, session, false);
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
    let outcome;
    try {
      outcome = await facet.type({ text: normalised, interKeyDelayMs: opts.delayMs ?? DEFAULT_INTER_KEY_DELAY_MS }, signal);
    } catch (e) {
      throw markInput(e, 'unknown');
    }
    this.host.gate.noteInput('keyboard');
    if (outcome.delivery === 'queued') {
      this.host.gate.noteQueued(outcome.drainMs);
      if (opts.wait && outcome.drainMs <= MAX_DRAIN_WAIT_MS) {
        await this.host.clock.sleep(outcome.drainMs, signal);
        return { chars: outcome.chars, delivery: 'sent', drainMs: 0, warnings };
      }
    }
    return { chars: outcome.chars, delivery: outcome.delivery, drainMs: outcome.drainMs, warnings };
  }

  /** Releases every held key on the target, whoever holds it. Runs inside an InputGate slot. */
  async releaseAll(_signal: AbortSignal): Promise<readonly string[]> {
    return this.host.gate.releaseNow((h) => h.id.startsWith('key '), 'desktop_release_all');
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
