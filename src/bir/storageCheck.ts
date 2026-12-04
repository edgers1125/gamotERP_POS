// B6 storage capacity check (GamotERP `pos-offline-unlimited.md` §B 6; docs/claude/bir-readings.md "Storage check").
// PURE: free space vs the journal's growth (average bytes per entry × the last 30 days' entry rate) → OK / WARN /
// CRITICAL. Never blocks selling — only a sale whose journal entry can't be WRITTEN fails (the local transaction fails
// as a whole), and `storageFullMessageOf` gives the cashier the wording for that. Self-test: scripts/storage-selftest.ts.

export type StorageLevel = 'OK' | 'WARN' | 'CRITICAL' | 'UNKNOWN';

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Warn when free space covers fewer days than this… */
export const WARN_DAYS = 90;
/** …or when less than this is free, whatever the growth. */
export const WARN_FREE_BYTES = 500 * MB;
/** Warn harder (CRITICAL) below this many days. */
export const CRITICAL_DAYS = 30;
/** The growth window (the last 30 days' rate). */
export const GROWTH_WINDOW_DAYS = 30;
/** Per-entry storage beyond the text columns (seq, kind, times, two hashes, index pages) — a fixed estimate. */
export const ROW_OVERHEAD_BYTES = 256;
/** Re-check after this many recorded sales. */
export const CHECK_EVERY_SALES = 50;

export interface JournalStats {
  count: number;
  /** UTF-8 bytes of body_json + printed_text over all entries. */
  bytes: number;
  /** created_at of the first entry (ISO), null when empty. */
  firstAt: string | null;
  /** Entries created in the last GROWTH_WINDOW_DAYS. */
  recentCount: number;
}

export interface StorageCheck {
  level: StorageLevel;
  /** null = this build can't read free space (Expo Go / no native module). */
  freeBytes: number | null;
  /** Average stored bytes per journal entry (incl. ROW_OVERHEAD_BYTES), 0 when the journal is empty. */
  avgEntryBytes: number;
  /** Estimated journal growth per day in bytes (0 = no entries in the window). */
  bytesPerDay: number;
  /** Days of journal the free space covers; null = no measurable growth. */
  daysLeft: number | null;
  checkedAt: string;
}

/** The ISO time GROWTH_WINDOW_DAYS before `now` — the `sinceIso` for `localStore.journalStats`. */
export function growthWindowStart(now: Date): string {
  return new Date(now.getTime() - GROWTH_WINDOW_DAYS * DAY_MS).toISOString();
}

/** Journal growth per day: average entry size × entries per day over the window (a journal younger than the window is
 * measured over its own age, at least one day, so a first busy morning doesn't read as a year's rate). */
export function journalBytesPerDay(stats: JournalStats, now: Date): { avgEntryBytes: number; bytesPerDay: number } {
  if (stats.count <= 0) return { avgEntryBytes: 0, bytesPerDay: 0 };
  const avgEntryBytes = stats.bytes / stats.count + ROW_OVERHEAD_BYTES;
  let windowDays = GROWTH_WINDOW_DAYS;
  const first = stats.firstAt ? Date.parse(stats.firstAt) : NaN;
  if (Number.isFinite(first)) {
    const ageDays = (now.getTime() - first) / DAY_MS;
    windowDays = Math.min(GROWTH_WINDOW_DAYS, Math.max(1, ageDays));
  }
  return { avgEntryBytes, bytesPerDay: (Math.max(0, stats.recentCount) / windowDays) * avgEntryBytes };
}

export function evaluateStorage(freeBytes: number | null, stats: JournalStats, now: Date): StorageCheck {
  const { avgEntryBytes, bytesPerDay } = journalBytesPerDay(stats, now);
  const checkedAt = now.toISOString();
  if (freeBytes === null || !Number.isFinite(freeBytes) || freeBytes < 0) {
    return { level: 'UNKNOWN', freeBytes: null, avgEntryBytes, bytesPerDay, daysLeft: null, checkedAt };
  }
  const daysLeft = bytesPerDay > 0 ? freeBytes / bytesPerDay : null;
  let level: StorageLevel = 'OK';
  if (daysLeft !== null && daysLeft < CRITICAL_DAYS) level = 'CRITICAL';
  else if ((daysLeft !== null && daysLeft < WARN_DAYS) || freeBytes < WARN_FREE_BYTES) level = 'WARN';
  return { level, freeBytes, avgEntryBytes, bytesPerDay, daysLeft, checkedAt };
}

/** "12.3 GB" / "850 MB". */
export function formatFreeBytes(bytes: number): string {
  if (bytes >= GB) {
    const g = bytes / GB;
    return `${g >= 10 ? Math.floor(g) : Math.floor(g * 10) / 10} GB`;
  }
  return `${Math.floor(bytes / MB)} MB`;
}

function daysText(days: number): string {
  if (days >= 3650) return 'more than 10 years';
  const d = Math.floor(days);
  return `about ${d} day${d === 1 ? '' : 's'}`;
}

/** Settings "Storage" line value: "12.3 GB free · about 900 days of journal". */
export function storageSummaryText(c: StorageCheck): string {
  if (c.level === 'UNKNOWN' || c.freeBytes === null) return 'Free space can’t be read in this build';
  const days = c.daysLeft === null ? 'no journal growth measured yet' : `${daysText(c.daysLeft)} of journal`;
  return `${formatFreeBytes(c.freeBytes)} free · ${days}${c.level === 'CRITICAL' ? ' — almost full' : c.level === 'WARN' ? ' — getting low' : ''}`;
}

/** Banner for the Sell screen / Settings, null when OK / UNKNOWN. Informational — never blocks selling. */
export function storageBanner(c: StorageCheck): { kind: 'warning' | 'danger'; title: string; message: string } | null {
  if (c.level === 'OK' || c.level === 'UNKNOWN' || c.freeBytes === null) return null;
  const free = formatFreeBytes(c.freeBytes);
  const days = c.daysLeft === null ? '' : ` — ${daysText(c.daysLeft)} of journal at the current rate`;
  if (c.level === 'CRITICAL') {
    return {
      kind: 'danger',
      title: 'Storage almost full',
      message: `Only ${free} free${days}. Export the journal (Settings) and free space on the tablet now — when it is full, sales can’t be saved.`,
    };
  }
  return {
    kind: 'warning',
    title: 'Storage getting low',
    message: `${free} free${days}. Export the journal (Settings) and free space on the tablet soon.`,
  };
}

export const STORAGE_FULL_MESSAGE =
  'Storage full — export the journal (Settings) and free space on the tablet. The sale was not made.';

/** True for an SQLite "database or disk is full" (SQLITE_FULL), a disk I/O error (SQLITE_IOERR) or ENOSPC. */
export function isStorageFullError(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.name} ${e.message}` : typeof e === 'string' ? e : '';
  return /SQLITE_FULL|database or disk is full|disk is full|SQLITE_IOERR|disk I\/O error|ENOSPC|no space left on device/i.test(msg);
}

/** The cashier's message for a failed sale write: the storage-full wording, or null (show the error as it is). */
export function storageFullMessageOf(e: unknown): string | null {
  return isStorageFullError(e) ? STORAGE_FULL_MESSAGE : null;
}
