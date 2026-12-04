// Clock changes for the device journal (docs/plans/pos-offline-unlimited.md §B8) — PURE detection. The wall clock is
// compared with the monotonic clock (SystemClock.elapsedRealtime, same boot): if the wall clock moved more than 5 minutes
// differently from the time that really passed, somebody set it (forwards or backwards). A time-zone change is a change
// of the device's UTC offset. Across a reboot nothing can be compared — the new sample just becomes the reference.
// Numbering and business days keep following the (corrected) clock; this only records what happened.

export const CLOCK_CHANGE_THRESHOLD_MS = 5 * 60_000;

export interface ClockSample {
  wallMs: number;
  elapsedMs: number;
  bootId: string;
  /** Date#getTimezoneOffset() at the sample (minutes; Manila = −480). */
  tzOffsetMin: number;
}

export interface ClockChange {
  kind: 'SET_FORWARD' | 'SET_BACK' | 'TIME_ZONE';
  /** Wall clock jump beyond the real time passed (ms; + = forwards). 0 for a pure time-zone change. */
  jumpMs: number;
  from: { wall: string; tz_offset_min: number };
  to: { wall: string; tz_offset_min: number };
}

/** The change between two samples, or null. `prev` null / another boot → null (nothing to compare). */
export function clockChangeOf(prev: ClockSample | null, cur: ClockSample, thresholdMs = CLOCK_CHANGE_THRESHOLD_MS): ClockChange | null {
  if (!prev || prev.bootId !== cur.bootId) return null;
  const jumpMs = cur.wallMs - prev.wallMs - (cur.elapsedMs - prev.elapsedMs);
  const from = { wall: new Date(prev.wallMs).toISOString(), tz_offset_min: prev.tzOffsetMin };
  const to = { wall: new Date(cur.wallMs).toISOString(), tz_offset_min: cur.tzOffsetMin };
  if (Math.abs(jumpMs) > thresholdMs) return { kind: jumpMs > 0 ? 'SET_FORWARD' : 'SET_BACK', jumpMs, from, to };
  if (prev.tzOffsetMin !== cur.tzOffsetMin) return { kind: 'TIME_ZONE', jumpMs: 0, from, to };
  return null;
}

/** Should the stored reference sample be replaced? (first sample, a reboot, or a change was journaled) */
export function clockSampleNeedsSave(prev: ClockSample | null, cur: ClockSample, change: ClockChange | null): boolean {
  return !prev || prev.bootId !== cur.bootId || change !== null;
}
