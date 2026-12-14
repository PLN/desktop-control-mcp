// The process clock: monotonic milliseconds and an abortable sleep.
import type { Clock } from '../api/common.js';

export const systemClock: Clock = {
  now: () => performance.now(),
  sleep: (ms, signal) => sleep(ms, signal),
};

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
    const onAbort = () => { clearTimeout(t); reject(signal!.reason ?? new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A signal that aborts after ms, independent of any caller's signal: for guaranteed cleanup (§5.9). */
export function cleanupSignal(ms = 2000): AbortSignal {
  return AbortSignal.timeout(ms);
}

/** Wall-clock ISO time for user-facing output. */
export function isoNow(): string {
  return new Date().toISOString();
}
