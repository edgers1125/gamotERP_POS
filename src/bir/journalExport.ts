// B7 "Export journal" (GamotERP docs/plans/pos-offline-unlimited.md §B 7; docs/claude/bir-readings.md "Journal export")
// — the PURE part: period rules, passphrase rules, the manifest, the export document streamed as JSON text chunks, the
// EXPORT journal entry body, the 30-day reminder and the document verifier (the office tool + self-test use it).
// No React Native / Expo imports (scripts/journal-export-selftest.ts and scripts/journal-export-decrypt.ts run it).
//
// The document (the plaintext that the file encrypts) is ONE JSON object, keys in this order:
//   { "manifest": ExportManifest,
//     "journal": JournalEntry[],                 // a CONTIGUOUS seq run (first_seq … last_seq), so the chain is checkable
//     "readings": ExportReading[],               // X / Z / reprints of the period with their signed ops (the Z signature
//                                                //   over a payload naming the chain head = the signed checkpoint)
//     "unsynced": { "outbox": ExportOp[], "readings": ExportOp[] } }   // every op not yet accepted, ANY date
import { GENESIS_HASH, verifyJournalRun, type JournalEntry } from './journal';

export const EXPORT_FORMAT = 'GERPJX1';
export const EXPORT_FORMAT_VERSION = 1;
/** PBKDF2-HMAC-SHA256 iterations written into new files (the file header carries the count actually used). */
export const EXPORT_KDF_ITERATIONS = 210_000;
export const EXPORT_PASSPHRASE_MIN = 10;
export const EXPORT_REMINDER_DAYS = 30;
/** Plaintext bytes per encrypted chunk (the Kotlin writer and the Node tools use the header's value). */
export const EXPORT_CHUNK_SIZE = 65_536;

const DAY_MS = 24 * 3_600_000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** The instant a Manila business day starts (Asia/Manila is a fixed UTC+08:00 — same as @shared/business-day). */
export function manilaDayStartIso(ymd: string): string {
  return new Date(`${ymd}T00:00:00+08:00`).toISOString();
}
/** The next day's start (exclusive end). */
export function manilaDayEndIso(ymd: string): string {
  return new Date(new Date(`${ymd}T00:00:00+08:00`).getTime() + DAY_MS).toISOString();
}

