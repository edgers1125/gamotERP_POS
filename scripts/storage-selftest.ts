// Self-test of the B6 storage capacity check (src/bir/storageCheck.ts; docs/claude/bir-readings.md "Storage check") —
// no device, no database.
//
// Run from the app root:
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/storage-selftest.ts
// Exit code 0 = all passed, 1 = a check failed.
import {
  CRITICAL_DAYS,
  GB,
  MB,
  ROW_OVERHEAD_BYTES,
  STORAGE_FULL_MESSAGE,
  WARN_DAYS,
  evaluateStorage,
  formatFreeBytes,
  growthWindowStart,
  isStorageFullError,
  journalBytesPerDay,
  storageBanner,
  storageFullMessageOf,
  storageSummaryText,
  type JournalStats,
} from '../src/bir/storageCheck';

declare const process: { exitCode?: number };

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++;
  if (!ok) {
    failures++;
    console.log(`FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  }
}
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));

const now = new Date('2026-12-05T04:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (d: number) => new Date(now.getTime() - d * DAY).toISOString();

// 1000 entries × 1744 text bytes (avg 2000 with overhead); 300 in the last 30 days → 10 / day → 20 000 B/day.
const old: JournalStats = { count: 1000, bytes: 1000 * (2000 - ROW_OVERHEAD_BYTES), firstAt: daysAgo(200), recentCount: 300 };
const g = journalBytesPerDay(old, now);
check('avg entry bytes incl. overhead', near(g.avgEntryBytes, 2000), g);
check('bytes per day = avg × 30-day rate', near(g.bytesPerDay, 20000), g);
check('growth window start = 30 days before', growthWindowStart(now) === daysAgo(30));

// Empty journal: no growth, level by free bytes only.
const empty: JournalStats = { count: 0, bytes: 0, firstAt: null, recentCount: 0 };
check('empty: no growth', journalBytesPerDay(empty, now).bytesPerDay === 0);
check('empty + 8 GB → OK, daysLeft null', (() => { const c = evaluateStorage(8 * GB, empty, now); return c.level === 'OK' && c.daysLeft === null; })());
check('empty + 400 MB → WARN (< 500 MB)', evaluateStorage(400 * MB, empty, now).level === 'WARN');
check('empty + exactly 500 MB → OK', evaluateStorage(500 * MB, empty, now).level === 'OK');

// Days-left thresholds (days decide once ≥ 500 MB is free).
const level = (free: number, s: JournalStats = old) => evaluateStorage(free, s, now);
check('daysLeft = free / per day', near(level(GB).daysLeft!, GB / 20000));
// Use a heavy journal so the day thresholds fall above 500 MB: 100 000 entries/30 days × 2000 B → ≈ 6.67 MB/day.
const heavy: JournalStats = { count: 200000, bytes: 200000 * (2000 - ROW_OVERHEAD_BYTES), firstAt: daysAgo(400), recentCount: 100000 };
const hp = journalBytesPerDay(heavy, now).bytesPerDay;
check('heavy rate', near(hp, (100000 / 30) * 2000), hp);
check('heavy: 120 days → OK', level(hp * 120, heavy).level === 'OK');
check('heavy: exactly 90 days → OK', level(hp * WARN_DAYS, heavy).level === 'OK');
check('heavy: 89 days → WARN', level(hp * 89, heavy).level === 'WARN');
check('heavy: exactly 30 days → WARN', level(hp * CRITICAL_DAYS, heavy).level === 'WARN');
check('heavy: 29 days → CRITICAL', level(hp * 29, heavy).level === 'CRITICAL');
check('light: 600 MB free (~31k days) → OK', level(600 * MB).level === 'OK');
check('light: 499 MB free → WARN (bytes floor)', level(499 * MB).level === 'WARN');
check('light: 0.5 MB free (< 30 days) → CRITICAL', level(0.5 * MB).level === 'CRITICAL');
check('0 free → CRITICAL when growing', level(0).level === 'CRITICAL');
check('0 free + empty journal → WARN', evaluateStorage(0, empty, now).level === 'WARN');

// Young journal: measured over its own age (≥ 1 day), not 30 days.
const young: JournalStats = { count: 50, bytes: 50 * (1000 - ROW_OVERHEAD_BYTES), firstAt: daysAgo(5), recentCount: 50 };
check('young journal: 50 entries / 5 days × 1000 B', near(journalBytesPerDay(young, now).bytesPerDay, 10000));
const fresh: JournalStats = { count: 10, bytes: 10 * (1000 - ROW_OVERHEAD_BYTES), firstAt: daysAgo(0.1), recentCount: 10 };
check('first-day journal: at least one day', near(journalBytesPerDay(fresh, now).bytesPerDay, 10000));
const quiet: JournalStats = { count: 500, bytes: 500 * 1000, firstAt: daysAgo(300), recentCount: 0 };
check('no entries in 30 days → no growth, daysLeft null', evaluateStorage(2 * GB, quiet, now).daysLeft === null);
const badFirst: JournalStats = { ...old, firstAt: 'not a date' };
check('unparseable firstAt → 30-day window', near(journalBytesPerDay(badFirst, now).bytesPerDay, 20000));

// Unknown free space (Expo Go / no native module).
const unk = evaluateStorage(null, old, now);
check('null free → UNKNOWN', unk.level === 'UNKNOWN' && unk.daysLeft === null);
check('NaN free → UNKNOWN', evaluateStorage(NaN, old, now).level === 'UNKNOWN');
check('UNKNOWN → no banner', storageBanner(unk) === null);
check('UNKNOWN summary', storageSummaryText(unk).includes('can’t be read'), storageSummaryText(unk));

// Wording.
check('format 12.34 GB → 12 GB', formatFreeBytes(12.34 * GB) === '12 GB', formatFreeBytes(12.34 * GB));
check('format 3.47 GB → 3.4 GB', formatFreeBytes(3.47 * GB) === '3.4 GB', formatFreeBytes(3.47 * GB));
check('format 850 MB', formatFreeBytes(850.6 * MB) === '850 MB', formatFreeBytes(850.6 * MB));
const okC = level(8 * GB);
check('OK → no banner', storageBanner(okC) === null);
check('OK summary', /^8 GB free · (about \d+ days|more than 10 years) of journal$/.test(storageSummaryText(okC)), storageSummaryText(okC));
const warnC = level(hp * 60, heavy);
const wb = storageBanner(warnC);
check('WARN banner = warning', wb?.kind === 'warning' && wb.title === 'Storage getting low' && /about 60 days/.test(wb.message), wb);
check('WARN summary suffix', storageSummaryText(warnC).endsWith('— getting low'), storageSummaryText(warnC));
const critC = level(hp * 10, heavy);
const cb = storageBanner(critC);
check('CRITICAL banner = danger, harder wording', cb?.kind === 'danger' && cb.title === 'Storage almost full' && /now/.test(cb.message) && /about 10 days/.test(cb.message), cb);
check('CRITICAL summary suffix', storageSummaryText(critC).endsWith('— almost full'));
const lowEmpty = storageBanner(evaluateStorage(300 * MB, empty, now));
check('WARN by bytes only: no days text', lowEmpty?.kind === 'warning' && !/days/.test(lowEmpty.message), lowEmpty);

// Storage-full sale errors.
check('SQLITE_FULL', isStorageFullError(new Error('SQLITE_FULL: database or disk is full')));
check('op-sqlite style message', isStorageFullError(new Error('[op-sqlite] SQL execution error: database or disk is full')));
check('disk I/O error', isStorageFullError(new Error('disk I/O error')));
check('SQLITE_IOERR code', isStorageFullError(new Error('SQLITE_IOERR_WRITE')));
check('ENOSPC string', isStorageFullError('ENOSPC: no space left on device'));
check('other error → not storage', !isStorageFullError(new Error('UNIQUE constraint failed: sales.invoice_seq')));
check('non-error → false', !isStorageFullError({ message: 'disk is full' }) && !isStorageFullError(undefined));
check('message mapped', storageFullMessageOf(new Error('database or disk is full')) === STORAGE_FULL_MESSAGE);
check('message wording', STORAGE_FULL_MESSAGE.startsWith('Storage full — export the journal (Settings) and free space') && STORAGE_FULL_MESSAGE.endsWith('The sale was not made.'));
check('other → null', storageFullMessageOf(new Error('boom')) === null);

console.log(`${checks - failures}/${checks} storage checks passed`);
if (failures) process.exitCode = 1;
