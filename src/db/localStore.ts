// P-A2 — the POS app's local, SQLCipher-encrypted store (contract: src/contracts.ts `LocalStore`).
//
// Invoice numbers: the device owns its counters. `recordSale` runs under `counterLock` (one sale at a time, and
// nothing else that writes counters can interleave), reads the next seq, builds + signs the payload OUTSIDE any SQL
// transaction (signing is async native work), then in ONE SQL transaction re-checks that the counter still holds that
// seq, advances it, inserts the sale and inserts its signed outbox op. So a number is either fully used (counter
// advanced + sale saved + op queued) or not used at all — never printed-but-unsaved, reused or skipped.
//
// Outbox rows are never deleted: PENDING → DONE (RECORDED / DUPLICATE) or REJECTED (kept and shown to a manager — the
// server stores results by client_uuid, so re-sending the same op would only return the same rejection).
import * as Crypto from 'expo-crypto';

import { canonicalJson } from '@pos-api/contract';
import type {
  DrawerClosePayload,
  DrawerMovementKind,
  DrawerMovementPayload,
  DrawerOpenPayload,
  PosApprovalKind,
  PosApprover,
  PosBrand,
  PosBootstrap,
  PosCatalog,
  PosCatalogItem,
  PosCounters,
  PosDisplayImage,
  PosPaymentMethod,
  PosPrescriptionDoctorList,
  PosTerminalInfo,
  SalePayload,
  SyncOp,
  SyncOpResult,
} from '@pos-api/contract';
import { businessDate } from '@shared/business-day';
import { formatInvoiceNumber } from '@shared/invoice-number';

import { clockChangeOf, clockSampleNeedsSave, type ClockSample } from '../bir/clockChange';
import { JOURNAL_KINDS, nextJournalEntry, verifyJournalRun, type JournalEntry, type JournalKind, type JournalVerifyState } from '../bir/journal';
import {
  lastZOf,
  type PosReadingOp,
  type PosReadingResult,
  type PosReprintDocument,
  type PosReprintPayload,
  type PosResendReplyPayload,
  type PosXReadingPayload,
  type PosZReadingPayload,
} from '../bir/readingContract';
import {
  computeReading,
  drawerOverlapsDay,
  drawerTallyUntil,
  maxDay,
  openReadingDays,
  readingBodyDraft,
  resolvePreviousZ,
  saleFiguresOf,
  autoZClockProblem,
  autoZDays,
  zActivityDays,
  zBodyDraft,
  zClosedThroughOf,
  zReadingProblem,
  type ComputedReading,
  type ZTrigger,
  type ItemFlags,
  type PreviousZ,
  type ReadingBodyDraft,
  type ReadingDrawerInput,
  type ReadingInput,
  type ReadingRefund,
  type ReadingSale,
  type LocalEntryRole,
  type ZBodyDraft,
} from '../bir/readings';
import { manilaDayEndIso, manilaDayStartIso, type ExportOp, type ExportReading } from '../bir/journalExport';
import { readingTextLines, reprintTextLines } from '../bir/readingText';
import { resendReplyPayload, type ResendSummary } from '../bir/resend';
import { ORDER_SLIP_NO_READINGS, documentFields, invoiceModeOf, isOrderSlipPayload, slipRef, type SalePayloadWithMode } from '../sale/orderSlip';
import type {
  EnrollmentState,
  JournalExportPlan,
  LocalReadingRow,
  LocalSale,
  LocalStore,
  ReadingDays,
  ReadingKind,
  ReadingOptions,
  ReadingPreview,
  RecordedReading,
} from '../contracts';
import { autoTime } from '../device/autoTime';
import { stampClock } from '../device/clockStamp';
import { jose } from '../device/jose';
import { EMPTY_LICENSE_RECORD, type LeaseIds, type LicenseEvaluation, type LicenseRecord } from '../license/lease';
import { evaluateStoredLicense, FLOOR_PERSIST_STEP_MS } from '../license/licenseEval';
import {
  DRAWER_MAX_AMOUNT,
  DRAWER_NOTE_MAX,
  DRAWER_REASON_MAX,
  drawerSellProblem,
  drawerTally,
  saleCountsInDrawer,
  type DrawerSyncState,
  type DrawerTally,
  type LocalDrawerMovement,
  type LocalDrawerSession,
  type TallySale,
} from '../drawer/cashDrawer';
import { money } from '../sale/money';
import { initDatabase, json, jsonOrNull, num, rows, str, strOrNull, withDb, type BatchCommand, type Conn, type Row } from './database';
import { emitLocalStoreEvent } from './events';
import { Mutex } from './mutex';
import {
  APP_VERSION,
  AUTO_TIME_OFF_MESSAGE,
  blockReason,
  compareVersions,
  encodeInactive,
  loadStoredInactive,
  offlineWarning,
  platformInactive,
  setPlatformInactive,
  UNKNOWN_MIN_VERSION,
  zClosedReason,
  type InactiveInfo,
} from './policy';

const counterLock = new Mutex();

const META_REVOKED = 'revoked';
const META_UPDATE_REQUIRED = 'update_required';
const META_APPROVERS_VERSION = 'approvers_version';
// The doctors list of the Rx step (GET /pos/prescription-doctors, src/sale/doctors.ts): the whole list + its version as
// one JSON value (≤ 5,000 doctors). Company data → cleared on (re-)enroll, like the approvers.
const META_DOCTORS = 'doctors_cache';
// The `bootstrap_version` of the last bootstrap saved (real-time `versions.terminal`); absent = unknown.
const META_BOOTSTRAP_VERSION = 'bootstrap_version';
// Brand cache (src/ui/brandSource.ts): one row per cashier + one per logo checksum, in the key/value meta table.
const META_CASHIER_BRAND = 'cashierbrand:';
const META_BRAND_LOGO = 'brandlogo:';
// Receipt logo (src/sale/receiptAssets.ts): one row, keyed by the logo's checksum.
const META_RECEIPT_LOGO = 'receiptlogo:';
// License lease (src/license/, contract "License lease"): the record (JSON LicenseRecord) and, separately, the floor
// for "now" (last trusted server time, epoch ms) — raised by judgeLicense, set from a fresh lease by the license module.
const META_LICENSE = 'license';
const META_LICENSE_FLOOR = 'license_floor_ms';
// Device time (ISO) of the last successful server contact — the "not checked in for N h" banner.
const META_LAST_CHECK_IN = 'last_check_in_at';
// Paused by the administrator (403 COMPANY_INACTIVE / TERMINAL_INACTIVE / MODULE_NOT_INCLUDED — policy.ts): JSON
// InactiveInfo; present = paused, survives a restart until a check-in succeeds.
const META_INACTIVE = 'inactive';
// Clock watch (§B8, src/bir/clockChange.ts): the reference sample (JSON ClockSample) a set clock is measured against.
const META_CLOCK_SAMPLE = 'clock_sample';
// BIR readings: per terminal (`<prefix><terminalId>`), the highest business day a SERVER Z reported, as applied by a
// device Z (YYYY-MM-DD; max-only, written in that Z's transaction) — `resolvePreviousZ` storedFloor.
const META_SERVER_REPORTED_THROUGH = 'bir_server_reported_through:';
// BIR readings: the Zs recorded here whose FIRST print hasn't happened yet (JSON string[] of client_uuids) — added in
// the Z's own transaction, removed by markReadingPrinted. The Readings tab shows them as "Z of <date> ready to print".
const META_Z_UNPRINTED = 'bir_z_unprinted';
// B7 "Export journal": the last completed export (JSON { at, period }) — the 30-day reminder (Settings + Check-in).
const META_LAST_JOURNAL_EXPORT = 'journal_last_export';
// W1b resend: the last handling of a server resend request (JSON ResendSummary) — the quiet line on the Readings tab.
const META_RESEND_SUMMARY = 'bir_resend_last';
// Invoice mode (src/sale/orderSlip.ts): the tablet's OWN order-slip counters (next value; absent = 1). Never reset, never
// decreased; the BIR invoice / return counters never move for a slip.
const META_ORDER_SLIP_NEXT = 'order_slip_next';
const META_ORDER_SLIP_RETURN_NEXT = 'order_slip_return_next';
// Rows per page when streaming an export (never the whole journal in memory at once).
const EXPORT_PAGE = 200;

type SyncState = LocalSale['sync_status'];

// ---- mapping ------------------------------------------------------------------------------------------------------

function saleFromRow(r: Row): LocalSale {
  const voidedAt = strOrNull(r.voided_at);
  return {
    client_uuid: str(r.client_uuid),
    invoice_number: str(r.invoice_number),
    payload: json<SalePayload>(r.payload_json),
    sync_status: str(r.sync_status) as SyncState,
    sync_result: jsonOrNull<SyncOpResult>(r.sync_result_json),
    voided: voidedAt
      ? {
          voided_at: voidedAt,
          reason: strOrNull(r.void_reason) ?? '',
          sync_status: (strOrNull(r.void_sync_status) ?? 'PENDING') as SyncState,
        }
      : null,
    refunded: num(r.refunded) === 1,
  };
}

function opFromRow(r: Row): SyncOp {
  return {
    client_uuid: str(r.client_uuid),
    type: str(r.type) as SyncOp['type'],
    created_at: str(r.created_at),
    payload: json<SyncOp['payload']>(r.payload_json),
    signature: str(r.signature),
  };
}

function drawerSessionFromRow(r: Row): LocalDrawerSession {
  const closedById = r.closed_by_user_id;
  return {
    client_uuid: str(r.client_uuid),
    device_id: num(r.device_id),
    pos_terminal_id: num(r.pos_terminal_id),
    terminal_name: str(r.terminal_name),
    opened_at: str(r.opened_at),
    opened_by: { id: num(r.opened_by_user_id), name: str(r.opened_by_name) },
    opening_float: str(r.opening_float),
    status: str(r.status) as LocalDrawerSession['status'],
    sync_status: str(r.sync_status) as DrawerSyncState,
    closed_at: strOrNull(r.closed_at),
    closed_by: closedById === null || closedById === undefined ? null : { id: num(closedById), name: strOrNull(r.closed_by_name) ?? '' },
    counted_cash: strOrNull(r.counted_cash),
    expected_cash: strOrNull(r.expected_cash),
    close_note: strOrNull(r.close_note),
    close_sync_status: strOrNull(r.close_sync_status) as DrawerSyncState | null,
  };
}

function drawerMovementFromRow(r: Row): LocalDrawerMovement {
  return {
    client_uuid: str(r.client_uuid),
    session_client_uuid: str(r.session_client_uuid),
    kind: str(r.kind) as DrawerMovementKind,
    amount: str(r.amount),
    reason: str(r.reason),
    user: { id: num(r.user_id), name: str(r.user_name) },
    occurred_at: str(r.occurred_at),
    sync_status: str(r.sync_status) as DrawerSyncState,
  };
}

/** A drawer amount as typed → "123.45", or an error. `allowZero`: the opening float and the count may be 0. */
function drawerAmount(value: string, what: string, allowZero: boolean): string {
  const t = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new Error(`Enter the ${what} as an amount with at most 2 decimals.`);
  const n = Number(t);
  if (!allowZero && !(n > 0)) throw new Error(`The ${what} must be more than zero.`);
  if (n > DRAWER_MAX_AMOUNT) throw new Error(`The ${what} is too large.`);
  return money(n);
}

/** The receipt snapshot's payment methods (sales.receipt_json — src/sale/receipt.ts), read defensively. */
function snapshotMethodsOf(raw: unknown): PosPaymentMethod[] | null {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const m = (JSON.parse(raw) as { paymentMethods?: unknown }).paymentMethods;
    return Array.isArray(m) ? (m as PosPaymentMethod[]) : null;
  } catch {
    return null;
  }
}