function validYmd(s: string): boolean {
  if (!YMD.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Why the period can't be exported (null = fine). `today` = the Manila business day now. */
export function exportPeriodProblem(from: string, to: string, today: string): string | null {
  if (!validYmd(from) || !validYmd(to)) return 'Enter the period as YYYY-MM-DD.';
  if (from > to) return 'The period starts after it ends.';
  if (from > today) return 'The period starts in the future.';
  return null;
}

/** Why the passphrase can't be used (null = fine). Never logged, never stored. */
export function passphraseProblem(passphrase: string, again: string): string | null {
  if ([...passphrase].length < EXPORT_PASSPHRASE_MIN) return `The passphrase needs at least ${EXPORT_PASSPHRASE_MIN} characters.`;
  if (passphrase.trim() !== passphrase) return 'The passphrase can’t start or end with a space.';
  if (passphrase !== again) return 'The two passphrases don’t match.';
  return null;
}

/** Quick periods for the picker (Manila days): this month, last month, last 30 days. */
export function quickPeriods(today: string): { label: string; from: string; to: string }[] {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const pad = (n: number) => String(n).padStart(2, '0');
  const firstThis = `${y}-${pad(m)}-01`;
  const lastMonthY = m === 1 ? y - 1 : y;
  const lastMonthM = m === 1 ? 12 : m - 1;
  const firstLast = `${lastMonthY}-${pad(lastMonthM)}-01`;
  const endLast = new Date(new Date(`${firstThis}T00:00:00Z`).getTime() - DAY_MS).toISOString().slice(0, 10);
  const start30 = new Date(new Date(`${today}T00:00:00Z`).getTime() - 29 * DAY_MS).toISOString().slice(0, 10);
  return [
    { label: 'This month', from: firstThis, to: today },
    { label: 'Last month', from: firstLast, to: endLast },
    { label: 'Last 30 days', from: start30, to: today },
  ];
}

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_FORMAT_VERSION;
  exported_at: string;
  app_version: string;
  exported_by: { user_id: number; name: string };
  company: { id: number | null; name: string | null };
  branch: { id: number | null; name: string | null };
  terminal: { id: number; code: string | null; name: string | null; invoice_prefix: string | null };
  device_id: number;
  bir: { min: string | null; serial_number: string | null; ptu_number: string | null; ptu_issued_at: string | null; tin: string | null };
  period: { from: string; to: string; time_zone: 'Asia/Manila' };
  journal: {
    /** Entries in the file (0 = no journal entry in the period). */
    entry_count: number;
    first_seq: number | null;
    last_seq: number | null;
    /** prev_hash of the first entry — the hash the run continues from (64 zeros when it starts at entry #1). */
    first_prev_hash: string | null;
    first_hash: string | null;
    last_hash: string | null;
    /** The whole journal's head when the file was made. */
    head_at_export: { seq: number; hash: string } | null;
  };
  readings: { count: number; z_count: number };
  unsynced: { outbox: number; readings: number };
}

/** One reading / reprint row of the period with its signed op. */
export interface ExportReading {
  client_uuid: string;
  type: 'Z_READING' | 'X_READING' | 'REPRINT';
  business_date: string | null;
  z_counter: number | null;
  created_at: string;
  journal_seq: number;
  status: 'PENDING' | 'DONE' | 'REJECTED';
  payload: unknown;
  signature: string;
  result: unknown;
}

/** One signed op not yet accepted by the server (outbox SALE / VOID / DRAWER_*, or a reading op). */
export interface ExportOp {
  client_uuid: string;
  type: string;
  created_at: string;
  status: 'PENDING' | 'REJECTED';
  payload: unknown;
  signature: string;
  last_error: string | null;
}

export interface JournalRunInfo {
  count: number;
  first: { seq: number; prev_hash: string; hash: string } | null;
  last: { seq: number; hash: string } | null;
}

export function buildExportManifest(input: {
  exportedAt: string;
  appVersion: string;
  exportedBy: { userId: number; name: string };
  terminal: {
    id: number;
    code?: string | null;
    name?: string | null;
    invoice_prefix?: string | null;
    company?: { id?: number | null; name?: string | null } | null;
    branch?: { id?: number | null; name?: string | null } | null;
  };
  deviceId: number;
  bir: ExportManifest['bir'];
  period: { from: string; to: string };
  run: JournalRunInfo;
  head: { seq: number; hash: string } | null;
  readings: { count: number; zCount: number };
  unsynced: { outbox: number; readings: number };
}): ExportManifest {
  const t = input.terminal;
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_FORMAT_VERSION,
    exported_at: input.exportedAt,
    app_version: input.appVersion,
    exported_by: { user_id: input.exportedBy.userId, name: input.exportedBy.name },
    company: { id: t.company?.id ?? null, name: t.company?.name ?? null },
    branch: { id: t.branch?.id ?? null, name: t.branch?.name ?? null },
    terminal: { id: t.id, code: t.code ?? null, name: t.name ?? null, invoice_prefix: t.invoice_prefix ?? null },
    device_id: input.deviceId,
    bir: input.bir,
    period: { from: input.period.from, to: input.period.to, time_zone: 'Asia/Manila' },
    journal: {
      entry_count: input.run.count,
      first_seq: input.run.first?.seq ?? null,
      last_seq: input.run.last?.seq ?? null,
      first_prev_hash: input.run.first?.prev_hash ?? null,
      first_hash: input.run.first?.hash ?? null,
      last_hash: input.run.last?.hash ?? null,
      head_at_export: input.head,
    },
    readings: { count: input.readings.count, z_count: input.readings.zCount },
    unsynced: { outbox: input.unsynced.outbox, readings: input.unsynced.readings },
  };
}

/** Suggested file name: gamoterp-journal-<terminal code>-<from>_<to>.gerpjx */
export function exportFileName(m: ExportManifest): string {
  const code = (m.terminal.code ?? `T${m.terminal.id}`).replace(/[^A-Za-z0-9_-]+/g, '-');
  return `gamoterp-journal-${code}-${m.period.from}_${m.period.to}.gerpjx`;
}

/** Async (or sync) pages of rows — the store reads the journal page by page so a big journal is never held twice. */
export type PageSource<T> = AsyncIterable<T[]> | Iterable<T[]>;

/**
 * The export document as JSON text chunks (one chunk per page of rows, never splitting a row), ready to be encrypted
 * chunk by chunk. JSON.parse of the concatenation = { manifest, journal, readings, unsynced }.
 */
