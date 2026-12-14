// Clipboard, power and media services (§4.5): thin wrappers that add size limits, charset handling,
// the TargetLock for operations that wait on the remote side, and CAPABILITY_UNAVAILABLE. Arm gates
// are the router's job, not theirs.
import type { Clock } from '../api/common.js';
import type { ClipboardFacet, MediaFacet, MediaImage, MediaState, PowerAction, PowerFacet, PowerReading } from '../api/facets.js';
import type { ClipboardService, KeyboardService, MediaService, PowerService, TargetLock } from '../api/services.js';
import { err, isControlError, override, toControlError } from './errors.js';
import { parseCombo } from './keys/names.js';

export const MAX_CLIPBOARD_CHARS = 256 * 1024;
export const PASTE_SETTLE_MS = 75;

export class ClipboardServiceImpl implements ClipboardService {
  constructor(
    private readonly target: string,
    private readonly clock: Clock,
    private readonly facet: () => ClipboardFacet | undefined,
    private readonly keyboard: KeyboardService,
  ) {}

  async get(signal: AbortSignal): Promise<{ text: string; ageMs: number } | null> {
    const r = await this.require().read(signal);
    return r ? { text: r.text, ageMs: Math.max(0, Math.round(this.clock.now() - r.receivedAt)) } : null;
  }

  async set(text: string, opts: { lossy: boolean }, signal: AbortSignal): Promise<{ replaced: number }> {
    const facet = this.require();
    if (text.length > MAX_CLIPBOARD_CHARS) {
      throw err('CLIPBOARD_TOO_LARGE', `the text is ${text.length} characters; the clipboard takes at most ${MAX_CLIPBOARD_CHARS}`, {
        target: this.target, input: 'not_sent', next: [{ tool: 'desktop_type', args: { target: this.target } }], details: { limit: MAX_CLIPBOARD_CHARS },
      });
    }
    let replaced = 0;
    let out = text;
    if (facet.charset === 'latin1') {
      const bad = [...new Set([...text].filter((c) => c.codePointAt(0)! > 0xff))];
      if (bad.length) {
        if (!opts.lossy) {
          throw err('CLIPBOARD_UNENCODABLE', `the target's clipboard carries Latin-1 only, and the text contains ${bad.slice(0, 10).map((c) => JSON.stringify(c)).join(' ')}${bad.length > 10 ? ' …' : ''}`, {
            target: this.target, input: 'not_sent', next: [{ tool: 'desktop_type', args: { target: this.target } }], details: { characters: bad.slice(0, 50) },
          });
        }
        out = [...text].map((c) => (c.codePointAt(0)! > 0xff ? (replaced++, '?') : c)).join('');
      }
    }
    await facet.write(out, signal);
    return { replaced };
  }

  async paste(text: string, opts: { lossy: boolean; pasteKey: string }, signal: AbortSignal): Promise<{ replaced: number }> {
    // A paste key that is not a key is refused before the clipboard is touched.
    parseCombo(opts.pasteKey);
    const r = await this.set(text, opts, signal);
    // The clipboard was written: a failure from here on is never "not sent" and never retryable.
    try {
      await this.clock.sleep(PASTE_SETTLE_MS, signal);
      await this.keyboard.press(opts.pasteKey, {}, signal);
    } catch (e) {
      const ce = isControlError(e) ? e : toControlError(e);
      if (ce.body.input === 'unknown' || ce.body.input === 'sent') throw override(ce, { retryable: false });
      throw override(ce, {
        input: 'sent', retryable: false,
        situation: `the clipboard was set, but the paste key was not sent: ${ce.body.situation}`,
      });
    }
    return r;
  }

  private require(): ClipboardFacet {
    const c = this.facet();
    if (!c) throw err('CAPABILITY_UNAVAILABLE', 'this target has no clipboard', { target: this.target, cause: 'no_facet', input: 'not_sent' });
    return c;
  }
}

