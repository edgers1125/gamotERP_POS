// Clock watch for the device journal (docs/plans/pos-offline-unlimited.md §B8): reads the wall + monotonic clocks and
// lets localStore.recordClockSample journal a set clock / time-zone change (rule in src/bir/clockChange.ts). Called by
// the sync engine every cycle (cheap: one native call + one meta read; a write only on a change or a reboot).
// Never throws. Without a monotonic reading (old native build) nothing is checked.
import { localStore } from '../db/localStore';
import { readMonotonic } from '../device/serverClock';

export async function checkClockChange(): Promise<void> {
  try {
    const mono = await readMonotonic();
    if (!mono) return;
    const wallMs = Date.now();
    await localStore.recordClockSample({
      wallMs,
      elapsedMs: mono.elapsedMs,
      bootId: mono.bootId,
      tzOffsetMin: new Date(wallMs).getTimezoneOffset(),
    });
  } catch {
    // The watch is best effort — never in the way of a sync cycle (not enrolled / DB not open yet → next cycle).
  }
}
