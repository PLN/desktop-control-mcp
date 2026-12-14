// Frame store (§6.2): the last FrameRecords per session and target, metadata only, no pixels.
import { randomBytes } from 'node:crypto';
import type { FrameRecord } from '../../api/services.js';

export type { FrameRecord };

/** The design keeps the last 32 records per session and target. */
export const FRAMES_PER_SESSION = 32;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function newFrameId(): string {
  const bytes = randomBytes(8);
  let s = 'f_';
  for (const b of bytes) s += BASE32[b & 31];
  return s;
}

export const FRAME_ID_PATTERN = '^f_[a-z2-7]{8}$';

interface SessionFrames {
  records: FrameRecord[];          // oldest first
  requestSeq: number;
  defaultId: string | null;
}

/** One store per target; keyed by session. A foreign or evicted id is unknown to the caller. */
export class FrameStore {
  private readonly sessions = new Map<string, SessionFrames>();

  constructor(readonly capacity = FRAMES_PER_SESSION) {}

  private of(session: string): SessionFrames {
    let s = this.sessions.get(session);
    if (!s) {
      s = { records: [], requestSeq: 0, defaultId: null };
      this.sessions.set(session, s);
    }
    return s;
  }

  /** Taken when a request starts, so the default frame follows request order, not completion order. */
  nextRequestSeq(session: string): number {
    return ++this.of(session).requestSeq;
  }

  add(record: FrameRecord): void {
    const s = this.of(record.session);
    s.records.push(record);
    let evictedDefault = false;
    while (s.records.length > this.capacity) {
      const evicted = s.records.shift()!;
      if (s.defaultId === evicted.id) evictedDefault = true;
    }
    if (evictedDefault) {
      // The default is the retained view with the highest request sequence, whatever order the
      // records were added in.
      let best: FrameRecord | null = null;
      for (const r of s.records) if (r.kind === 'view' && (!best || r.requestSeq > best.requestSeq)) best = r;
      s.defaultId = best?.id ?? null;
      return;
    }
    if (record.kind === 'view') {
      const current = s.defaultId ? s.records.find((r) => r.id === s.defaultId) : undefined;
      if (!current || record.requestSeq > current.requestSeq) s.defaultId = record.id;
    }
  }

  get(session: string, id: string): FrameRecord | undefined {
    return this.sessions.get(session)?.records.find((r) => r.id === id);
  }

  defaultFrame(session: string): FrameRecord | null {
    const s = this.sessions.get(session);
    if (!s?.defaultId) return null;
    return s.records.find((r) => r.id === s.defaultId) ?? null;
  }

  dropSession(session: string): void {
    this.sessions.delete(session);
  }
}