/**
 * Power and media operations wait on the remote side for seconds to minutes. They hold the TargetLock
 * meanwhile (§4.3): input tools on the target fail fast with TARGET_BUSY, keep-awake skips its turn,
 * screenshots and status still work.
 */
/** How long a management operation waits for an input call admitted before its lock to finish. */
export const SETTLE_INPUT_MS = 10_000;

/** The InputGate as the management services see it: wait for the input call in flight, if any. */
export interface InFlightInput {
  settle(maxWaitMs: number, signal?: AbortSignal): Promise<void>;
}

async function locked<T>(lock: TargetLock, gate: InFlightInput, holder: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  const release = lock.acquire(holder);
  try {
    // An input call admitted before the lock is still writing: the mutation goes out after it.
    await gate.settle(SETTLE_INPUT_MS, signal);
    return await fn();
  } finally {
    release();
  }
}

export class PowerServiceImpl implements PowerService {
  constructor(
    private readonly target: string,
    private readonly facet: () => PowerFacet | undefined,
    private readonly lock: TargetLock,
    private readonly gate: InFlightInput,
    /** After every perform, whatever its outcome: cached connection state is about the old power state. */
    private readonly onPerformed: () => void = () => {},
  ) {}
  actions(): readonly PowerAction[] { return this.facet()?.actions ?? []; }
  budgetMs(action: PowerAction): number { return this.facet()?.budgetMs(action) ?? 60_000; }
  state(signal: AbortSignal): Promise<PowerReading> { return this.require().state(signal); }
  /** Refuses an action the target does not offer, before anything is sent. */
  check(action: PowerAction): void {
    const f = this.require();
    if (!f.actions.includes(action)) {
      throw err('INVALID_ARGUMENT', `power action "${action}" is not available on this target (actions: ${f.actions.join(', ')})`, { target: this.target, cause: 'out_of_range' });
    }
  }
  async perform(action: PowerAction, signal: AbortSignal): Promise<PowerReading> {
    this.check(action);
    const f = this.require();
    try {
      return await locked(this.lock, this.gate, `desktop_power ${action}`, signal, () => f.perform(action, signal));
    } finally {
      this.onPerformed();
    }
  }
  private require(): PowerFacet {
    const f = this.facet();
    if (!f) throw err('CAPABILITY_UNAVAILABLE', 'this target has no power control', { target: this.target, cause: 'no_facet' });
    return f;
  }
}

export class MediaServiceImpl implements MediaService {
  constructor(private readonly target: string, private readonly facet: () => MediaFacet | undefined, private readonly lock: TargetLock, private readonly gate: InFlightInput) {}
  list(signal: AbortSignal): Promise<readonly MediaImage[]> { return this.require().list(signal); }
  state(signal: AbortSignal): Promise<MediaState> { return this.require().state(signal); }
  async mount(imageId: string, opts: { mode?: 'cdrom' | 'flash'; readOnly?: boolean }, signal: AbortSignal): Promise<MediaState> {
    const f = this.require();
    return locked(this.lock, this.gate, 'desktop_media_mount', signal, async () => {
      // Only an id the list call returned reaches the remote configuration: nothing typed by a
      // caller is passed on unchecked (§8.2.4).
      const images = await f.list(signal);
      if (!images.some((i) => i.id === imageId)) {
        throw err('MEDIA_NOT_FOUND', `there is no image "${imageId}" on this target`, { target: this.target, next: [{ tool: 'desktop_media_list', args: { target: this.target } }] });
      }
      return f.mount(imageId, opts, signal);
    });
  }
  eject(signal: AbortSignal): Promise<MediaState> {
    const f = this.require();
    return locked(this.lock, this.gate, 'desktop_media_eject', signal, () => f.eject(signal));
  }
  private require(): MediaFacet {
    const f = this.facet();
    if (!f) throw err('CAPABILITY_UNAVAILABLE', 'this target has no virtual media', { target: this.target, cause: 'no_facet' });
    return f;
  }
}
