// Clipboard, power and media services (§4.5): thin wrappers that add size limits, charset handling
// and CAPABILITY_UNAVAILABLE. Arm gates are the router's job, not theirs. Keep-awake (§6.6) is a
// Phase 1b deliverable; until then its service reports itself disabled.
import type { Clock } from '../api/common.js';
import type { ClipboardFacet, MediaFacet, MediaImage, MediaState, PowerAction, PowerFacet, PowerReading } from '../api/facets.js';
import type {
  ClipboardService, KeepAwake, KeepAwakeOptions, KeepAwakeState, KeyboardService, MediaService, PowerService,
} from '../api/services.js';
import { err } from './errors.js';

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
    const r = await this.set(text, opts, signal);
    await this.clock.sleep(PASTE_SETTLE_MS, signal);
    await this.keyboard.press(opts.pasteKey, {}, signal);
    return r;
  }

  private require(): ClipboardFacet {
    const c = this.facet();
    if (!c) throw err('CAPABILITY_UNAVAILABLE', 'this target has no clipboard', { target: this.target, cause: 'no_facet', input: 'not_sent' });
    return c;
  }
}

export class PowerServiceImpl implements PowerService {
  constructor(private readonly target: string, private readonly facet: () => PowerFacet | undefined) {}
  actions(): readonly PowerAction[] { return this.facet()?.actions ?? []; }
  budgetMs(action: PowerAction): number { return this.facet()?.budgetMs(action) ?? 60_000; }
  state(signal: AbortSignal): Promise<PowerReading> { return this.require().state(signal); }
  perform(action: PowerAction, signal: AbortSignal): Promise<PowerReading> {
    const f = this.require();
    if (!f.actions.includes(action)) {
      throw err('INVALID_ARGUMENT', `power action "${action}" is not available on this target (actions: ${f.actions.join(', ')})`, { target: this.target, cause: 'out_of_range' });
    }
    return f.perform(action, signal);
  }
  private require(): PowerFacet {
    const f = this.facet();
    if (!f) throw err('CAPABILITY_UNAVAILABLE', 'this target has no power control', { target: this.target, cause: 'no_facet' });
    return f;
  }
}

export class MediaServiceImpl implements MediaService {
  constructor(private readonly target: string, private readonly facet: () => MediaFacet | undefined) {}
  list(signal: AbortSignal): Promise<readonly MediaImage[]> { return this.require().list(signal); }
  state(signal: AbortSignal): Promise<MediaState> { return this.require().state(signal); }
  async mount(imageId: string, opts: { mode?: 'cdrom' | 'flash'; readOnly?: boolean }, signal: AbortSignal): Promise<MediaState> {
    const f = this.require();
    const images = await f.list(signal);
    if (!images.some((i) => i.id === imageId)) {
      throw err('MEDIA_NOT_FOUND', `there is no image "${imageId}" on this target`, { target: this.target, next: [{ tool: 'desktop_media_list', args: { target: this.target } }] });
    }
    return f.mount(imageId, opts, signal);
  }
  eject(signal: AbortSignal): Promise<MediaState> { return this.require().eject(signal); }
  private require(): MediaFacet {
    const f = this.facet();
    if (!f) throw err('CAPABILITY_UNAVAILABLE', 'this target has no virtual media', { target: this.target, cause: 'no_facet' });
    return f;
  }
}

/** Keep-awake arrives in Phase 1b (§6.6, §15.2). Until then it is reported as disabled. */
export class KeepAwakeUnavailable implements KeepAwake {
  constructor(private readonly target: string) {}
  start(_options: KeepAwakeOptions): KeepAwakeState {
    throw err('CAPABILITY_UNAVAILABLE', 'keep-awake is not part of this build yet', { target: this.target, cause: 'no_facet', input: 'not_sent' });
  }
  stop(): KeepAwakeState { return this.state(); }
  state(): KeepAwakeState { return { enabled: false, actions: 0, lastAction: null }; }
}
