// The automatic Z-reading — app side (owner decision 2026-12-05; docs/claude/bir-readings.md "Rules"). The tablet closes
// each past Manila business day that had activity by itself: at midnight while the app runs (a timer), else on the
// first start / sync cycle after it (the sync engine calls `runAutoZ` every cycle — throttled to once a minute). The
// rules (which days, clock trust, first Z) are in readings.ts; recording is `localStore.runAutoZ` (counterLock, one DB
// scope per Z). Each Z made is printed right away when a printer is set up; otherwise (or when printing fails) it stays
// "ready to print" on the Readings tab. Never throws, never blocks selling.
import { businessDate, endOfBusinessDay } from '@shared/business-day';

import { localStore } from '../db/localStore';
import { printer } from '../printer/printer';
import { currentPrinterWidth, initPrinter, usePrinterSettings } from '../printer/printerSettings';

const THROTTLE_MS = 60_000;
const MIDNIGHT_SLACK_MS = 5_000;
const MAX_TIMER_MS = 60 * 60_000;

let running: Promise<void> | null = null;
let lastRunAt = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

/** First print of a just-made Z: only when a printer is set up; success → no longer "ready to print". */
async function printFirst(clientUuid: string, lines: string[]): Promise<void> {
  if (usePrinterSettings.getState().settings.connection === 'NONE') return;
  try {
    await printer.printText(lines);
    await localStore.markReadingPrinted(clientUuid);
  } catch {
    // Kept as "ready to print" (Readings tab).
  }
}

/** Closes every due past day now (`force` skips the once-a-minute throttle). Never throws. */
export function runAutoZ(opts: { force?: boolean } = {}): Promise<void> {
  if (running) return running;
  if (!opts.force && Date.now() - lastRunAt < THROTTLE_MS) return Promise.resolve();
  lastRunAt = Date.now();
  running = (async () => {
    try {
      await initPrinter(); // the printer width + driver (safe to call again)
      const r = await localStore.runAutoZ({ widthChars: currentPrinterWidth() });
      for (const z of r.made) await printFirst(z.client_uuid, z.lines);
    } catch {
      // Not enrolled / DB not open yet / a failed Z → the next cycle tries again.
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Arms the midnight timer (re-armed at least hourly, so a sleeping device or a changed clock can't lose it). */
export function startAutoZSchedule(): void {
  stopAutoZSchedule();
  const armedDay = businessDate(new Date());
  const untilMidnight = endOfBusinessDay(armedDay).getTime() - Date.now() + MIDNIGHT_SLACK_MS;
  timer = setTimeout(
    () => {
      timer = null;
      if (businessDate(new Date()) !== armedDay) void runAutoZ({ force: true });
      startAutoZSchedule();
    },
    Math.max(1_000, Math.min(untilMidnight, MAX_TIMER_MS)),
  );
}

export function stopAutoZSchedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