/** RECORDED / DUPLICATE → the server has it; a DUPLICATE carrying an error means the stored result was a rejection. */
function syncStateOf(result: SyncOpResult): SyncState {
  if (result.status === 'RECORDED') return 'RECORDED';
  if (result.status === 'DUPLICATE') return result.error ? 'REJECTED' : 'RECORDED';
  return 'REJECTED';
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// ---- internal reads (call inside withDb) ----------------------------------------------------------------------------

async function readEnrollment(conn: Conn): Promise<EnrollmentState | null> {
  const r = rows(await conn.execute('SELECT device_id, terminal_json, enrolled_at FROM enrollment WHERE id = 1'))[0];
  if (!r) return null;
  return { device_id: num(r.device_id), terminal: json<PosTerminalInfo>(r.terminal_json), enrolled_at: str(r.enrolled_at) };
}

async function readCounters(conn: Conn): Promise<PosCounters | null> {
  const r = rows(await conn.execute('SELECT next_invoice_number, next_return_number FROM counters WHERE id = 1'))[0];
  if (!r) return null;
  return { next_invoice_number: num(r.next_invoice_number), next_return_number: num(r.next_return_number) };
}

async function readBootstrap(conn: Conn): Promise<PosBootstrap | null> {
  const r = rows(await conn.execute('SELECT json FROM bootstrap_cache WHERE id = 1'))[0];
  return r ? json<PosBootstrap>(r.json) : null;
}

async function readMeta(conn: Conn, key: string): Promise<string | null> {
  const r = rows(await conn.execute('SELECT value FROM meta WHERE key = ?', [key]))[0];
  return r ? str(r.value) : null;
}

async function readPending(conn: Conn): Promise<{ count: number; oldestAt: string | null; offlineSales: number }> {
  const c = rows(
    await conn.execute(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN type = 'SALE' THEN 1 ELSE 0 END) AS sales FROM outbox WHERE status = 'PENDING'`,
    ),
  )[0];
  const oldest = rows(await conn.execute(`SELECT created_at FROM outbox WHERE status = 'PENDING' ORDER BY id LIMIT 1`))[0];
  return {
    count: c ? num(c.n) : 0,
    oldestAt: oldest ? str(oldest.created_at) : null,
    offlineSales: c && c.sales !== null && c.sales !== undefined ? num(c.sales) : 0,
  };
}

/** The persisted update-required flag, ignored once this build is new enough (or is a different build than the one
 * that was refused — the next call re-checks). */
async function readUpdateRequired(conn: Conn): Promise<string | null> {
  const raw = await readMeta(conn, META_UPDATE_REQUIRED);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { min: string | null; app_version: string };
    if (v.app_version !== APP_VERSION) return null;
    if (v.min && compareVersions(APP_VERSION, v.min) >= 0) return null;
    return v.min ?? UNKNOWN_MIN_VERSION;
  } catch {
    return null;
  }
}

/** Terminal settings: the latest bootstrap's, else the enrollment snapshot's. */
async function readTerminal(conn: Conn): Promise<PosTerminalInfo | null> {
  const b = await readBootstrap(conn);
  if (b) return b.terminal;
  return (await readEnrollment(conn))?.terminal ?? null;
}

async function readOpenDrawer(conn: Conn): Promise<LocalDrawerSession | null> {
  const r = rows(await conn.execute(`SELECT * FROM cash_drawer_sessions WHERE status = 'OPEN' LIMIT 1`))[0];
  return r ? drawerSessionFromRow(r) : null;
}

/** The terminal's payment methods (bootstrap, else the catalog) — which payments are CASH. */
async function readKnownMethods(conn: Conn): Promise<PosPaymentMethod[]> {
  const b = await readBootstrap(conn);
  if (b?.payment_methods?.length) return b.payment_methods;
  if (catalogMemo) return catalogMemo.payment_methods ?? [];
  const r = rows(await conn.execute('SELECT json FROM catalog_cache WHERE id = 1'))[0];
  return r ? (json<PosCatalog>(r.json).payment_methods ?? []) : [];
}

/** The drawer figures for `session` over [opened_at, untilIso) (src/drawer/cashDrawer.ts drawerTally). */
async function readDrawerTally(conn: Conn, session: LocalDrawerSession, untilIso: string): Promise<DrawerTally> {
  const from = session.opened_at;
  // sold_at / refunded_at / opened_at are all Date.toISOString() — string order is time order.
  const saleRows = rows(
    await conn.execute(
      `SELECT payload_json, receipt_json, sync_status, voided_at, void_sync_status FROM sales WHERE sold_at >= ? AND sold_at < ?`,
      [from, untilIso],
    ),
  );
  const sales: TallySale[] = saleRows
    .filter((r) =>
      saleCountsInDrawer({ sync_status: str(r.sync_status), voided_at: strOrNull(r.voided_at), void_sync_status: strOrNull(r.void_sync_status) }),
    )
    .map((r) => ({ payload: json<SalePayload>(r.payload_json), snapshotMethods: snapshotMethodsOf(r.receipt_json) }));
  const refundRows = rows(
    await conn.execute(
      `SELECT s.payload_json, s.receipt_json FROM local_refunds r LEFT JOIN sales s ON s.client_uuid = r.sale_client_uuid
        WHERE r.refunded_at >= ? AND r.refunded_at < ?`,
      [from, untilIso],
    ),
  );
  const refunds = refundRows.map((r) => ({
    sale:
      r.payload_json === null || r.payload_json === undefined
        ? null
        : { payload: json<SalePayload>(r.payload_json), snapshotMethods: snapshotMethodsOf(r.receipt_json) },
  }));
  const movements = rows(
    await conn.execute('SELECT kind, amount FROM cash_drawer_movements WHERE session_client_uuid = ?', [session.client_uuid]),
  ).map((r) => ({ kind: str(r.kind) as DrawerMovementKind, amount: str(r.amount) }));
  return drawerTally({
    openingFloat: session.opening_float,
    sales,
    refunds,
    movements,
    knownMethods: await readKnownMethods(conn),
  });
}

// ---- license lease ------------------------------------------------------------------------------------------------

async function readLicenseRecord(conn: Conn): Promise<LicenseRecord> {
  const raw = await readMeta(conn, META_LICENSE);
  if (!raw) return { ...EMPTY_LICENSE_RECORD };
  try {
    const v = JSON.parse(raw) as Partial<LicenseRecord>;
    return {
      v: 1,
      seen: v.seen === true,
      locked: v.locked === true,
      lease: typeof v.lease === 'string' && v.lease ? v.lease : null,
      last: v.last && typeof v.last === 'object' ? v.last : null,
    };
  } catch {
    // Unreadable → as if a lease had been received but none is usable: never silently drop enforcement.
    return { ...EMPTY_LICENSE_RECORD, seen: true };
  }
}

async function writeLicenseRecord(tx: { execute: Conn['execute'] }, rec: LicenseRecord): Promise<void> {
  await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_LICENSE, JSON.stringify(rec)]);
}

async function readLicenseFloor(conn: Conn): Promise<number> {
  const n = Number(await readMeta(conn, META_LICENSE_FLOOR));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function leaseIdsOf(enrollment: EnrollmentState | null, terminal: PosTerminalInfo | null): LeaseIds | null {
  if (!enrollment || !terminal) return null;
  return { deviceId: enrollment.device_id, terminalId: terminal.id, companyId: terminal.company.id };
}

/** (Re-)enrollment: the stored lease belongs to the old device id — drop it (and the lock: the new device's first
 * token / heartbeat says again). `seen` stays: once a server has issued leases, a fresh enrollment is enforced too
 * (its device token response carries a lease at once). The clock floor is kept. */
async function resetLicenseForEnrollment(tx: { execute: Conn['execute'] }): Promise<void> {
  const r = rows(await tx.execute('SELECT value FROM meta WHERE key = ?', [META_LICENSE]))[0];
  if (!r) return;
  let seen = true;
  try {
    seen = (JSON.parse(str(r.value)) as { seen?: unknown }).seen === true;
  } catch {
    // unreadable → keep enforcing
  }
  await writeLicenseRecord(tx, { ...EMPTY_LICENSE_RECORD, seen });
}

/** The stored lease judged now (src/license/licenseEval.ts); raises the persisted floor in ≥ 1-minute steps. */
async function judgeLicense(conn: Conn): Promise<{ record: LicenseRecord; evaluation: LicenseEvaluation; nowMs: number }> {
  const record = await readLicenseRecord(conn);
  const floorMs = await readLicenseFloor(conn);
  const bootstrap = await readBootstrap(conn);
  const enrollment = await readEnrollment(conn);
  const ids = leaseIdsOf(enrollment, bootstrap?.terminal ?? enrollment?.terminal ?? null);
  const { evaluation, nowMs } = await evaluateStoredLicense(record, floorMs, ids, bootstrap?.license_public_keys);
  if (nowMs >= floorMs + FLOOR_PERSIST_STEP_MS) {
    // Only ever raised here (a concurrent lowering from a fresh lease wins if it lands first).
    await conn.execute(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
      [META_LICENSE_FLOOR, String(Math.floor(nowMs))],
    );
  }
  return { record, evaluation, nowMs };
}

/** Everything a drawer op needs from the DB before it is signed. */
async function readDrawerPre(conn: Conn) {
  return {
    enrollment: await readEnrollment(conn),
    terminal: await readTerminal(conn),
    revoked: (await readMeta(conn, META_REVOKED)) === '1',
    open: await readOpenDrawer(conn),
  };
}

async function insertOutboxOp(
  tx: { execute: Conn['execute'] },
  op: { clientUuid: string; type: SyncOp['type']; createdAt: string; payloadJson: string; signature: string; deviceId: number },
): Promise<void> {
  await tx.execute(
    `INSERT INTO outbox (client_uuid, type, created_at, payload_json, signature, device_id, status)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`,
    [op.clientUuid, op.type, op.createdAt, op.payloadJson, op.signature, op.deviceId],
  );
}

// ---- device journal + BIR readings (src/bir/, docs/claude/bir-readings.md) ------------------------------------------

type TxLike = { execute: Conn['execute'] };

/**
 * Appends one entry to the journal INSIDE the caller's transaction (the connection is exclusive — dbLock — so the chain
 * head can't move meanwhile). A failed append fails the caller's transaction as a whole: no document without its entry.
 */
async function appendJournal(
  tx: TxLike,
  e: { kind: JournalKind; createdAt: string; refClientUuid: string | null; body: unknown; printedText: string | null },
): Promise<{ seq: number; hash: string }> {
  const head = rows(await tx.execute('SELECT seq, hash FROM journal ORDER BY seq DESC LIMIT 1'))[0];
  const bodyJson = canonicalJson(e.body);
  const entry = nextJournalEntry(head ? { seq: num(head.seq), hash: str(head.hash) } : null, {
    kind: e.kind,
    created_at: e.createdAt,
    ref_client_uuid: e.refClientUuid,
    // Hashed exactly as it is read back (parsed from the stored canonical text).
    body: JSON.parse(bodyJson) as unknown,
    printed_text: e.printedText,
  });
  await tx.execute(
    `INSERT INTO journal (seq, kind, created_at, ref_client_uuid, body_json, printed_text, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [entry.seq, entry.kind, entry.created_at, entry.ref_client_uuid, bodyJson, entry.printed_text, entry.prev_hash, entry.hash],
  );
  return { seq: entry.seq, hash: entry.hash };
}

function journalFromRow(r: Row): JournalEntry {
  return {
    seq: num(r.seq),
    kind: str(r.kind) as JournalKind,
    created_at: str(r.created_at),
    ref_client_uuid: strOrNull(r.ref_client_uuid),
    body: json<unknown>(r.body_json),
    printed_text: strOrNull(r.printed_text),
    prev_hash: str(r.prev_hash),
    hash: str(r.hash),
  };
}

function readingRowFrom(r: Row): LocalReadingRow {
  const payload = json<{ printed_text?: string }>(r.payload_json);
  return {
    client_uuid: str(r.client_uuid),
    type: str(r.type) as LocalReadingRow['type'],
    business_date: strOrNull(r.business_date),
    z_counter: r.z_counter === null || r.z_counter === undefined ? null : num(r.z_counter),
    document: strOrNull(r.document) as PosReprintDocument | null,
    ref_client_uuid: strOrNull(r.ref_client_uuid),
    print_no: r.print_no === null || r.print_no === undefined ? null : num(r.print_no),
    created_at: str(r.created_at),
    printed_text: payload.printed_text ?? '',
    status: str(r.status) as LocalReadingRow['status'],
    result: jsonOrNull<PosReadingResult>(r.result_json),
    attempts: num(r.attempts),
    last_error: strOrNull(r.last_error),
  };
}

function readingOpFromRow(r: Row): PosReadingOp {
  return {
    client_uuid: str(r.client_uuid),
    type: str(r.type) as PosReadingOp['type'],
    created_at: str(r.created_at),
    payload: json<PosReadingOp['payload']>(r.payload_json),
    signature: str(r.signature),
  };
}

/** The device's own latest Z of the terminal. */
async function readDeviceLastZ(conn: TxLike, terminalId: number): Promise<PreviousZ | null> {
  const r = rows(
    await conn.execute(
      `SELECT z_counter, business_date, new_grand_total FROM readings
        WHERE type = 'Z_READING' AND pos_terminal_id = ? ORDER BY z_counter DESC LIMIT 1`,
      [terminalId],
    ),
  )[0];
  return r ? { z_counter: num(r.z_counter), business_date: str(r.business_date), new_grand_total: str(r.new_grand_total) } : null;
}

/** Previous Z (device's own or bootstrap last_z when newer) and the last business day a Z closed (selling refused on it). */
async function readZState(conn: Conn): Promise<{
  terminal: PosTerminalInfo | null;
  previousZ: PreviousZ | null;
  serverReportedThrough: string | null;
  zClosedThrough: string | null;
}> {
  const bootstrap = await readBootstrap(conn);
  const terminal = bootstrap?.terminal ?? (await readEnrollment(conn))?.terminal ?? null;
  if (!terminal) return { terminal: null, previousZ: null, serverReportedThrough: null, zClosedThrough: null };
  const device = await readDeviceLastZ(conn, terminal.id);
  const server = lastZOf(bootstrap);
  const floor = await readMeta(conn, META_SERVER_REPORTED_THROUGH + terminal.id);
  const resolved = resolvePreviousZ(device, server, floor && /^\d{4}-\d{2}-\d{2}$/.test(floor) ? floor : null);
  // Selling is refused only after a MANUAL device Z (or a server Z) of the day — never after an AUTO_MIDNIGHT Z. The
  // payload is canonical JSON (no whitespace; quotes inside string values are escaped), so this marker only matches
  // the trigger key itself.
  const manual = rows(
    await conn.execute(
      `SELECT MAX(business_date) AS d FROM readings
        WHERE type = 'Z_READING' AND pos_terminal_id = ? AND instr(payload_json, '"trigger":"AUTO_MIDNIGHT"') = 0`,
      [terminal.id],
    ),
  )[0];
  const manualDay = manual ? strOrNull(manual.d) : null;
  return {
    terminal,
    ...resolved,
    // An ORDER_SLIP terminal sells slips — not BIR documents — so no Z closes its selling day.
    zClosedThrough: invoiceModeOf(bootstrap) === 'ORDER_SLIP' ? null : zClosedThroughOf(manualDay ? [{ business_date: manualDay, trigger: 'MANUAL' }] : [], server?.business_date ?? null),
  };
}

/** The unprinted-Z list (META_Z_UNPRINTED). */
async function readUnprintedZ(conn: TxLike): Promise<string[]> {
  const r = rows(await conn.execute('SELECT value FROM meta WHERE key = ?', [META_Z_UNPRINTED]))[0];
  const list = r ? jsonOrNull<unknown>(r.value) : null;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Order slips (src/sale/orderSlip.ts) are not BIR documents: never on an X / Z, never a reason for the automatic Z.
 * `s` = the sale row (NULL for a refund of a sale not rung up here → kept). The payload is canonical JSON (no
 * whitespace; quotes inside string values escaped), so this marker only matches the document_type key itself.
 */
const NOT_SLIP_SQL = `(s.payload_json IS NULL OR instr(s.payload_json, '"document_type":"ORDER_SLIP"') = 0)`;

/** Activity days for the automatic Z — light candidates (no payloads priced). */
async function readActivityDays(conn: Conn, z: { previousZ: PreviousZ | null; serverReportedThrough: string | null }): Promise<string[]> {
  const enrollment = await readEnrollment(conn);
  if (!enrollment) return [];
  const saleRows = rows(
    await conn.execute(
      `SELECT * FROM (
         SELECT s.sold_at, s.voided_at, s.void_sync_status,
                (SELECT e.role FROM z_reading_entries e
                  WHERE e.ref_client_uuid = s.client_uuid AND e.role IN ('SALE', 'VOIDED_SALE', 'OPENING', 'OPENING_VOIDED') LIMIT 1) AS reported_as,
                (SELECT COUNT(*) FROM z_reading_entries e
                  WHERE e.ref_client_uuid = s.client_uuid AND e.role IN ('VOIDED_SALE', 'LATE_VOID', 'OPENING_VOIDED')) AS void_reported
           FROM sales s
          WHERE s.device_id = ? AND s.sync_status <> 'REJECTED' AND ${NOT_SLIP_SQL}
       ) WHERE reported_as IS NULL OR (voided_at IS NOT NULL AND void_reported = 0)`,
      [enrollment.device_id],
    ),
  );
  const refundRows = rows(
    await conn.execute(
      `SELECT r.refunded_at FROM local_refunds r LEFT JOIN sales s ON s.client_uuid = r.sale_client_uuid
        WHERE (r.device_id IS NULL OR r.device_id = ?) AND ${NOT_SLIP_SQL}
          AND NOT EXISTS (SELECT 1 FROM z_reading_entries e WHERE e.ref_client_uuid = r.client_uuid)`,
      [enrollment.device_id],
    ),
  );
  return zActivityDays({
    previousZ: z.previousZ,
    serverReportedThrough: z.serverReportedThrough,
    sales: saleRows.map((r) => ({
      sold_at: str(r.sold_at),
      voided_at: strOrNull(r.voided_at) !== null && strOrNull(r.void_sync_status) !== 'REJECTED' ? str(r.voided_at) : null,
      reported_as: strOrNull(r.reported_as) as LocalEntryRole | null,
      void_reported: num(r.void_reported) > 0,
    })),
    refunds: refundRows.map((r) => ({ refunded_at: str(r.refunded_at), reported: false })),
  });
}

/** Why the automatic Z is waiting (null = it isn't) — set by runAutoZ, shown on the Readings tab. In memory: every
 * start re-runs it. */
let autoZPostponed: string | null = null;

/** Item flags for pricing a stored sale: its receipt snapshot, else the cached catalog, else VATable / not eligible. */
async function itemFlagsFor(conn: Conn, saleRows: Row[]): Promise<(receiptJson: unknown) => ItemFlags> {
  const fromCatalog = new Map<number, { isVatable: boolean; scPwdEligible: boolean; soloParentEligible: boolean }>();
  const wanted = new Set<number>();
  for (const r of saleRows) {
    const snap = jsonOrNull<{ lines?: { skuId: number }[] }>(r.receipt_json);
    const have = new Set((snap?.lines ?? []).map((l) => l.skuId));
    for (const l of json<SalePayload>(r.payload_json).lines ?? []) if (!have.has(l.sku_id)) wanted.add(l.sku_id);
  }
  const ids = [...wanted];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = rows(await conn.execute(`SELECT sku_id, item_json FROM catalog_items WHERE sku_id IN (${chunk.map(() => '?').join(',')})`, chunk));
    for (const f of found) {
      const it = json<PosCatalogItem>(f.item_json);
      fromCatalog.set(num(f.sku_id), { isVatable: it.is_vatable, scPwdEligible: it.sc_pwd_eligible, soloParentEligible: it.solo_parent_eligible === true });
    }
  }
  return (receiptJson) => {
    const snap = jsonOrNull<{ lines?: { skuId: number; isVatable: boolean; scPwdEligible: boolean; soloParentEligible?: boolean }[] }>(
      receiptJson as Row[string],
    );
    const bySku = new Map((snap?.lines ?? []).map((l) => [l.skuId, l]));
    return (skuId) => {
      const s = bySku.get(skuId);
      if (s) return { isVatable: s.isVatable, scPwdEligible: s.scPwdEligible, soloParentEligible: s.soloParentEligible === true };
      return fromCatalog.get(skuId) ?? { isVatable: true, scPwdEligible: false, soloParentEligible: false };
    };
  };
}

/** Everything a reading of `day` needs, read from the DB (candidates only — the pure module applies the rules). */
async function readReadingInput(conn: Conn, day: string, now: Date): Promise<{ input: ReadingInput; terminal: PosTerminalInfo; deviceId: number }> {
  const enrollment = await readEnrollment(conn);
  const z = await readZState(conn);
  if (!enrollment || !z.terminal) throw new Error('This device is not enrolled.');
  const terminal = z.terminal;
  const saleRows = rows(
    await conn.execute(
      `SELECT * FROM (
         SELECT s.client_uuid, s.invoice_number, s.sold_at, s.payload_json, s.receipt_json, s.voided_at, s.void_sync_status,
                (SELECT e.role FROM z_reading_entries e
                  WHERE e.ref_client_uuid = s.client_uuid AND e.role IN ('SALE', 'VOIDED_SALE', 'OPENING', 'OPENING_VOIDED') LIMIT 1) AS reported_as,
                (SELECT COUNT(*) FROM z_reading_entries e
                  WHERE e.ref_client_uuid = s.client_uuid AND e.role IN ('VOIDED_SALE', 'LATE_VOID', 'OPENING_VOIDED')) AS void_reported
           FROM sales s
          WHERE s.device_id = ? AND s.sync_status <> 'REJECTED' AND ${NOT_SLIP_SQL}
       ) WHERE reported_as IS NULL OR (voided_at IS NOT NULL AND void_reported = 0)`,
      [enrollment.device_id],
    ),
  );
  const refundRows = rows(
    await conn.execute(
      `SELECT r.client_uuid, r.return_number, r.refunded_at, s.payload_json, s.receipt_json
         FROM local_refunds r LEFT JOIN sales s ON s.client_uuid = r.sale_client_uuid
        WHERE (r.device_id IS NULL OR r.device_id = ?) AND ${NOT_SLIP_SQL}
          AND NOT EXISTS (SELECT 1 FROM z_reading_entries e WHERE e.ref_client_uuid = r.client_uuid)`,
      [enrollment.device_id],
    ),
  );
  const flagsOf = await itemFlagsFor(conn, [...saleRows, ...refundRows.filter((r) => r.payload_json !== null && r.payload_json !== undefined)]);
  const sales: ReadingSale[] = saleRows.map((r) => ({
    client_uuid: str(r.client_uuid),
    invoice_number: str(r.invoice_number),
    sold_at: str(r.sold_at),
    voided_at: strOrNull(r.voided_at) !== null && strOrNull(r.void_sync_status) !== 'REJECTED' ? str(r.voided_at) : null,
    reported_as: strOrNull(r.reported_as) as LocalEntryRole | null,
    void_reported: num(r.void_reported) > 0,
    figures: saleFiguresOf(json<SalePayload>(r.payload_json), flagsOf(r.receipt_json)),
  }));
  const refunds: ReadingRefund[] = refundRows.map((r) => ({
    client_uuid: str(r.client_uuid),
    return_number: strOrNull(r.return_number),
    refunded_at: str(r.refunded_at),
    reported: false,
    sale:
      r.payload_json === null || r.payload_json === undefined
        ? null
        : saleFiguresOf(json<SalePayload>(r.payload_json), flagsOf(r.receipt_json)),
  }));
  // Documents of an earlier enrollment (other device_id) — never on a reading; they block a FIRST Z (zReadingProblem).
  const other = rows(
    await conn.execute(
      `SELECT (SELECT COUNT(*) FROM sales s WHERE s.device_id <> ? AND ${NOT_SLIP_SQL})
            + (SELECT COUNT(*) FROM local_refunds r LEFT JOIN sales s ON s.client_uuid = r.sale_client_uuid
                WHERE r.device_id IS NOT NULL AND r.device_id <> ? AND ${NOT_SLIP_SQL}) AS n`,
      [enrollment.device_id, enrollment.device_id],
    ),
  )[0];
  const otherDeviceDocuments = other ? num(other.n) : 0;
  const drawers: ReadingDrawerInput[] = [];
  const sessionRows =rows(await conn.execute('SELECT * FROM cash_drawer_sessions WHERE pos_terminal_id = ? ORDER BY opened_at', [terminal.id]));
  for (const sr of sessionRows) {
    const s = drawerSessionFromRow(sr);
    if (!drawerOverlapsDay(s, day)) continue;
    const t = await readDrawerTally(conn, s, drawerTallyUntil(s, day, now));
    drawers.push({
      session_client_uuid: s.client_uuid,
      status: s.status,
      opened_at: s.opened_at,
      closed_at: s.closed_at,
      opening_float: s.opening_float,
      expected_cash: s.expected_cash,
      counted_cash: s.counted_cash,
      tally: { cashSales: t.cashSales + t.cashRefunds, cashIn: t.cashIn, cashOut: t.cashOut, expected: t.expected },
    });
  }
  return {
    input: { day, now, previousZ: z.previousZ, serverReportedThrough: z.serverReportedThrough, otherDeviceDocuments, sales, refunds, drawers },
    terminal,
    deviceId: enrollment.device_id,
  };
}

/** What the reading prints as its header (snapshot of the cached bootstrap). */
function readingHeaderOf(bootstrap: PosBootstrap | null, terminal: PosTerminalInfo) {
  const blank = (v: string | null | undefined) => (v && v.trim() !== '' ? v.trim() : null);
  const tinBase = blank((bootstrap?.receipt as { tin_base?: string | null } | null | undefined)?.tin_base);
  const branchCode = blank(terminal.branch.tin_branch_code);
  return {
    min: blank(terminal.bir?.min),
    serial_number: blank(terminal.bir?.serial_number),
    ptu_number: blank(terminal.bir?.ptu_number),
    ptu_issued_at: blank(terminal.bir?.ptu_issued_at),
    tin: tinBase || branchCode ? `${tinBase ?? '—'}-${branchCode ?? '—'}` : null,
    business_name: blank(terminal.company.name),
    branch_name: blank(terminal.branch.name),
  };
}

interface BuiltReading {
  kind: ReadingKind;
  computed: ComputedReading;
  draft: ReadingBodyDraft | ZBodyDraft;
  lines: string[];
  problem: string | null;
  terminal: PosTerminalInfo;
  deviceId: number;
  /** The server-reported floor the reading was computed with (ReadingInput.serverReportedThrough). */
  reportedThrough: string | null;
}

/** Computes (never records) an X / Z of `opts.businessDate` (default: X → today, Z → the oldest open day / today). */
async function buildReading(
  conn: Conn,
  kind: ReadingKind,
  opts: ReadingOptions,
  stamp: { at: Date; clock?: PosZReadingPayload['clock'] },
  trigger: ZTrigger = 'MANUAL',
): Promise<BuiltReading> {
  const now = stamp.at;
  const today = businessDate(now);
  let day = opts.businessDate;
  if (!day) {
    if (kind === 'X') day = today;
    else {
      const first = await readReadingInput(conn, today, now);
      day = openReadingDays(first.input, today)[0] ?? today;
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid business date.');
  const { input, terminal, deviceId } = await readReadingInput(conn, day, now);
  const computed = computeReading(input);
  const bootstrap = await readBootstrap(conn);
  const body = readingBodyDraft(computed, {
    terminalId: terminal.id,
    generatedAt: now.toISOString(),
    clock: stamp.clock,
    userId: opts.userId,
    header: readingHeaderOf(bootstrap, terminal),
  });
  const draft = kind === 'Z' ? zBodyDraft(computed, body, { trigger, approvedByUserId: opts.approvedByUserId ?? null }) : body;
  const methods = new Map((await readKnownMethods(conn)).map((m) => [m.id, m.name]));
  const lines = readingTextLines(draft, {
    widthChars: opts.widthChars,
    methodName: (id) => methods.get(id) ?? `Method #${id}`,
    terminalName: terminal.name,
    approverName: opts.approverName ?? null,
  });
  const problem = kind === 'Z' ? zReadingProblem(computed, today) : null;
  return { kind, computed, draft, lines, problem, terminal, deviceId, reportedThrough: input.serverReportedThrough };
}

/**
 * Stores a built reading: journal entry + signed op (+ for a Z: its reported documents, the server-reported floor and
 * the unprinted mark) in ONE transaction. Call inside the same withDb scope as buildReading, under counterLock.
 */
async function storeReading(conn: Conn, b: BuiltReading, createdAt: string): Promise<{ clientUuid: string; payload: PosXReadingPayload | PosZReadingPayload }> {
  if (b.problem) throw new Error(b.problem);
  const kind = b.kind;
  const type = kind === 'Z' ? 'Z_READING' : 'X_READING';
  const clientUuid = Crypto.randomUUID();
  const printedText = b.lines.join('\n');
  let payload: PosXReadingPayload | PosZReadingPayload | null = null;
  await conn.transaction(async (tx) => {
    if (kind === 'Z') {
      // Re-checked inside the transaction (the unique indexes would refuse it too).
      const last = await readDeviceLastZ(tx, b.terminal.id);
      const draftZ = b.draft as ZBodyDraft;
      if (last && (last.business_date >= draftZ.business_date || last.z_counter >= draftZ.z_counter)) {
        throw new Error(`Business day ${last.business_date} already has Z-reading #${last.z_counter} — preview again.`);
      }
    }
    const high = rows(await tx.execute('SELECT COALESCE(MAX(id), 0) AS id FROM outbox'))[0];
    const journal = await appendJournal(tx, { kind: type, createdAt, refClientUuid: clientUuid, body: b.draft, printedText });
    const full = { ...b.draft, printed_text: printedText, journal } as PosXReadingPayload | PosZReadingPayload;
    const payloadJson = canonicalJson(full);
    // The Z's signature over the payload that names the chain head = the journal checkpoint signed by the device key.
    const signature = await jose.signOpPayload(full);
    const z = kind === 'Z' ? (full as PosZReadingPayload) : null;
    await tx.execute(
      `INSERT INTO readings (client_uuid, type, pos_terminal_id, device_id, business_date, z_counter, new_grand_total,
                             journal_seq, outbox_high_id, created_at, payload_json, signature, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
      [
        clientUuid,
        type,
        b.terminal.id,
        b.deviceId,
        full.business_date,
        z ? z.z_counter : null,
        z ? z.new_grand_total : null,
        journal.seq,
        high ? num(high.id) : 0,
        createdAt,
        payloadJson,
        signature,
      ],
    );
    if (z) {
      for (const e of b.computed.localEntries) {
        await tx.execute(
          'INSERT OR IGNORE INTO z_reading_entries (z_client_uuid, ref_client_uuid, role, sale_date) VALUES (?, ?, ?, ?)',
          [clientUuid, e.client_uuid, e.role, e.sale_date],
        );
      }
      // Keep the server-reported floor this Z was computed with (max-only), so the next device Z — when the
      // bootstrap last_z is no longer ahead — still treats those days as reported (resolvePreviousZ).
      const srt = b.reportedThrough;
      if (srt !== null) {
        const key = META_SERVER_REPORTED_THROUGH + b.terminal.id;
        const cur = rows(await tx.execute('SELECT value FROM meta WHERE key = ?', [key]))[0];
        const next = maxDay(cur ? strOrNull(cur.value) : null, srt);
        await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [key, next]);
      }
      // Not printed yet — until markReadingPrinted (the Readings tab offers its first print).
      const unprinted = await readUnprintedZ(tx);
      await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_Z_UNPRINTED, JSON.stringify([...unprinted, clientUuid])]);
    }
    payload = JSON.parse(payloadJson) as PosXReadingPayload | PosZReadingPayload;
  });
  return { clientUuid, payload: payload! };
}

// ---- catalog item cache (in memory, rebuilt from SQL on demand) ----------------------------------------------------

let catalogMemo: PosCatalog | null = null;

// ---- the store ------------------------------------------------------------------------------------------------------

export interface LocalStoreExtras {
  /** Items whose name or sku_code contains `query` (case-insensitive) or whose barcode starts with it; catalog order,
   * names starting with the query first. Empty query → first `limit` items. */
  searchCatalog(query: string, limit?: number): Promise<PosCatalogItem[]>;
  /** The item with this exact barcode (first in catalog order when several SKUs share it), or null. */
  findByBarcode(code: string): Promise<PosCatalogItem | null>;
  /** Every item with this exact barcode. */
  findAllByBarcode(code: string): Promise<PosCatalogItem[]>;
  /** Mark a local sale refunded (after POST /pos/refunds succeeded). */
  markRefunded(saleUuid: string): Promise<void>;
  /** Record a failed send attempt (the whole batch failed — network/5xx). The ops stay PENDING. */
  markAttempt(clientUuids: string[], error: string | null): Promise<void>;
  /** Raise the device counters to at least the server's expected ones (never lowers them). */
  raiseCounters(server: PosCounters): Promise<void>;
  /** Flags that block selling, persisted across restarts. */
  getFlags(): Promise<{ revoked: boolean; updateRequired: string | null }>;
  setRevoked(revoked: boolean): Promise<void>;
  /** Paused by the administrator (null = not): saved to the meta table, then the in-memory copy policy.ts reads. */
  setInactive(info: InactiveInfo | null): Promise<void>;
  /** `min` =the server's min_app_version (null when unknown); null clears. */
  setUpdateRequired(min: string | null | undefined): Promise<void>;
  /** Why selling is blocked (revoked / update / subscription locked / license / offline limits), computed from the
   * DB — or null. */
  sellingBlockedReason(): Promise<string | null>;
  /** The license record + the stored lease judged now (src/license/). */
  licenseStatus(): Promise<{ record: LicenseRecord; evaluation: LicenseEvaluation; nowMs: number }>;
  getLicenseRecord(): Promise<LicenseRecord>;
  /** Replace the license record; `floorMs` (when given) sets the clock floor unconditionally — only from a fresh,
   * verified lease's issued_at (src/license/license.ts). */
  saveLicenseRecord(rec: LicenseRecord, floorMs?: number): Promise<void>;
  /** Device time of the last successful server contact (persisted; the "not checked in" banner). */
  getLastCheckInAt(): Promise<string | null>;
  setLastCheckInAt(iso: string): Promise<void>;
  /** The non-blocking "not checked in for N h" banner text (pos-offline-unlimited.md A3), or null. */
  offlineWarning(): Promise<string | null>;
  /** Number of REJECTED ops. */
  rejectedCount(): Promise<number>;
  /** The cached catalog's version, without loading the whole catalog. */
  getCatalogVersion(): Promise<string | null>;
  /** The server's approvers version (real-time channel) the cached approver lists match; null = unknown. */
  getApproversVersion(): Promise<string | null>;
  setApproversVersion(version: string | null): Promise<void>;
  /** The cached doctors list of the Rx step (null = never fetched) and its replacement (src/sale/doctors.ts). */
  getDoctors(): Promise<(PosPrescriptionDoctorList & { saved_at: string }) | null>;
  saveDoctors(list: PosPrescriptionDoctorList): Promise<void>;
  /** The `bootstrap_version` of the cached bootstrap (real-time `versions.terminal`); null = unknown (none cached, or
   * the server didn't send one). Written by `saveBootstrap`. */
  getBootstrapVersion(): Promise<string | null>;

  // ---- cash drawer (src/drawer/cashDrawer.ts; CLAUDE.md "Cash drawer"). Each write saves its row AND enqueues its
  // signed DRAWER_* op in ONE transaction, under counterLock (so no sale is recorded mid-open/close).
  /** The drawer session open on this device (any terminal), or null. */
  getOpenDrawerSession(): Promise<LocalDrawerSession | null>;
  /** Sessions closed on this Manila business date, newest first. */
  listClosedDrawerSessions(businessDate: string): Promise<LocalDrawerSession[]>;
  listDrawerMovements(sessionUuid: string): Promise<LocalDrawerMovement[]>;
  /** The session's figures up to now (open) or its close time (closed). */
  getDrawerTally(sessionUuid: string): Promise<DrawerTally>;
  openDrawer(input: { cashierUserId: number; cashierName: string; openingFloat: string }): Promise<LocalDrawerSession>;
  recordDrawerMovement(input: {
    sessionUuid: string;
    cashierUserId: number;
    cashierName: string;
    kind: DrawerMovementKind;
    amount: string;
    reason: string;
  }): Promise<LocalDrawerMovement>;
  /** Blind close: `device_expected_cash` is computed here at closed_at (never shown before the count is saved). */
  closeDrawer(input: {
    sessionUuid: string;
    cashierUserId: number;
    cashierName: string;
    countedCash: string;
    note: string | null;
  }): Promise<{ session: LocalDrawerSession; tally: DrawerTally }>;
  /** Remember a refund this device made (after POST /pos/refunds recorded it) — for the drawer's expected cash, the
   * readings (returns) and the device journal (REFUND entry, same transaction). `returnSeq` = the return number used. */
  recordLocalRefund(input: {
    clientUuid: string;
    saleClientUuid: string | null;
    invoiceNumber: string | null;
    refundedAt: string;
    returnSeq?: number | null;
    /** An order slip's return (src/sale/orderSlip.ts): its printed return-slip ref. Set → that is the return number,
     * and nothing is journaled (a slip is not a BIR document). */
    slipRef?: string | null;
  }): Promise<void>;
  /** Order slips: the tablet's own slip-RETURN counter (never the BIR return counter). Peek before the call, commit
   * only once the server recorded it (same as peekReturnSeq / commitReturnSeq). */
  peekSlipReturnSeq(): Promise<number>;
  commitSlipReturnSeq(used: number): Promise<void>;
  /** Order slips: the next slip counter value (Settings line). */
  peekSlipSeq(): Promise<number>;
}

/** `bootstrap_version` from a bootstrap response, read defensively (older servers don't send it). */
function bootstrapVersionOf(b: PosBootstrap): string | null {
  const v = (b as { bootstrap_version?: unknown }).bootstrap_version;
  return typeof v === 'string' && v !== '' ? v : null;
}

export const localStore: LocalStore & LocalStoreExtras = {
  async init() {
    await initDatabase();
    // A till paused before a restart stays paused (offline too) until a check-in succeeds — policy.ts platformInactive.
    loadStoredInactive(await withDb((conn) => readMeta(conn, META_INACTIVE)));
  },

  // ---------------------------------------------------------------- enrollment / bootstrap / catalog caches

  getEnrollment() {
    return withDb(readEnrollment);
  },

  async saveEnrollment(e, counters) {
    if (!(counters.next_invoice_number >= 1) || !(counters.next_return_number >= 1)) {
      throw new Error('Invalid counters from the server');
    }
    await counterLock.run(() =>
      withDb((conn) =>
        conn.transaction(async (tx) => {
          const now = new Date().toISOString();
          await tx.execute(
            'INSERT OR REPLACE INTO enrollment (id, device_id, terminal_json, enrolled_at) VALUES (1, ?, ?, ?)',
            [e.device_id, JSON.stringify(e.terminal), e.enrolled_at],
          );
          await tx.execute(
            'INSERT OR REPLACE INTO counters (id, next_invoice_number, next_return_number, updated_at) VALUES (1, ?, ?, ?)',
            [counters.next_invoice_number, counters.next_return_number, now],
          );
          await tx.execute('DELETE FROM meta WHERE key IN (?, ?, ?, ?, ?)', [
            META_REVOKED,
            META_UPDATE_REQUIRED,
            META_APPROVERS_VERSION,
            META_BOOTSTRAP_VERSION,
            META_DOCTORS,
          ]);
          await resetLicenseForEnrollment(tx);
        }),
      ),
    );
    emitLocalStoreEvent('changed');
  },

  async clearEnrollment() {
    // Sales and the outbox are KEPT (never drop an op): anything still pending is sent after re-enrollment and, if the
    // server can't accept it under the new device, comes back REJECTED and stays visible.
    await counterLock.run(() =>
      withDb((conn) =>
        conn.transaction(async (tx) => {
          for (const t of ['enrollment', 'counters', 'bootstrap_cache', 'catalog_cache', 'catalog_items', 'catalog_barcodes', 'approvers', 'pin_verifiers']) {
            await tx.execute(`DELETE FROM ${t}`);
          }
          await tx.execute('DELETE FROM meta WHERE key IN (?, ?, ?, ?, ?)', [
            META_REVOKED,
            META_UPDATE_REQUIRED,
            META_APPROVERS_VERSION,
            META_BOOTSTRAP_VERSION,
            META_DOCTORS,
          ]);
          await tx.execute('DELETE FROM meta WHERE key = ?', [META_INACTIVE]);
          await resetLicenseForEnrollment(tx);
        }),
      ),
    );
    setPlatformInactive(null); // a new enrollment starts unpaused; its first check-in says otherwise
    catalogMemo = null;
    emitLocalStoreEvent('changed');
  },

  getBootstrap() {
    return withDb(readBootstrap);
  },

  async saveBootstrap(b) {
    const version = bootstrapVersionOf(b);
    // The cache and the version it matches are replaced together (the real-time hello reports that version).
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        await tx.execute('INSERT OR REPLACE INTO bootstrap_cache (id, json, saved_at) VALUES (1, ?, ?)', [
          JSON.stringify(b),
          new Date().toISOString(),
        ]);
        if (version === null) await tx.execute('DELETE FROM meta WHERE key = ?', [META_BOOTSTRAP_VERSION]);
        else await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_BOOTSTRAP_VERSION, version]);
      }),
    );
    emitLocalStoreEvent('changed');
  },

  async getCatalog() {
    if (catalogMemo) return catalogMemo;
    const c = await withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT json FROM catalog_cache WHERE id = 1'))[0];
      return r ? json<PosCatalog>(r.json) : null;
    });
    catalogMemo = c;
    return c;
  },

  async saveCatalog(c) {
    const now = new Date().toISOString();
    const itemParams: (string | number)[][] = c.items.map((it, i) => [
      it.sku_id,
      i,
      it.sku_code,
      it.sku_code.toLowerCase(),
      it.final_name,
      it.final_name.toLowerCase(),
      JSON.stringify(it),
    ]);
    const barcodeParams: (string | number)[][] = [];
    for (const it of c.items) for (const b of new Set(it.barcodes)) if (b) barcodeParams.push([b, it.sku_id]);
    const cmds: BatchCommand[] = [
      ['DELETE FROM catalog_barcodes'],
      ['DELETE FROM catalog_items'],
      ['INSERT OR REPLACE INTO catalog_cache (id, version, json, saved_at) VALUES (1, ?, ?, ?)', [c.version, JSON.stringify(c), now]],
    ];
    if (itemParams.length) {
      cmds.push([
        'INSERT OR REPLACE INTO catalog_items (sku_id, position, sku_code, sku_code_lc, final_name, name_lc, item_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        itemParams,
      ]);
    }
    if (barcodeParams.length) cmds.push(['INSERT OR IGNORE INTO catalog_barcodes (barcode, sku_id) VALUES (?, ?)', barcodeParams]);
    // executeBatch runs every command in ONE transaction (op-sqlite) — the cache is replaced atomically.
    await withDb((conn) => conn.executeBatch(cmds));
    catalogMemo = c;
    emitLocalStoreEvent('changed');
  },

  async getCatalogVersion() {
    if (catalogMemo) return catalogMemo.version;
    return withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT version FROM catalog_cache WHERE id = 1'))[0];
      return r ? str(r.version) : null;
    });
  },

  getApproversVersion() {
    return withDb((conn) => readMeta(conn, META_APPROVERS_VERSION));
  },

  getBootstrapVersion() {
    return withDb((conn) => readMeta(conn, META_BOOTSTRAP_VERSION));
  },

  async setApproversVersion(version) {
    await withDb((conn) =>
      version === null
        ? conn.execute('DELETE FROM meta WHERE key = ?', [META_APPROVERS_VERSION])
        : conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_APPROVERS_VERSION, version]),
    );
  },

  async getDoctors() {
    const v = await withDb((conn) => readMeta(conn, META_DOCTORS));
    if (v === null) return null;
    try {
      return JSON.parse(v) as PosPrescriptionDoctorList & { saved_at: string };
    } catch {
      return null;
    }
  },

  async saveDoctors(list) {
    const value = JSON.stringify({ version: list.version, truncated: list.truncated, items: list.items, saved_at: new Date().toISOString() });
    await withDb((conn) => conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_DOCTORS, value]));
  },

  async searchCatalog(query, limit = 50) {
    const q = query.trim().toLowerCase();
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    return withDb(async (conn) => {
      if (!q) {
        return rows(await conn.execute('SELECT item_json FROM catalog_items ORDER BY position LIMIT ?', [lim])).map((r) =>
          json<PosCatalogItem>(r.item_json),
        );
      }
      const like = `%${escapeLike(q)}%`;
      const prefix = `${escapeLike(q)}%`;
      const res = await conn.execute(
        `SELECT item_json FROM catalog_items
          WHERE name_lc LIKE ? ESCAPE '\\'
             OR sku_code_lc LIKE ? ESCAPE '\\'
             OR sku_id IN (SELECT sku_id FROM catalog_barcodes WHERE barcode LIKE ? ESCAPE '\\')
          ORDER BY CASE WHEN sku_code_lc = ? THEN 0 WHEN name_lc LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, position
          LIMIT ?`,
        [like, like, prefix, q, prefix, lim],
      );
      return rows(res).map((r) => json<PosCatalogItem>(r.item_json));
    });
  },

  async findAllByBarcode(code) {
    const c = code.trim();
    if (!c) return [];
    return withDb(async (conn) =>
      rows(
        await conn.execute(
          `SELECT i.item_json FROM catalog_barcodes b JOIN catalog_items i ON i.sku_id = b.sku_id
            WHERE b.barcode = ? ORDER BY i.position`,
          [c],
        ),
      ).map((r) => json<PosCatalogItem>(r.item_json)),
    );
  },

  async findByBarcode(code) {
    return (await localStore.findAllByBarcode(code))[0] ?? null;
  },

  async getApprovers(kind: PosApprovalKind) {
    return withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT list_json FROM approvers WHERE kind = ?', [kind]))[0];
      return r ? json<PosApprover[]>(r.list_json) : [];
    });
  },

  async saveApprovers(kind, list) {
    await withDb((conn) =>
      conn.execute('INSERT OR REPLACE INTO approvers (kind, list_json, saved_at) VALUES (?, ?, ?)', [
        kind,
        JSON.stringify(list),
        new Date().toISOString(),
      ]),
    );
  },

  // ---------------------------------------------------------------- counters

  async getCounters() {
    const c = await withDb(readCounters);
    if (!c) throw new Error('This device is not enrolled — it has no invoice counters.');
    return c;
  },

  async raiseCounters(server) {
    await counterLock.run(() =>
      withDb((conn) =>
        conn.execute(
          `UPDATE counters SET next_invoice_number = MAX(next_invoice_number, ?),
                               next_return_number = MAX(next_return_number, ?),
                               updated_at = ?
            WHERE id = 1 AND (next_invoice_number < ? OR next_return_number < ?)`,
          [
            server.next_invoice_number,
            server.next_return_number,
            new Date().toISOString(),
            server.next_invoice_number,
            server.next_return_number,
          ],
        ),
      ),
    );
  },

  recordSale(build) {
    return counterLock.run(async () => {
      // 1. Read state (committed — nothing else writes counters while counterLock is held).
      const pre = await withDb(async (conn) => ({
        enrollment: await readEnrollment(conn),
        counters: await readCounters(conn),
        terminal: await readTerminal(conn),
        pending: await readPending(conn),
        revoked: (await readMeta(conn, META_REVOKED)) === '1',
        updateRequired: await readUpdateRequired(conn),
        drawer: await readOpenDrawer(conn),
        license: (await judgeLicense(conn)).evaluation.code,
        zClosedThrough: (await readZState(conn)).zClosedThrough,
        // Invoice mode (src/sale/orderSlip.ts): the cached bootstrap's, at the moment of sale.
        mode: invoiceModeOf(await readBootstrap(conn)),
        nextSlip: Number((await readMeta(conn, META_ORDER_SLIP_NEXT)) ?? '1'),
      }));
      if (!pre.enrollment || !pre.counters || !pre.terminal) throw new Error('This device is not enrolled.');
      const slipMode = pre.mode === 'ORDER_SLIP';
      if (slipMode && (!Number.isInteger(pre.nextSlip) || pre.nextSlip < 1)) throw new Error('The order slip counter is unreadable.');
      const blocked =
        blockReason({
          revoked: pre.revoked,
          inactive: platformInactive() !== null,
          updateRequired: pre.updateRequired,
          terminal: pre.terminal,
          pendingOldestAt: pre.pending.oldestAt,
          pendingSales: pre.pending.offlineSales,
          license: pre.license,
          autoTimeOn: await autoTime.isOn(),
          zClosedThrough: pre.zClosedThrough,
        }) ?? drawerSellProblem(pre.drawer, pre.terminal.id);
      if (blocked) throw new Error(blocked);

      // 2. Build + sign outside the SQL transaction (the seq can't be taken by anyone else: counterLock).
      // ORDER_SLIP: the tablet's OWN slip counter — the BIR invoice counter never moves for a slip.
      const seq = slipMode ? pre.nextSlip : pre.counters.next_invoice_number;
      const ref = slipMode ? slipRef(pre.terminal.code, seq) : null;
      const built = build(seq);
      if (built.invoice_seq !== seq) throw new Error(`Sale payload has invoice_seq ${built.invoice_seq}, expected ${seq}`);
      // What is printed, inside the signed payload (contract SalePayload.document_type / slip_ref).
      const payload: SalePayloadWithMode = { ...built, ...documentFields(pre.mode, ref) };
      const payloadJson = canonicalJson(payload);
      const signature = await jose.signOpPayload(payload);
      const clientUuid = Crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const soldAt = new Date(payload.sold_at);
      if (Number.isNaN(soldAt.getTime())) throw new Error('Sale payload has an invalid sold_at');
      // A Z-reading closed the sale's business day (the stamped sold_at, not the wall clock): refused.
      const closed = zClosedReason(pre.zClosedThrough, businessDate(soldAt));
      if (closed) throw new Error(closed);
      // A slip's local number is its printed ref (the server's OS-<branch>-… number arrives with the sync result).
      const invoiceNumber = ref ?? formatInvoiceNumber(pre.terminal.invoice_prefix, 'SALE', seq);
      const deviceId = pre.enrollment.device_id;

      // 3. ONE transaction: counter + sale + outbox op.
      await withDb((conn) =>
        conn.transaction(async (tx) => {
          if (slipMode) {
            const cur = rows(await tx.execute('SELECT value FROM meta WHERE key = ?', [META_ORDER_SLIP_NEXT]))[0];
            if (Number(cur ? str(cur.value) : '1') !== seq) throw new Error('The order slip counter changed during the sale — try again.');
            await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_ORDER_SLIP_NEXT, String(seq + 1)]);
          } else {
            const cur = rows(await tx.execute('SELECT next_invoice_number FROM counters WHERE id = 1'))[0];
            if (!cur || num(cur.next_invoice_number) !== seq) throw new Error('The invoice counter changed during the sale — try again.');
            await tx.execute('UPDATE counters SET next_invoice_number = ?, updated_at = ? WHERE id = 1', [seq + 1, createdAt]);
          }
          await tx.execute(
            `INSERT INTO sales (client_uuid, device_id, invoice_seq, invoice_number, business_date, sold_at, payload_json,
                                sync_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
            // sales.invoice_seq is local only (UNIQUE per device): a slip stores −seq so its own series never collides
            // with the BIR invoice numbers (the payload keeps the real slip counter value).
            [clientUuid, deviceId, slipMode ? -seq : seq, invoiceNumber, businessDate(soldAt), payload.sold_at, payloadJson, createdAt],
          );
          await tx.execute(
            `INSERT INTO outbox (client_uuid, type, created_at, payload_json, signature, device_id, status)
             VALUES (?, 'SALE', ?, ?, ?, ?, 'PENDING')`,
            [clientUuid, createdAt, payloadJson, signature, deviceId],
          );
          // The device journal, same transaction (before the receipt prints). The printed text is the receipt the
          // payload + its snapshot reproduce (src/sale/receipt.ts) — not stored here (v1). An order slip is not a BIR
          // document: never journaled (contract "Invoice mode": no eJournal lines).
          if (!slipMode) {
            await appendJournal(tx, {
              kind: 'SALE',
              createdAt,
              refClientUuid: clientUuid,
              body: { client_uuid: clientUuid, invoice_number: invoiceNumber, payload: JSON.parse(payloadJson) as unknown, signature },
              printedText: null,
            });
          }
        }),
      );
      emitLocalStoreEvent('enqueued');
      const sale: LocalSale = {
        client_uuid: clientUuid,
        invoice_number: invoiceNumber,
        payload: JSON.parse(payloadJson) as SalePayload,
        sync_status: 'PENDING',
        sync_result: null,
        voided: null,
        refunded: false,
      };
      return sale;
    });
  },

  async recordVoid(saleUuid, payload) {
    if (payload.sale_client_uuid !== saleUuid) throw new Error('Void payload is for a different sale');
    const voidedAt = new Date(payload.voided_at);
    if (Number.isNaN(voidedAt.getTime())) throw new Error('Void payload has an invalid voided_at');
    const pre = await withDb(async (conn) => ({
      enrollment: await readEnrollment(conn),
      revoked: (await readMeta(conn, META_REVOKED)) === '1',
      sale: rows(await conn.execute('SELECT voided_at, sync_status, payload_json FROM sales WHERE client_uuid = ?', [saleUuid]))[0],
    }));
    if (!pre.enrollment) throw new Error('This device is not enrolled.');
    if (pre.revoked) throw new Error('This device has been revoked.');
    // A slip's void is not a BIR document either (its sale's own kind, not the terminal's mode now): not journaled.
    const slipSale = !!pre.sale && isOrderSlipPayload(json<SalePayload>(pre.sale.payload_json));
    // Automatic date & time off does NOT block a void (user decision 2026-10-22: only selling is ever blocked): its
    // clock report says auto_time false and the server counts the void's stock time as untrusted (upload time).
    if (!pre.sale) throw new Error('Sale not found on this device');
    if (strOrNull(pre.sale.voided_at)) throw new Error('This sale is already voided');
    if (str(pre.sale.sync_status) === 'REJECTED') throw new Error('This sale was rejected by the server and cannot be voided');

    const payloadJson = canonicalJson(payload);
    const signature = await jose.signOpPayload(payload);
    const clientUuid = Crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        const upd = await tx.execute(
          `UPDATE sales SET void_client_uuid = ?, voided_at = ?, void_reason = ?, void_sync_status = 'PENDING'
            WHERE client_uuid = ? AND voided_at IS NULL`,
          [clientUuid, payload.voided_at, payload.reason, saleUuid],
        );
        if (upd.rowsAffected !== 1) throw new Error('This sale is already voided');
        await tx.execute(
          `INSERT INTO outbox (client_uuid, type, created_at, payload_json, signature, device_id, status)
           VALUES (?, 'VOID', ?, ?, ?, ?, 'PENDING')`,
          [clientUuid, createdAt, payloadJson, signature, pre.enrollment!.device_id],
        );
        if (!slipSale) {
          await appendJournal(tx, {
            kind: 'VOID',
            createdAt,
            refClientUuid: clientUuid,
            body: { client_uuid: clientUuid, sale_client_uuid: saleUuid, payload: JSON.parse(payloadJson) as unknown, signature },
            printedText: null,
          });
        }
      }),
    );
    emitLocalStoreEvent('enqueued');
  },

  async peekReturnSeq() {
    return (await localStore.getCounters()).next_return_number;
  },

  async commitReturnSeq(used) {
    if (!Number.isInteger(used) || used < 1) throw new Error('Invalid return number');
    await counterLock.run(() =>
      withDb((conn) =>
        conn.execute('UPDATE counters SET next_return_number = MAX(next_return_number, ?), updated_at = ? WHERE id = 1', [
          used + 1,
          new Date().toISOString(),
        ]),
      ),
    );
  },

  async peekSlipReturnSeq() {
    return withDb(async (conn) => Number((await readMeta(conn, META_ORDER_SLIP_RETURN_NEXT)) ?? '1'));
  },

  async peekSlipSeq() {
    return withDb(async (conn) => Number((await readMeta(conn, META_ORDER_SLIP_NEXT)) ?? '1'));
  },

  async commitSlipReturnSeq(used) {
    if (!Number.isInteger(used) || used < 1) throw new Error('Invalid return slip number');
    await counterLock.run(() =>
      withDb(async (conn) => {
        const cur = Number((await readMeta(conn, META_ORDER_SLIP_RETURN_NEXT)) ?? '1');
        // Never decreased (MAX), like the BIR return counter.
        await conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_ORDER_SLIP_RETURN_NEXT, String(Math.max(cur, used + 1))]);
      }),
    );
  },

  async markRefunded(saleUuid) {
    await withDb((conn) => conn.execute('UPDATE sales SET refunded = 1 WHERE client_uuid = ?', [saleUuid]));
    emitLocalStoreEvent('changed');
  },

  listSales(date) {
    return withDb(async (conn) =>
      rows(await conn.execute('SELECT * FROM sales WHERE business_date = ? ORDER BY sold_at DESC, invoice_seq DESC', [date])).map(
        saleFromRow,
      ),
    );
  },

  getSale(clientUuid) {
    return withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT * FROM sales WHERE client_uuid = ?', [clientUuid]))[0];
      return r ? saleFromRow(r) : null;
    });
  },

  // ---------------------------------------------------------------- outbox

  pendingOps(limit) {
    const lim = Math.max(1, Math.floor(limit));
    // Insertion order (id), not created_at: a device clock jump must never send a VOID before its SALE.
    return withDb(async (conn) =>
      rows(await conn.execute(`SELECT * FROM outbox WHERE status = 'PENDING' ORDER BY id LIMIT ?`, [lim])).map(opFromRow),
    );
  },

  pendingCount() {
    return withDb(readPending);
  },

  async applyResults(results) {
    if (!results.length) return;
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        const now = new Date().toISOString();
        for (const result of results) {
          const op = rows(await tx.execute('SELECT type FROM outbox WHERE client_uuid = ?', [result.client_uuid]))[0];
          if (!op) continue; // not ours (shouldn't happen) — ignore rather than fail the batch
          const state = syncStateOf(result);
          await tx.execute(
            `UPDATE outbox SET status = ?, result_json = ?, done_at = ?, last_error = ? WHERE client_uuid = ?`,
            [state === 'REJECTED' ? 'REJECTED' : 'DONE', JSON.stringify(result), now, result.error, result.client_uuid],
          );
          const type = str(op.type) as SyncOp['type'];
          if (type === 'SALE') {
            await tx.execute('UPDATE sales SET sync_status = ?, sync_result_json = ? WHERE client_uuid = ?', [
              state,
              JSON.stringify(result),
              result.client_uuid,
            ]);
          } else if (type === 'VOID') {
            await tx.execute('UPDATE sales SET void_sync_status = ? WHERE void_client_uuid = ?', [state, result.client_uuid]);
          } else if (type === 'DRAWER_OPEN') {
            await tx.execute('UPDATE cash_drawer_sessions SET sync_status = ? WHERE client_uuid = ?', [state, result.client_uuid]);
          } else if (type === 'DRAWER_MOVEMENT') {
            await tx.execute('UPDATE cash_drawer_movements SET sync_status = ? WHERE client_uuid = ?', [state, result.client_uuid]);
          } else if (type === 'DRAWER_CLOSE') {
            await tx.execute('UPDATE cash_drawer_sessions SET close_sync_status = ? WHERE close_client_uuid = ?', [
              state,
              result.client_uuid,
            ]);
          }
        }
      }),
    );
    emitLocalStoreEvent('changed');
  },

  async markAttempt(clientUuids, error) {
    if (!clientUuids.length) return;
    const now = new Date().toISOString();
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        for (const id of clientUuids) {
          await tx.execute(
            `UPDATE outbox SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE client_uuid = ? AND status = 'PENDING'`,
            [now, error, id],
          );
        }
      }),
    );
  },

  rejectedOps() {
    return withDb(async (conn) =>
      rows(await conn.execute(`SELECT * FROM outbox WHERE status = 'REJECTED' ORDER BY id`)).map((r) => ({
        op: opFromRow(r),
        result:
          jsonOrNull<SyncOpResult>(r.result_json) ??
          ({
            client_uuid: str(r.client_uuid),
            status: 'REJECTED',
            batch_id: null,
            reference: null,
            invoice_number: null,
            stock_status: null,
            exceptions: [],
            error: strOrNull(r.last_error),
          } satisfies SyncOpResult),
      })),
    );
  },

  rejectedCount() {
    return withDb(async (conn) => num(rows(await conn.execute(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'REJECTED'`))[0]?.n ?? 0));
  },

  // ---------------------------------------------------------------- cash drawer

  getOpenDrawerSession() {
    return withDb(readOpenDrawer);
  },

  listClosedDrawerSessions(date) {
    return withDb(async (conn) =>
      rows(
        await conn.execute(
          `SELECT * FROM cash_drawer_sessions WHERE status = 'CLOSED' AND closed_business_date = ? ORDER BY closed_at DESC`,
          [date],
        ),
      ).map(drawerSessionFromRow),
    );
  },

  listDrawerMovements(sessionUuid) {
    return withDb(async (conn) =>
      rows(
        await conn.execute('SELECT * FROM cash_drawer_movements WHERE session_client_uuid = ? ORDER BY occurred_at, created_at', [
          sessionUuid,
        ]),
      ).map(drawerMovementFromRow),
    );
  },

  getDrawerTally(sessionUuid) {
    return withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT * FROM cash_drawer_sessions WHERE client_uuid = ?', [sessionUuid]))[0];
      if (!r) throw new Error('Cash drawer session not found on this device.');
      const session = drawerSessionFromRow(r);
      return readDrawerTally(conn, session, session.closed_at ?? new Date().toISOString());
    });
  },

  openDrawer(input) {
    return counterLock.run(async () => {
      const openingFloat = drawerAmount(input.openingFloat, 'opening float', true);
      const pre = await withDb(readDrawerPre);
      if (!pre.enrollment || !pre.terminal) throw new Error('This device is not enrolled.');
      if (pre.revoked) throw new Error('This device has been revoked.');
      if (pre.open) throw new Error('A cash drawer is already open on this device — close it first.');
      const openedAt = (await stampClock()).at.toISOString();
      const payload: DrawerOpenPayload = { cashier_user_id: input.cashierUserId, opened_at: openedAt, opening_float: openingFloat };
      const payloadJson = canonicalJson(payload);
      const signature = await jose.signOpPayload(payload);
      const clientUuid = Crypto.randomUUID();
      const deviceId = pre.enrollment.device_id;
      const terminal = pre.terminal;
      await withDb((conn) =>
        conn.transaction(async (tx) => {
          await tx.execute(
            `INSERT INTO cash_drawer_sessions (client_uuid, device_id, pos_terminal_id, terminal_name, opened_at, opened_by_user_id,
                                               opened_by_name, opening_float, status, sync_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 'PENDING', ?)`,
            [clientUuid, deviceId, terminal.id, terminal.name, openedAt, input.cashierUserId, input.cashierName, openingFloat, openedAt],
          );
          await insertOutboxOp(tx, { clientUuid, type: 'DRAWER_OPEN', createdAt: openedAt, payloadJson, signature, deviceId });
          await appendJournal(tx, {
            kind: 'DRAWER_OPEN',
            createdAt: openedAt,
            refClientUuid: clientUuid,
            body: { client_uuid: clientUuid, terminal_id: terminal.id, cashier_name: input.cashierName, payload, signature },
            printedText: null,
          });
        }),
      );
      emitLocalStoreEvent('enqueued');
      return {
        client_uuid: clientUuid,
        device_id: deviceId,
        pos_terminal_id: terminal.id,
        terminal_name: terminal.name,
        opened_at: openedAt,
        opened_by: { id: input.cashierUserId, name: input.cashierName },
        opening_float: openingFloat,
        status: 'OPEN',
        sync_status: 'PENDING',
        closed_at: null,
        closed_by: null,
        counted_cash: null,
        expected_cash: null,
        close_note: null,
        close_sync_status: null,
      } satisfies LocalDrawerSession;
    });
  },

  recordDrawerMovement(input) {
    return counterLock.run(async () => {
      const amount = drawerAmount(input.amount, 'amount', false);
      const reason = input.reason.trim();
      if (!reason) throw new Error('Enter the reason.');
      if (reason.length > DRAWER_REASON_MAX) throw new Error(`The reason must be ${DRAWER_REASON_MAX} characters or fewer.`);
      const pre = await withDb(readDrawerPre);
      if (!pre.enrollment) throw new Error('This device is not enrolled.');
      if (pre.revoked) throw new Error('This device has been revoked.');
      if (!pre.open || pre.open.client_uuid !== input.sessionUuid) throw new Error('This cash drawer is no longer open.');
      const occurredAt = (await stampClock()).at.toISOString();
      const payload: DrawerMovementPayload = {
        cashier_user_id: input.cashierUserId,
        session_client_uuid: input.sessionUuid,
        kind: input.kind,
        amount,
        reason,
        occurred_at: occurredAt,
      };
      const payloadJson = canonicalJson(payload);
      const signature = await jose.signOpPayload(payload);
      const clientUuid = Crypto.randomUUID();
      const deviceId = pre.enrollment.device_id;
      await withDb((conn) =>
        conn.transaction(async (tx) => {
          await tx.execute(
            `INSERT INTO cash_drawer_movements (client_uuid, session_client_uuid, kind, amount, reason, user_id, user_name, occurred_at,
                                                sync_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
            [clientUuid, input.sessionUuid, input.kind, amount, reason, input.cashierUserId, input.cashierName, occurredAt, occurredAt],
          );
          await insertOutboxOp(tx, { clientUuid, type: 'DRAWER_MOVEMENT', createdAt: occurredAt, payloadJson, signature, deviceId });
          await appendJournal(tx, {
            kind: 'DRAWER_MOVEMENT',
            createdAt: occurredAt,
            refClientUuid: clientUuid,
            body: { client_uuid: clientUuid, cashier_name: input.cashierName, payload, signature },
            printedText: null,
          });
        }),
      );
      emitLocalStoreEvent('enqueued');
      return {
        client_uuid: clientUuid,
        session_client_uuid: input.sessionUuid,
        kind: input.kind,
        amount,
        reason,
        user: { id: input.cashierUserId, name: input.cashierName },
        occurred_at: occurredAt,
        sync_status: 'PENDING',
      } satisfies LocalDrawerMovement;
    });
  },

  closeDrawer(input) {
    // Under counterLock: no sale can be recorded between computing the expected cash and closing the session.
    return counterLock.run(async () => {
      const countedCash = drawerAmount(input.countedCash, 'counted cash', true);
      const note = input.note?.trim() || null;
      if (note && note.length > DRAWER_NOTE_MAX) throw new Error(`The note must be ${DRAWER_NOTE_MAX} characters or fewer.`);
      const closedAt = (await stampClock()).at.toISOString();
      const pre = await withDb(async (conn) => {
        const p = await readDrawerPre(conn);
        const tally = p.open && p.open.client_uuid === input.sessionUuid ? await readDrawerTally(conn, p.open, closedAt) : null;
        return { ...p, tally };
      });
      if (!pre.enrollment) throw new Error('This device is not enrolled.');
      if (pre.revoked) throw new Error('This device has been revoked.');
      if (!pre.open || !pre.tally || pre.open.client_uuid !== input.sessionUuid) throw new Error('This cash drawer is no longer open.');
      const expectedCash = money(pre.tally.expected);
      const payload: DrawerClosePayload = {
        cashier_user_id: input.cashierUserId,
        session_client_uuid: input.sessionUuid,
        closed_at: closedAt,
        counted_cash: countedCash,
        device_expected_cash: expectedCash,
        note,
      };
      const payloadJson = canonicalJson(payload);
      const signature = await jose.signOpPayload(payload);
      const clientUuid = Crypto.randomUUID();
      const deviceId = pre.enrollment.device_id;
      await withDb((conn) =>
        conn.transaction(async (tx) => {
          const upd = await tx.execute(
            `UPDATE cash_drawer_sessions
                SET status = 'CLOSED', closed_at = ?, closed_business_date = ?, closed_by_user_id = ?, closed_by_name = ?,
                    counted_cash = ?, expected_cash = ?, close_note = ?, close_client_uuid = ?, close_sync_status = 'PENDING'
              WHERE client_uuid = ? AND status = 'OPEN'`,
            [
              closedAt,
              businessDate(new Date(closedAt)),
              input.cashierUserId,
              input.cashierName,
              countedCash,
              expectedCash,
              note,
              clientUuid,
              input.sessionUuid,
            ],
          );
          if (upd.rowsAffected !== 1) throw new Error('This cash drawer is no longer open.');
          await insertOutboxOp(tx, { clientUuid, type: 'DRAWER_CLOSE', createdAt: closedAt, payloadJson, signature, deviceId });
          await appendJournal(tx, {
            kind: 'DRAWER_CLOSE',
            createdAt: closedAt,
            refClientUuid: clientUuid,
            body: { client_uuid: clientUuid, cashier_name: input.cashierName, payload, signature },
            printedText: null,
          });
        }),
      );
      emitLocalStoreEvent('enqueued');
      const session: LocalDrawerSession = {
        ...pre.open,
        status: 'CLOSED',
        closed_at: closedAt,
        closed_by: { id: input.cashierUserId, name: input.cashierName },
        counted_cash: countedCash,
        expected_cash: expectedCash,
        close_note: note,
        close_sync_status: 'PENDING',
      };
      return { session, tally: pre.tally };
    });
  },

  async recordLocalRefund(input) {
    await withDb(async (conn) => {
      // The refunded sale's own row, when it was rung up here: by client_uuid, else by its printed invoice number.
      let saleUuid = input.saleClientUuid;
      if (!saleUuid && input.invoiceNumber) {
        const r = rows(await conn.execute('SELECT client_uuid FROM sales WHERE invoice_number = ? LIMIT 1', [input.invoiceNumber.trim()]))[0];
        saleUuid = r ? str(r.client_uuid) : null;
      }
      const enrollment = await readEnrollment(conn);
      const terminal = await readTerminal(conn);
      const slipReturn = !!input.slipRef;
      const returnNumber = slipReturn
        ? input.slipRef!
        : terminal && input.returnSeq != null && Number.isInteger(input.returnSeq) && input.returnSeq > 0
          ? formatInvoiceNumber(terminal.invoice_prefix, 'RETURN', input.returnSeq)
          : null;
      const createdAt = new Date().toISOString();
      await conn.transaction(async (tx) => {
        const ins = await tx.execute(
          `INSERT OR IGNORE INTO local_refunds (client_uuid, sale_client_uuid, invoice_number, refunded_at, created_at, return_number, device_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [input.clientUuid, saleUuid, input.invoiceNumber, input.refundedAt, createdAt, returnNumber, enrollment?.device_id ?? null],
        );
        // Refunds are online (the server recorded it first); journaled here once, when recorded locally. A return slip
        // is not a BIR document: never journaled.
        if (ins.rowsAffected === 1 && !slipReturn) {
          await appendJournal(tx, {
            kind: 'REFUND',
            createdAt,
            refClientUuid: input.clientUuid,
            body: {
              client_uuid: input.clientUuid,
              sale_client_uuid: saleUuid,
              invoice_number: input.invoiceNumber,
              return_number: returnNumber,
              refunded_at: input.refundedAt,
            },
            printedText: null,
          });
        }
      });
    });
    emitLocalStoreEvent('changed');
  },

  // ---------------------------------------------------------------- flags / policy

  getFlags() {
    return withDb(async (conn) => ({
      revoked: (await readMeta(conn, META_REVOKED)) === '1',
      updateRequired: await readUpdateRequired(conn),
    }));
  },

  async setRevoked(revoked) {
    await withDb((conn) =>
      revoked
        ? conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_REVOKED, '1'])
        : conn.execute('DELETE FROM meta WHERE key = ?', [META_REVOKED]),
    );
    emitLocalStoreEvent('changed');
  },

  async setInactive(info) {
    // Memory first when pausing (selling stops even if the write fails), last when un-pausing (a failed delete leaves
    // the row, which a restart reads as paused — the next check-in clears it again).
    const text = encodeInactive(info);
    if (info) setPlatformInactive(info);
    await withDb((conn) =>
      text === null
        ? conn.execute('DELETE FROM meta WHERE key = ?', [META_INACTIVE])
        : conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_INACTIVE, text]),
    );
    if (!info) setPlatformInactive(null);
    emitLocalStoreEvent('changed');
  },

  async setUpdateRequired(min) {
    await withDb((conn) =>
      min === null
        ? conn.execute('DELETE FROM meta WHERE key = ?', [META_UPDATE_REQUIRED])
        : conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
            META_UPDATE_REQUIRED,
            JSON.stringify({ min: min ?? null, app_version: APP_VERSION }),
          ]),
    );
    emitLocalStoreEvent('changed');
  },

  sellingBlockedReason() {
    return withDb(async (conn) => {
      const pending = await readPending(conn);
      return blockReason({
        revoked: (await readMeta(conn, META_REVOKED)) === '1',
        inactive: platformInactive() !== null,
        updateRequired: await readUpdateRequired(conn),
        terminal: await readTerminal(conn),
        pendingOldestAt: pending.oldestAt,
        pendingSales: pending.offlineSales,
        license: (await judgeLicense(conn)).evaluation.code,
        autoTimeOn: await autoTime.isOn(),
        zClosedThrough: (await readZState(conn)).zClosedThrough,
      });
    });
  },

  licenseStatus() {
    return withDb(judgeLicense);
  },

  getLicenseRecord() {
    return withDb(readLicenseRecord);
  },

  async saveLicenseRecord(rec, floorMs) {
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        await writeLicenseRecord(tx, rec);
        if (floorMs !== undefined && Number.isFinite(floorMs) && floorMs > 0) {
          await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_LICENSE_FLOOR, String(Math.floor(floorMs))]);
        }
      }),
    );
    emitLocalStoreEvent('changed');
  },

  getLastCheckInAt() {
    return withDb((conn) => readMeta(conn, META_LAST_CHECK_IN));
  },

  async setLastCheckInAt(iso) {
    await withDb((conn) => conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_LAST_CHECK_IN, iso]));
  },

  offlineWarning() {
    return withDb(async (conn) => {
      const pending = await readPending(conn);
      return offlineWarning({
        terminal: await readTerminal(conn),
        pendingOldestAt: pending.oldestAt,
        pendingSales: pending.offlineSales,
        lastCheckInAt: await readMeta(conn, META_LAST_CHECK_IN),
      });
    });
  },

  // ---------------------------------------------------------------- offline cashier PINs

  async savePinVerifier(userId, name, email, permissions, verifier) {
    await withDb((conn) =>
      conn.execute(
        'INSERT OR REPLACE INTO pin_verifiers (user_id, name, email, permissions_json, verifier, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, name, email, JSON.stringify(permissions), verifier, new Date().toISOString()],
      ),
    );
  },

  getPinVerifier(userId) {
    return withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT * FROM pin_verifiers WHERE user_id = ?', [userId]))[0];
      if (!r) return null;
      return {
        userId: num(r.user_id),
        name: str(r.name),
        email: str(r.email),
        permissions: json<string[]>(r.permissions_json),
        verifier: str(r.verifier),
      };
    });
  },

  listPinUsers() {
    return withDb(async (conn) =>
      rows(await conn.execute('SELECT user_id, name FROM pin_verifiers ORDER BY name COLLATE NOCASE')).map((r) => ({
        userId: num(r.user_id),
        name: str(r.name),
      })),
    );
  },

  // ---------------------------------------------------------------- brand cache (src/ui/brandSource.ts)

  getCashierBrand(userId) {
    return withDb(async (conn) => {
      const raw = await readMeta(conn, META_CASHIER_BRAND + userId);
      if (!raw) return null;
      try {
        const b = JSON.parse(raw) as PosBrand;
        return b && typeof b === 'object' && 'primary_color' in b ? b : null;
      } catch {
        return null;
      }
    });
  },

  async saveCashierBrand(userId, brand) {
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_CASHIER_BRAND + userId, JSON.stringify(brand)]);
        // Drop logos no cached cashier brand refers to any more (a brand's logo was replaced, or nobody uses it).
        const used = new Set<string>();
        const brands = rows(await tx.execute('SELECT value FROM meta WHERE substr(key, 1, ?) = ?', [META_CASHIER_BRAND.length, META_CASHIER_BRAND]));
        for (const r of brands) {
          try {
            const c = (JSON.parse(str(r.value)) as PosBrand).logo_checksum;
            if (c) used.add(c);
          } catch {
            // unreadable row: ignore
          }
        }
        const logos = rows(await tx.execute('SELECT key FROM meta WHERE substr(key, 1, ?) = ?', [META_BRAND_LOGO.length, META_BRAND_LOGO]));
        for (const r of logos) {
          const key = str(r.key);
          if (!used.has(key.slice(META_BRAND_LOGO.length))) await tx.execute('DELETE FROM meta WHERE key = ?', [key]);
        }
      }),
    );
  },

  getBrandLogo(checksum) {
    return withDb(async (conn) => {
      const raw = await readMeta(conn, META_BRAND_LOGO + checksum);
      if (!raw) return null;
      try {
        const img = JSON.parse(raw) as PosDisplayImage;
        return img && typeof img.data_base64 === 'string' && img.data_base64 !== '' ? img : null;
      } catch {
        return null;
      }
    });
  },

  async saveBrandLogo(checksum, image) {
    await withDb((conn) =>
      conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
        META_BRAND_LOGO + checksum,
        JSON.stringify({ content_type: image.content_type, data_base64: image.data_base64 }),
      ]),
    );
  },

  getReceiptLogo(checksum) {
    return withDb(async (conn) => {
      const raw = await readMeta(conn, META_RECEIPT_LOGO + checksum);
      if (!raw) return null;
      try {
        const img = JSON.parse(raw) as PosDisplayImage;
        return img && typeof img.data_base64 === 'string' && img.data_base64 !== '' ? img : null;
      } catch {
        return null;
      }
    });
  },

  async saveReceiptLogo(checksum, image) {
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        await tx.execute('DELETE FROM meta WHERE substr(key, 1, ?) = ?', [META_RECEIPT_LOGO.length, META_RECEIPT_LOGO]);
        await tx.execute('INSERT INTO meta (key, value) VALUES (?, ?)', [
          META_RECEIPT_LOGO + checksum,
          JSON.stringify({ content_type: image.content_type, data_base64: image.data_base64 }),
        ]);
      }),
    );
  },

  getReceiptSnapshot(clientUuid) {
    return withDb(async (conn) => {
      const r = rows(await conn.execute('SELECT receipt_json FROM sales WHERE client_uuid = ?', [clientUuid]))[0];
      return r && r.receipt_json != null ? str(r.receipt_json) : null;
    });
  },

  async saveReceiptSnapshot(clientUuid, json) {
    await withDb((conn) => conn.execute('UPDATE sales SET receipt_json = ? WHERE client_uuid = ?', [json, clientUuid]));
  },

  // ---------------------------------------------------------------- BIR readings + device journal (docs/claude/bir-readings.md)

  async readingDays() {
    const today = businessDate((await stampClock()).at);
    return withDb(async (conn) => {
      const z = await readZState(conn);
      if (!z.terminal) return { today, openDays: [], lastZ: null, zClosedThrough: null, unprintedZ: [], autoZPostponed };
      const { input } = await readReadingInput(conn, today, new Date());
      const ids = await readUnprintedZ(conn);
      const unprintedZ: ReadingDays['unprintedZ'] = [];
      for (const id of ids) {
        const r = rows(await conn.execute(`SELECT client_uuid, business_date, z_counter, payload_json FROM readings WHERE client_uuid = ? AND type = 'Z_READING'`, [id]))[0];
        if (!r) continue;
        unprintedZ.push({
          client_uuid: str(r.client_uuid),
          business_date: str(r.business_date),
          z_counter: num(r.z_counter),
          lines: (json<{ printed_text?: string }>(r.payload_json).printed_text ?? '').split('\n'),
        });
      }
      return { today, openDays: openReadingDays(input, today), lastZ: z.previousZ, zClosedThrough: z.zClosedThrough, unprintedZ, autoZPostponed };
    });
  },

  async markReadingPrinted(clientUuid) {
    await withDb(async (conn) => {
      await conn.transaction(async (tx) => {
        const list = await readUnprintedZ(tx);
        if (!list.includes(clientUuid)) return;
        await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_Z_UNPRINTED, JSON.stringify(list.filter((x) => x !== clientUuid))]);
      });
    });
    emitLocalStoreEvent('changed');
  },

  runAutoZ(opts) {
    // Under counterLock (like recordReading): no sale is numbered while a day is being closed; each Z is built and
    // stored in ONE withDb scope. A sale stamped before midnight but recorded after the Z is a late entry of the next Z.
    return counterLock.run(async () => {
      const made: RecordedReading[] = [];
      const stamp = await stampClock();
      // An ORDER_SLIP terminal has no BIR readings at all (no automatic Z — server excludes slips too).
      if (await withDb(async (conn) => invoiceModeOf(await readBootstrap(conn)) === 'ORDER_SLIP')) {
        autoZPostponed = null;
        return { today: businessDate(stamp.at), made, postponed: null };
      }
      const clockProblem = autoZClockProblem({ autoTimeKnown: stamp.clock !== undefined, autoTimeOn: stamp.clock?.auto_time === true, anchored: stamp.anchored });
      const today = businessDate(stamp.at);
      if (clockProblem) {
        // Only worth saying when a past day is actually waiting (the clock can't be trusted, so judged loosely).
        const waiting = await withDb(async (conn) => {
          const z = await readZState(conn);
          return z.terminal ? (await readActivityDays(conn, z)).some((d) => d < today) : false;
        });
        autoZPostponed = waiting ? clockProblem : null;
        return { today, made, postponed: autoZPostponed };
      }
      let postponed: string | null = null;
      for (let i = 0; i < 31; i++) {
        const next = await withDb(async (conn) => {
          const z = await readZState(conn);
          if (!z.terminal) return null;
          const day = autoZDays(await readActivityDays(conn, z), today, z.previousZ !== null)[0];
          if (!day) return null;
          const b = await buildReading(conn, 'Z', { businessDate: day, userId: null, widthChars: opts.widthChars }, stamp, 'AUTO_MIDNIGHT');
          if (b.problem) return { problem: `Automatic Z-reading of ${day} is waiting: ${b.problem}` };
          const stored = await storeReading(conn, b, stamp.at.toISOString());
          return { reading: { client_uuid: stored.clientUuid, type: 'Z_READING' as const, payload: stored.payload, lines: b.lines, warnings: b.computed.warnings } };
        });
        if (!next) break;
        if ('problem' in next) {
          postponed = next.problem ?? null;
          break;
        }
        made.push(next.reading);
      }
      autoZPostponed = postponed;
      if (made.length) emitLocalStoreEvent('enqueued');
      return { today, made, postponed };
    });
  },

  async previewReading(kind, opts) {
    const stamp = await stampClock();
    const b = await withDb((conn) => buildReading(conn, kind, opts, stamp));
    return {
      kind,
      businessDate: b.computed.businessDate,
      body: b.draft,
      lines: b.lines,
      problem: b.problem,
      warnings: b.computed.warnings,
      lateEntries: b.computed.lateEntries,
      openDaysBefore: b.computed.openDaysBefore,
    } satisfies ReadingPreview;
  },

  recordReading(kind, opts) {
    // Under counterLock: no sale is numbered between computing the reading and storing it. Build + insert also run in
    // ONE withDb scope (exclusive use of the connection), so no other write — e.g. recordLocalRefund, which doesn't take
    // counterLock — can land between computing the reading and storing it. A Z made here is MANUAL (Print Z): it needs
    // the signed-in cashier AND the approving manager / owner (src/bir/zApproval.ts) — the automatic Z is runAutoZ.
    return counterLock.run(async () => {
      if (await withDb(async (conn) => invoiceModeOf(await readBootstrap(conn)) === 'ORDER_SLIP')) throw new Error(ORDER_SLIP_NO_READINGS);
      if (kind === 'Z' && opts.userId === null) throw new Error('A cashier must be signed in to print the Z-reading.');
      if (kind === 'Z' && (opts.approvedByUserId ?? null) === null) throw new Error('A manager or owner must approve the Z-reading with their PIN.');
      const stamp = await stampClock();
      const type = kind === 'Z' ? 'Z_READING' : 'X_READING';
      const { b, stored } = await withDb(async (conn) => {
        const b = await buildReading(conn, kind, opts, stamp, 'MANUAL');
        return { b, stored: await storeReading(conn, b, stamp.at.toISOString()) };
      });
      emitLocalStoreEvent('enqueued');
      return { client_uuid: stored.clientUuid, type, payload: stored.payload, lines: b.lines, warnings: b.computed.warnings };
    });
  },

  listReadings(opts) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.type) {
      where.push('type = ?');
      params.push(opts.type);
    }
    if (opts?.businessDate) {
      where.push('(business_date = ? OR (business_date IS NULL AND substr(created_at, 1, 10) = ?))');
      params.push(opts.businessDate, opts.businessDate);
    }
    params.push(Math.max(1, Math.floor(opts?.limit ?? 100)));
    return withDb(async (conn) =>
      rows(
        await conn.execute(
          `SELECT * FROM readings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          params,
        ),
      ).map(readingRowFrom),
    );
  },

  async recordReprint(input) {
    const stamp = await stampClock();
    const printedAt = stamp.at.toISOString();
    let result: { payload: PosReprintPayload; lines: string[] } | null = null;
    await withDb(async (conn) => {
      const enrollment = await readEnrollment(conn);
      const terminal = await readTerminal(conn);
      if (!enrollment || !terminal) throw new Error('This device is not enrolled.');
      let original: string | null = null;
      if (input.document === 'RECEIPT') {
        if (!input.printedText) throw new Error('The reprinted receipt text is required.');
        const s = rows(await conn.execute('SELECT 1 AS x FROM sales WHERE client_uuid = ?', [input.refClientUuid]))[0];
        if (!s) throw new Error('Sale not found on this device.');
      } else {
        const r = rows(
          await conn.execute('SELECT payload_json FROM readings WHERE client_uuid = ? AND type = ?', [input.refClientUuid, input.document]),
        )[0];
        if (!r) throw new Error('Reading not found on this device.');
        original = json<{ printed_text: string }>(r.payload_json).printed_text;
      }
      await conn.transaction(async (tx) => {
        const count = rows(
          await tx.execute(`SELECT COUNT(*) AS n FROM readings WHERE type = 'REPRINT' AND document = ? AND ref_client_uuid = ?`, [
            input.document,
            input.refClientUuid,
          ]),
        )[0];
        const printNo = (count ? num(count.n) : 0) + 1;
        const lines = original !== null ? reprintTextLines(original, printNo, printedAt, input.widthChars) : input.printedText!.split('\n');
        const printedText = lines.join('\n');
        const clientUuid = Crypto.randomUUID();
        const draft = {
          terminal_id: terminal.id,
          printed_at: printedAt,
          printed_by_user_id: input.userId,
          document: input.document,
          ref_client_uuid: input.refClientUuid,
          print_no: printNo,
        };
        const high = rows(await tx.execute('SELECT COALESCE(MAX(id), 0) AS id FROM outbox'))[0];
        const journal = await appendJournal(tx, { kind: 'REPRINT', createdAt: printedAt, refClientUuid: input.refClientUuid, body: draft, printedText });
        const payload: PosReprintPayload = { ...draft, printed_text: printedText, journal };
        const signature = await jose.signOpPayload(payload);
        await tx.execute(
          `INSERT INTO readings (client_uuid, type, pos_terminal_id, device_id, document, ref_client_uuid, print_no, journal_seq,
                                 outbox_high_id, created_at, payload_json, signature, status)
           VALUES (?, 'REPRINT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
          [
            clientUuid,
            terminal.id,
            enrollment.device_id,
            input.document,
            input.refClientUuid,
            printNo,
            journal.seq,
            high ? num(high.id) : 0,
            printedAt,
            canonicalJson(payload),
            signature,
          ],
        );
        result = { payload, lines };
      });
    });
    emitLocalStoreEvent('enqueued');
    return result!;
  },

  reprintCount(document, refClientUuid) {
    return withDb(async (conn) => {
      const r = rows(
        await conn.execute(`SELECT COUNT(*) AS n FROM readings WHERE type = 'REPRINT' AND document = ? AND ref_client_uuid = ?`, [
          document,
          refClientUuid,
        ]),
      )[0];
      return r ? num(r.n) : 0;
    });
  },

  async verifyJournal() {
    // Page by page (the lock is released between pages so selling never waits long).
    let state: JournalVerifyState = { head: null, checked: 0 };
    for (;;) {
      const after = state.head?.seq ?? 0;
      const page = await withDb(async (conn) =>
        rows(await conn.execute('SELECT * FROM journal WHERE seq > ? ORDER BY seq LIMIT 500', [after])).map(journalFromRow),
      );
      if (page.length === 0) return { ok: true, checked: state.checked, head: state.head, problem: null };
      const r = verifyJournalRun(state, page);
      if ('problem' in r) return { ok: false, checked: state.checked, head: state.head, problem: r.problem };
      state = r.state;
    }
  },

  journalSummary() {
    return withDb(async (conn) => {
      const c = rows(await conn.execute('SELECT COUNT(*) AS n FROM journal'))[0];
      const h = rows(await conn.execute('SELECT seq, hash FROM journal ORDER BY seq DESC LIMIT 1'))[0];
      return { count: c ? num(c.n) : 0, head: h ? { seq: num(h.seq), hash: str(h.hash) } : null };
    });
  },

  journalStats(sinceIso) {
    // B6 storage check: the journal's size + growth. Bytes = UTF-8 bytes of body_json + printed_text (CAST AS BLOB).
    return withDb(async (conn) => {
      const all = rows(
        await conn.execute(
          `SELECT COUNT(*) AS n,
                  COALESCE(SUM(length(CAST(body_json AS BLOB)) + COALESCE(length(CAST(printed_text AS BLOB)), 0)), 0) AS bytes,
                  MIN(created_at) AS first_at
             FROM journal`,
        ),
      )[0];
      const recent = rows(await conn.execute('SELECT COUNT(*) AS n FROM journal WHERE created_at >= ?', [sinceIso]))[0];
      return {
        count: all ? num(all.n) : 0,
        bytes: all ? num(all.bytes) : 0,
        firstAt: all ? strOrNull(all.first_at) : null,
        recentCount: recent ? num(recent.n) : 0,
      };
    });
  },

  listJournal(opts) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.beforeSeq !== undefined) {
      where.push('seq < ?');
      params.push(opts.beforeSeq);
    }
    if (opts?.kind && (JOURNAL_KINDS as readonly string[]).includes(opts.kind)) {
      where.push('kind = ?');
      params.push(opts.kind);
    }
    params.push(Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 50))));
    return withDb(async (conn) =>
      rows(await conn.execute(`SELECT * FROM journal ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`, params)).map(
        journalFromRow,
      ),
    );
  },

  async recordClockSample(sample) {
    let change: ReturnType<typeof clockChangeOf> = null;
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        const raw = rows(await tx.execute('SELECT value FROM meta WHERE key = ?', [META_CLOCK_SAMPLE]))[0];
        const prev = raw ? jsonOrNull<ClockSample>(raw.value) : null;
        change = clockChangeOf(prev, sample);
        if (change) {
          await appendJournal(tx, { kind: 'CLOCK_CHANGE', createdAt: new Date(sample.wallMs).toISOString(), refClientUuid: null, body: change, printedText: null });
        }
        if (clockSampleNeedsSave(prev, sample, change)) {
          await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_CLOCK_SAMPLE, JSON.stringify(sample)]);
        }
      }),
    );
    return change;
  },

  sendableReadingOps(limit) {
    const lim = Math.max(1, Math.floor(limit));
    // Insertion order. Sent only when every outbox op created before the reading is final (RECORDED / DUPLICATE /
    // REJECTED) — the server then has every sale the reading names.
    return withDb(async (conn) =>
      rows(
        await conn.execute(
          `SELECT * FROM readings r
            WHERE r.status = 'PENDING'
              AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.status = 'PENDING' AND o.id <= r.outbox_high_id)
            ORDER BY r.rowid LIMIT ?`,
          [lim],
        ),
      )
        .map(readingOpFromRow)
        // W1b RESEND_REPLY ops (own table, schema v8) after the readings — they answer the server, nothing waits on them.
        .concat(
          rows(await conn.execute(`SELECT * FROM resend_replies WHERE status = 'PENDING' ORDER BY rowid LIMIT ?`, [lim])).map((r) => ({
            client_uuid: str(r.client_uuid),
            type: 'RESEND_REPLY' as const,
            created_at: str(r.created_at),
            payload: json<PosResendReplyPayload>(r.payload_json),
            signature: str(r.signature),
          })),
        )
        .slice(0, lim),
    );
  },

  async applyReadingResults(results) {
    if (!results.length) return;
    const now = new Date().toISOString();
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        for (const r of results) {
          await tx.execute(
            `UPDATE readings SET status = ?, result_json = ?, done_at = ?, last_error = ? WHERE client_uuid = ? AND status <> 'DONE'`,
            [r.status === 'REJECTED' ? 'REJECTED' : 'DONE', JSON.stringify(r), now, r.error, r.client_uuid],
          );
          await tx.execute(
            `UPDATE resend_replies SET status = ?, result_json = ?, done_at = ?, last_error = ? WHERE client_uuid = ? AND status <> 'DONE'`,
            [r.status === 'REJECTED' ? 'REJECTED' : 'DONE', JSON.stringify(r), now, r.error, r.client_uuid],
          );
        }
      }),
    );
    emitLocalStoreEvent('changed');
  },

  async markReadingAttempt(clientUuids, error) {
    if (!clientUuids.length) return;
    const now = new Date().toISOString();
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        for (const id of clientUuids) {
          await tx.execute(
            `UPDATE readings SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE client_uuid = ? AND status = 'PENDING'`,
            [now, error, id],
          );
          await tx.execute(
            `UPDATE resend_replies SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE client_uuid = ? AND status = 'PENDING'`,
            [now, error, id],
          );
        }
      }),
    );
  },

  // ---- W1b resend (src/bir/resend.ts; docs/claude/bir-readings.md "W1b resend") ----------------------------------------
  resendFacts(req) {
    return withDb(async (conn) => {
      const inList = async (sql: string, ids: string[]): Promise<Row[]> => {
        const out: Row[] = [];
        for (let i = 0; i < ids.length; i += 200) {
          const part = ids.slice(i, i + 200);
          if (part.length) out.push(...rows(await conn.execute(sql.replace('(?)', `(${part.map(() => '?').join(',')})`), part)));
        }
        return out;
      };
      const saleByNumber = new Map<string, string>();
      for (const r of await inList('SELECT client_uuid, invoice_number FROM sales WHERE invoice_number IN (?)', req.invoice_numbers)) {
        saleByNumber.set(str(r.invoice_number), str(r.client_uuid));
      }
      const returnNumbers = new Set(
        (await inList('SELECT return_number FROM local_refunds WHERE return_number IN (?)', req.invoice_numbers)).map((r) => str(r.return_number)),
      );
      const wanted = [...new Set([...req.client_uuids, ...saleByNumber.values(), ...(req.journal_client_uuids ?? [])])];
      const ops = new Map<string, { order: number; pending: boolean }>();
      for (const r of await inList('SELECT id, client_uuid, status FROM outbox WHERE client_uuid IN (?)', wanted)) {
        ops.set(str(r.client_uuid), { order: num(r.id), pending: str(r.status) === 'PENDING' });
      }
      const saleEntries = new Map<string, JournalEntry>();
      for (const r of await inList(`SELECT * FROM journal WHERE kind = 'SALE' AND ref_client_uuid IN (?) ORDER BY seq`, wanted)) {
        const e = journalFromRow(r);
        if (e.ref_client_uuid && !saleEntries.has(e.ref_client_uuid)) saleEntries.set(e.ref_client_uuid, e);
        // A SALE missing from the outbox (never expected — the outbox is never dropped) is still re-sendable from its
        // journal body, exactly as signed (opsForResend); ordered after every outbox op.
        if (e.ref_client_uuid && !ops.has(e.ref_client_uuid)) ops.set(e.ref_client_uuid, { order: 1e12 + e.seq, pending: false });
      }
      for (const [no, uuid] of saleByNumber) if (!ops.has(uuid)) saleByNumber.delete(no);
      const replied = { journal: new Set<string>(), clientUuids: new Set<string>(), invoiceNumbers: new Set<string>() };
      for (const r of rows(await conn.execute(`SELECT items_json FROM resend_replies WHERE status <> 'REJECTED'`))) {
        const items = jsonOrNull<{ journal?: string[]; client_uuids?: string[]; invoice_numbers?: string[] }>(r.items_json) ?? {};
        for (const u of items.journal ?? []) replied.journal.add(u);
        for (const u of items.client_uuids ?? []) replied.clientUuids.add(u);
        for (const n of items.invoice_numbers ?? []) replied.invoiceNumbers.add(n);
      }
      return { ops, saleByNumber, returnNumbers, saleEntries, replied };
    });
  },

  opsForResend(clientUuids) {
    return withDb(async (conn) => {
      const out: SyncOp[] = [];
      for (const uuid of clientUuids) {
        const o = rows(await conn.execute('SELECT * FROM outbox WHERE client_uuid = ?', [uuid]))[0];
        if (o) {
          out.push(opFromRow(o));
          continue;
        }
        const j = rows(await conn.execute(`SELECT * FROM journal WHERE kind = 'SALE' AND ref_client_uuid = ? ORDER BY seq LIMIT 1`, [uuid]))[0];
        const body = j ? (journalFromRow(j).body as { client_uuid?: string; payload?: unknown; signature?: string }) : null;
        if (j && body?.client_uuid === uuid && body.payload && typeof body.signature === 'string') {
          out.push({ client_uuid: uuid, type: 'SALE', created_at: str(j.created_at), payload: body.payload as SyncOp['payload'], signature: body.signature });
        }
      }
      return out;
    });
  },

  async queueResendReply(plan) {
    if (!plan.reply) return null;
    return withDb(async (conn) => {
      const enrollment = await readEnrollment(conn);
      const terminal = await readTerminal(conn);
      if (!enrollment || !terminal) return null;
      const clientUuid = Crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const payload = resendReplyPayload(terminal.id, createdAt, plan);
      const signature = await jose.signOpPayload(payload);
      const items = {
        journal: plan.journalEntries.map((e) => e.ref_client_uuid).filter((u): u is string => !!u),
        client_uuids: plan.notOnDevice.client_uuids,
        invoice_numbers: plan.notOnDevice.invoice_numbers,
      };
      await conn.execute(
        `INSERT INTO resend_replies (client_uuid, pos_terminal_id, device_id, created_at, payload_json, signature, items_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
        [clientUuid, terminal.id, enrollment.device_id, createdAt, canonicalJson(payload), signature, JSON.stringify(items)],
      );
      emitLocalStoreEvent('changed');
      return clientUuid;
    });
  },

  async getResendSummary() {
    return withDb(async (conn) => jsonOrNull<ResendSummary>(await readMeta(conn, META_RESEND_SUMMARY)));
  },

  async saveResendSummary(s) {
    await withDb((conn) => conn.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_RESEND_SUMMARY, JSON.stringify(s)]));
    emitLocalStoreEvent('changed');
  },

  readingQueueStatus() {
    return withDb(async (conn) => {
      const c = rows(
        await conn.execute(
          `SELECT SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
                  SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected,
                  SUM(CASE WHEN status = 'PENDING' AND EXISTS (SELECT 1 FROM outbox o WHERE o.status = 'PENDING' AND o.id <= readings.outbox_high_id)
                           THEN 1 ELSE 0 END) AS waiting
             FROM readings`,
        ),
      )[0];
      const e = rows(
        await conn.execute(
          `SELECT last_error FROM readings WHERE status = 'PENDING' AND last_error IS NOT NULL ORDER BY last_attempt_at DESC LIMIT 1`,
        ),
      )[0];
      const n = (v: Row[string] | undefined) => (v === null || v === undefined ? 0 : num(v));
      return { pending: n(c?.pending), waiting: n(c?.waiting), rejected: n(c?.rejected), lastError: e ? strOrNull(e.last_error) : null };
    });
  },

  // ---------------------------------------------------------------- B7 journal export (docs/claude/bir-readings.md)

  journalExportPlan(period) {
    const start = manilaDayStartIso(period.from);
    const end = manilaDayEndIso(period.to);
    return withDb(async (conn) => {
      const enrollment = await readEnrollment(conn);
      const terminal = await readTerminal(conn);
      if (!enrollment || !terminal) throw new Error('This device is not enrolled.');
      // The CONTIGUOUS seq run from the first to the last entry made in the period (an entry stamped out of order by a
      // clock change inside the run is included), so the file's chain is checkable end to end.
      const range = rows(
        await conn.execute('SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM journal WHERE created_at >= ? AND created_at < ?', [start, end]),
      )[0];
      const lo = range && range.lo !== null && range.lo !== undefined ? num(range.lo) : null;
      const hi = range && range.hi !== null && range.hi !== undefined ? num(range.hi) : null;
      let run: JournalExportPlan['run'] = { count: 0, first: null, last: null };
      if (lo !== null && hi !== null) {
        const f = rows(await conn.execute('SELECT seq, prev_hash, hash FROM journal WHERE seq = ?', [lo]))[0]!;
        const l = rows(await conn.execute('SELECT seq, hash FROM journal WHERE seq = ?', [hi]))[0]!;
        run = {
          count: hi - lo + 1,
          first: { seq: num(f.seq), prev_hash: str(f.prev_hash), hash: str(f.hash) },
          last: { seq: num(l.seq), hash: str(l.hash) },
        };
      }
      const h = rows(await conn.execute('SELECT seq, hash FROM journal ORDER BY seq DESC LIMIT 1'))[0];
      const readingsOf = rows(
        await conn.execute(
          `SELECT client_uuid, type FROM readings
            WHERE (business_date >= ? AND business_date <= ?) OR (business_date IS NULL AND created_at >= ? AND created_at < ?)
            ORDER BY rowid`,
          [period.from, period.to, start, end],
        ),
      );
      const outbox = rows(await conn.execute(`SELECT id, status FROM outbox WHERE status IN ('PENDING', 'REJECTED') ORDER BY id`)).map((r) => ({
        id: num(r.id),
        status: str(r.status) as 'PENDING' | 'REJECTED',
      }));
      const readingOps = rows(
        await conn.execute(`SELECT client_uuid, status FROM readings WHERE status IN ('PENDING', 'REJECTED') ORDER BY rowid`),
      ).map((r) => ({ client_uuid: str(r.client_uuid), status: str(r.status) as 'PENDING' | 'REJECTED' }));
      const header = readingHeaderOf(await readBootstrap(conn), terminal);
      return {
        period: { from: period.from, to: period.to },
        run,
        head: h ? { seq: num(h.seq), hash: str(h.hash) } : null,
        terminal,
        deviceId: enrollment.device_id,
        bir: { min: header.min, serial_number: header.serial_number, ptu_number: header.ptu_number, ptu_issued_at: header.ptu_issued_at, tin: header.tin },
        readingUuids: readingsOf.map((r) => str(r.client_uuid)),
        zCount: readingsOf.filter((r) => str(r.type) === 'Z_READING').length,
        outbox,
        readingOps,
      } satisfies JournalExportPlan;
    });
  },

  async *exportJournalPages(plan) {
    if (!plan.run.first || !plan.run.last) return;
    const last = plan.run.last.seq;
    let after = plan.run.first.seq - 1;
    // Page by page — the DB lock is released between pages, so selling never waits long.
    while (after < last) {
      const page = await withDb(async (conn) =>
        rows(await conn.execute('SELECT * FROM journal WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?', [after, last, EXPORT_PAGE])).map(
          journalFromRow,
        ),
      );
      if (!page.length) throw new Error(`Journal entry #${after + 1} is missing — run Verify journal.`);
      yield page;
      after = page[page.length - 1]!.seq;
    }
  },

  async *exportReadingPages(plan) {
    for (let i = 0; i < plan.readingUuids.length; i += EXPORT_PAGE) {
      const ids = plan.readingUuids.slice(i, i + EXPORT_PAGE);
      const page = await withDb(async (conn) =>
        rows(await conn.execute(`SELECT * FROM readings WHERE client_uuid IN (${ids.map(() => '?').join(',')}) ORDER BY rowid`, ids)).map(
          (r): ExportReading => ({
            client_uuid: str(r.client_uuid),
            type: str(r.type) as ExportReading['type'],
            business_date: strOrNull(r.business_date),
            z_counter: r.z_counter === null || r.z_counter === undefined ? null : num(r.z_counter),
            created_at: str(r.created_at),
            journal_seq: num(r.journal_seq),
            status: str(r.status) as ExportReading['status'],
            payload: json<unknown>(r.payload_json),
            signature: str(r.signature),
            result: jsonOrNull<unknown>(r.result_json),
          }),
        ),
      );
      yield page;
    }
  },

  async *exportOutboxPages(plan) {
    for (let i = 0; i < plan.outbox.length; i += EXPORT_PAGE) {
      const part = plan.outbox.slice(i, i + EXPORT_PAGE);
      const status = new Map(part.map((o) => [o.id, o.status]));
      const page = await withDb(async (conn) =>
        rows(await conn.execute(`SELECT * FROM outbox WHERE id IN (${part.map(() => '?').join(',')}) ORDER BY id`, part.map((o) => o.id))).map(
          (r): ExportOp => ({
            client_uuid: str(r.client_uuid),
            type: str(r.type),
            created_at: str(r.created_at),
            // As of the plan (the op may have been accepted while the file was being written — it was unsynced then).
            status: status.get(num(r.id)) ?? 'PENDING',
            payload: json<unknown>(r.payload_json),
            signature: str(r.signature),
            last_error: strOrNull(r.last_error),
          }),
        ),
      );
      yield page;
    }
  },

  async *exportReadingOpPages(plan) {
    for (let i = 0; i < plan.readingOps.length; i += EXPORT_PAGE) {
      const part = plan.readingOps.slice(i, i + EXPORT_PAGE);
      const status = new Map(part.map((o) => [o.client_uuid, o.status]));
      const page = await withDb(async (conn) =>
        rows(
          await conn.execute(
            `SELECT * FROM readings WHERE client_uuid IN (${part.map(() => '?').join(',')}) ORDER BY rowid`,
            part.map((o) => o.client_uuid),
          ),
        ).map(
          (r): ExportOp => ({
            client_uuid: str(r.client_uuid),
            type: str(r.type),
            created_at: str(r.created_at),
            status: status.get(str(r.client_uuid)) ?? 'PENDING',
            payload: json<unknown>(r.payload_json),
            signature: str(r.signature),
            last_error: strOrNull(r.last_error),
          }),
        ),
      );
      yield page;
    }
  },

  async recordJournalExport(body, at, period) {
    const out: { entry?: { seq: number; hash: string } } = {};
    await withDb((conn) =>
      conn.transaction(async (tx) => {
        out.entry = await appendJournal(tx, { kind: 'EXPORT', createdAt: at, refClientUuid: null, body, printedText: null });
        await tx.execute('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [META_LAST_JOURNAL_EXPORT, JSON.stringify({ at, period })]);
      }),
    );
    emitLocalStoreEvent('changed');
    return out.entry!;
  },

  journalExportStatus() {
    return withDb(async (conn) => {
      const raw = await readMeta(conn, META_LAST_JOURNAL_EXPORT);
      const last = raw ? jsonOrNull<{ at: string; period: { from: string; to: string } }>(raw) : null;
      const first = rows(await conn.execute('SELECT created_at FROM journal ORDER BY seq LIMIT 1'))[0];
      return { lastExportAt: last?.at ?? null, lastPeriod: last?.period ?? null, firstEntryAt: first ? str(first.created_at) : null };
    });
  },
};