export async function* exportDocumentChunks(
  manifest: ExportManifest,
  sources: { journal: PageSource<JournalEntry>; readings: PageSource<ExportReading>; outbox: PageSource<ExportOp>; readingOps: PageSource<ExportOp> },
): AsyncGenerator<string> {
  yield `{"manifest":${JSON.stringify(manifest)},"journal":[`;
  yield* arrayBody(sources.journal);
  yield '],"readings":[';
  yield* arrayBody(sources.readings);
  yield '],"unsynced":{"outbox":[';
  yield* arrayBody(sources.outbox);
  yield '],"readings":[';
  yield* arrayBody(sources.readingOps);
  yield ']}}';
}

async function* arrayBody<T>(source: PageSource<T>): AsyncGenerator<string> {
  let first = true;
  for await (const page of source as AsyncIterable<T[]>) {
    if (!page.length) continue;
    const text = page.map((r) => JSON.stringify(r)).join(',');
    yield first ? text : `,${text}`;
    first = false;
  }
}

/** The EXPORT journal entry's body (recorded once the file is written). Never the passphrase. */
export function exportJournalBody(m: ExportManifest, file: { bytes: number; sha256: string }): Record<string, unknown> {
  return {
    format: m.format,
    version: m.version,
    exported_by_user_id: m.exported_by.user_id,
    terminal_id: m.terminal.id,
    period: { from: m.period.from, to: m.period.to },
    entry_count: m.journal.entry_count,
    first_seq: m.journal.first_seq,
    last_seq: m.journal.last_seq,
    first_hash: m.journal.first_hash,
    last_hash: m.journal.last_hash,
    readings: m.readings.count,
    unsynced_outbox: m.unsynced.outbox,
    unsynced_readings: m.unsynced.readings,
    file_bytes: file.bytes,
    file_sha256: file.sha256,
  };
}

/**
 * The 30-day reminder (Settings + Check-in; never blocks). Since the last export, or — never exported — since the
 * journal's first entry (a new journal gets 30 days' grace). null = no reminder.
 */
export function exportReminder(lastExportAt: string | null, firstEntryAt: string | null, nowMs: number): string | null {
  const since = lastExportAt ?? firstEntryAt;
  if (!since) return null;
  const t = Date.parse(since);
  if (Number.isNaN(t)) return null;
  const days = Math.floor((nowMs - t) / DAY_MS);
  if (days < EXPORT_REMINDER_DAYS) return null;
  return lastExportAt
    ? `The journal hasn’t been exported for ${days} days — export it in Settings → Journal export (at least monthly).`
    : 'The journal has never been exported — export it in Settings → Journal export (at least monthly).';
}

export interface ExportVerifyResult {
  ok: boolean;
  checked: number;
  problems: string[];
}

/** Checks a decrypted export: the entries are a gapless chain continuing from first_prev_hash and match the manifest. */
export function verifyExportDocument(doc: { manifest: ExportManifest; journal: JournalEntry[] }): ExportVerifyResult {
  const problems: string[] = [];
  const m = doc.manifest;
  const entries = doc.journal;
  if (m.format !== EXPORT_FORMAT) problems.push(`Unknown format ${String(m.format)}.`);
  if (entries.length !== m.journal.entry_count) problems.push(`The manifest says ${m.journal.entry_count} entries; the file has ${entries.length}.`);
  let checked = 0;
  if (entries.length) {
    const first = entries[0]!;
    const last = entries[entries.length - 1]!;
    if (first.seq !== m.journal.first_seq || last.seq !== m.journal.last_seq) problems.push('The entry numbers differ from the manifest.');
    if (first.prev_hash !== m.journal.first_prev_hash) problems.push('The first entry’s previous hash differs from the manifest.');
    if (first.hash !== m.journal.first_hash || last.hash !== m.journal.last_hash) problems.push('The first / last hash differs from the manifest.');
    if (first.seq === 1 && first.prev_hash !== GENESIS_HASH) problems.push('Entry #1 does not start from the genesis hash.');
    // Continue the chain from the entry before the first (seq − 1, its hash = first.prev_hash).
    const start = first.seq > 1 ? { head: { seq: first.seq - 1, hash: first.prev_hash }, checked: 0 } : { head: null, checked: 0 };
    const r = verifyJournalRun(start, entries);
    if ('problem' in r) problems.push(r.problem.problem);
    else checked = r.state.checked;
  }
  return { ok: problems.length === 0, checked, problems };
}
