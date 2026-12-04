// B6 storage capacity check — app side (docs/claude/bir-readings.md "Storage check"). Refreshed at app start (App.tsx)
// and after every CHECK_EVERY_SALES-th sale recorded here (src/sale/checkout.ts → noteSaleRecorded). The rules are the
// pure src/bir/storageCheck.ts. Never blocks anything; a failed check just leaves the last result.
import { create } from 'zustand';

import PosExport from '../../modules/pos-export';
import { isExpoGo } from '../config/runtime';
import { localStore } from '../db/localStore';
import { CHECK_EVERY_SALES, evaluateStorage, growthWindowStart, type StorageCheck } from './storageCheck';

export interface StorageStatusState {
  check: StorageCheck | null;
}

export const useStorageStatus = create<StorageStatusState>()(() => ({ check: null }));

let salesSinceCheck = 0;
let running: Promise<void> | null = null;

async function readFreeBytes(): Promise<number | null> {
  if (isExpoGo || !PosExport) return null;
  try {
    return await PosExport.freeBytes();
  } catch {
    return null;
  }
}

/** Re-measures free space + the journal's growth. Safe to call any time (concurrent calls share one run). */
export function refreshStorageCheck(): Promise<void> {
  running ??= (async () => {
    salesSinceCheck = 0;
    try {
      const now = new Date();
      const [free, stats] = await Promise.all([readFreeBytes(), localStore.journalStats(growthWindowStart(now))]);
      useStorageStatus.setState({ check: evaluateStorage(free, stats, now) });
    } catch {
      // Keep the last result — the check is informational.
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Called once per recorded sale; re-checks after every CHECK_EVERY_SALES sales (fire and forget). */
export function noteSaleRecorded(): void {
  salesSinceCheck++;
  if (salesSinceCheck >= CHECK_EVERY_SALES) void refreshStorageCheck();
}
