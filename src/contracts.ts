// Module boundaries of the GamotERP POS app (plan: ../GamotERP/apps/pharma/docs/plans/pos-android-app.md). Each package implements
// the module(s) it owns EXACTLY to these interfaces, exporting a const with the listed name from the listed file, so
// packages can be built in parallel. Types from the backend contract are re-used, never redefined.
import type {
  CashierSessionResponse,
  EnrollChallengeResponse,
  EnrollResponse,
  HeartbeatRequest,
  HeartbeatResponse,
  PosApprovalKind,
  PosApprover,
  PosBootstrap,
  PosCatalog,
  PosClient,
  PosClientCompany,
  PosCounters,
  PosCreatePrescriptionDoctorRequest,
  PosFillPrescriptionDoctorResponse,
  PosOpenPrescription,
  PosPrescriptionCheckRequest,
  PosPrescriptionCheckResponse,
  PosPrescriptionDoctor,
  PosPrescriptionDoctorList,
  PosDisplayConfig,
  PosDisplayImage,
  PosBrand,
  PosRefundRequest,
  PosRefundResponse,
  PosSaleRow,
  PosStockRow,
  PosTerminalInfo,
  PosAttendanceEmployees,
  PosAttendanceKiosk,
  PosAttendancePunchPayload,
  PosAttendancePunchResult,
  PosAttendanceTicket,
  PosPunchKind,
  PublicJwkEC,
  SalePayload,
  SyncOp,
  SyncOpResult,
  SyncResponse,
  VoidPayload,
} from '@pos-api/contract';

import type { ClockChange, ClockSample } from './bir/clockChange';
import type { JournalEntry, JournalKind } from './bir/journal';
import type { ExportManifest, ExportOp, ExportReading, JournalRunInfo } from './bir/journalExport';
import type {
  PosReadingOp,
  PosReadingPayload,
  PosReadingResult,
  PosReadingsResponse,
  PosReprintDocument,
  PosReprintPayload,
  PosResendRequest,
  PosXReadingPayload,
  PosZReadingPayload,
} from './bir/readingContract';
import type { ResendDeviceFacts, ResendPlan, ResendSummary } from './bir/resend';
import type { PosRefundRequestWithSlip, PosSlipBirInvoiceResponse } from './sale/orderSlip';
import type { LateEntry, PreviousZ, ReadingBodyDraft, ZBodyDraft } from './bir/readings';
import type { LicenseCode } from './license/lease';

// ============================== P-A1: device key, JOSE, API client, enrollment ==============================

// src/device/deviceKey.ts → `export const deviceKey: DeviceKey`
// Backed by the local Expo module modules/pos-device (Kotlin): an EC P-256 key in the Android Keystore (StrongBox when
// available), non-exportable, created with setAttestationChallenge(challenge).
export interface DeviceKey {
  hasKey(): Promise<boolean>;
  /** Creates (replacing any old one) the device key bound to the enrollment challenge; returns the public key and the
   * attestation chain (leaf first, base64 DER). */
  createKey(challengeBase64Url: string): Promise<{ publicJwk: PublicJwkEC; attestationChain: string[] }>;
  publicJwk(): Promise<PublicJwkEC>;
  /** RFC 7638 thumbprint of the public key (base64url). */
  thumbprint(): Promise<string>;
  /** ES256 signature (JOSE raw r||s, base64url) over the UTF-8 bytes of `signingInput`. */
  sign(signingInput: string): Promise<string>;
  deleteKey(): Promise<void>;
  /** Play Integrity standard token for requestHash (base64url) — null when unavailable/not configured. */
  integrityToken(requestHash: string, cloudProjectNumber: string): Promise<string | null>;
  /** Device facts for enrollment. */
  deviceInfo(): Promise<{ model: string | null; serial: string | null; androidSdk: number | null; strongBox: boolean }>;
}

// src/device/jose.ts → `export const jose: Jose`
export interface Jose {
  /** DPoP proof JWT for one request (contract "AUTH"). */
  dpopProof(method: string, url: string, accessToken?: string): Promise<string>;
  /** Compact JWS over canonicalJson(payload) (contract SyncOp.signature) — sale, void and cash-drawer ops alike, and
   * the reading ops of POST /pos/readings (X / Z / REPRINT — docs/claude/bir-readings.md; same key and header). */
  signOpPayload(payload: SyncOp['payload'] | PosReadingPayload): Promise<string>;
  /** The same compact JWS (header { alg: ES256, typ: pos-op+jws, kid }) over canonicalJson(punch) — an attendance punch
   * (contract "Attendance kiosk mode", POST /pos/attendance/punches field `signature`). */
  signPunchPayload(payload: PosAttendancePunchPayload): Promise<string>;
}

/** PATCH /pos/prescription-doctors/:id/fill-missing body (contract: any of these, ≥ 1 non-blank; the contract names the
 * fields but declares no type for the body). */
export type PosFillPrescriptionDoctorRequest = Partial<
  Pick<PosCreatePrescriptionDoctorRequest, 'license_number' | 'clinic' | 'specialty' | 'ptr_number' | 's2_license_number'>
>;

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string | null = null,
    public fieldErrors: Record<string, string[]> | null = null,
    /** The body's `details` object as sent (e.g. the 409 PRESCRIPTION_DOCTOR_LICENSE_TAKEN `doctor`); null = none. */
    public details: Record<string, unknown> | null = null,
  ) {
    super(message);
  }
  /** Network failure / timeout (status 0) — the caller should treat the device as offline. */
  get isNetwork() {
    return this.status === 0;
  }
}

// src/api/client.ts → `export const api: PosApi`
// Adds DPoP + the cached device access token (re-fetched on expiry/401) to every device call, and the cashier token
// (from `cashierSession`, P-A4) to cashier calls. Throws ApiError. Base URL from `serverConfig`.
export interface PosApi {
  enrollChallenge(code: string): Promise<EnrollChallengeResponse>;
  enroll(input: { code: string; challenge: EnrollChallengeResponse }): Promise<EnrollResponse>; // does createKey + integrity + POST
  cashierSession(email: string, password: string, mfaCode?: string): Promise<CashierSessionResponse>;
  bootstrap(): Promise<PosBootstrap>;
  catalog(): Promise<PosCatalog>;
  clients(search: string): Promise<PosClient[]>;
  /** "Bill to company" (BIR Phase 1): active client companies matching name / code / TIN (online only). */
  clientCompanies(search: string): Promise<PosClientCompany[]>;
  /** One client company by id, active or not (a reprint with no saved buyer). */
  clientCompany(id: number): Promise<PosClientCompany>;
  approvers(kind: PosApprovalKind): Promise<PosApprover[]>;
  // The Rx step (contract "Prescriptions — the POS Rx step"; device + cashier auth). The list is cached for offline
  // (src/sale/doctors.ts); add / fill-missing / open prescriptions / check are online only.
  prescriptionDoctors(): Promise<PosPrescriptionDoctorList>;
  /** 409 PRESCRIPTION_DOCTOR_LICENSE_TAKEN → ApiError with `details.doctor` ({ id, name, is_active }). */
  createPrescriptionDoctor(body: PosCreatePrescriptionDoctorRequest): Promise<PosPrescriptionDoctor>;
  fillPrescriptionDoctor(id: number, body: PosFillPrescriptionDoctorRequest): Promise<PosFillPrescriptionDoctorResponse>;
  openPrescriptions(clientId: number): Promise<PosOpenPrescription[]>;
  checkPrescription(body: PosPrescriptionCheckRequest): Promise<PosPrescriptionCheckResponse>;
  stock(skuIds: number[]): Promise<PosStockRow[]>;
  sales(date?: string): Promise<PosSaleRow[]>;
  sync(ops: SyncOp[]): Promise<SyncResponse>;
  /** POST /pos/readings (device auth, no cashier) — X / Z / REPRINT ops, ≤ 50, oldest first. A separate endpoint from
   * /pos/sync: an older server answers 404 and the sale outbox is never affected (docs/claude/bir-readings.md). */
  readings(ops: PosReadingOp[]): Promise<PosReadingsResponse>;
  /** Order slips: the request may name the sale by batch_id and carry the return slip's ref (src/sale/orderSlip.ts). */
  refund(input: PosRefundRequestWithSlip): Promise<PosRefundResponse>;
  /** Order slips: PUT /pos/sales/:batch_id/bir-invoice-number — records / clears the BIR invoice no. issued for a slip
   * (online, cashier session). */
  setSlipBirInvoiceNumber(batchId: number, birInvoiceNumber: string | null): Promise<PosSlipBirInvoiceResponse>;
  heartbeat(input: HeartbeatRequest): Promise<HeartbeatResponse>;
  // Customer display (device auth only, no cashier): config + base64 images. Logo/ad 404 = none.
  display(): Promise<PosDisplayConfig>;
  displayLogo(): Promise<PosDisplayImage>;
  displayAd(id: number): Promise<PosDisplayImage>;
  // The signed-in cashier's brand (device + cashier auth; src/ui/brandSource.ts). Logo 404 = none.
  cashierBrand(): Promise<PosBrand>;
  cashierBrandLogo(): Promise<PosDisplayImage>;
  // The company's receipt logo (Settings → Receipts; device auth). 404 = none. Fetched only when
  // bootstrap.receipt.logo_checksum changes (src/sale/receiptAssets.ts).
  receiptLogo(): Promise<PosDisplayImage>;
}

// src/api/client.ts → `export const attendanceApi: AttendanceApi` — attendance kiosk mode (contract "Attendance kiosk
// mode"; device auth only, NO cashier). 403 ATTENDANCE_KIOSK_OFF = this terminal isn't an attendance kiosk (any call).
export interface AttendanceApi {
  kiosk(): Promise<PosAttendanceKiosk>;
  employees(): Promise<PosAttendanceEmployees>;
  /** Online PIN check → ticket + the server's challenge. ApiError codes WRONG_PIN / PIN_LOCKED / NO_PIN, 404, 429. */
  pin(input: { user_id: number; pin: string; kind: PosPunchKind; unsent_punches?: { kind: PosPunchKind; device_time: string }[] }): Promise<PosAttendanceTicket>;
  /** Multipart upload of one signed punch: `punchText` = the signed canonical JSON, files = frame0..n (file:// URIs).
   * 201 RECORDED / 200 DUPLICATE / 422 REJECTED are all returned as the result body; anything else throws ApiError. */
  punch(input: { punchText: string; signature: string; files: { name: string; uri: string; filename: string }[] }): Promise<PosAttendancePunchResult>;
}

// src/config/serverConfig.ts → `export const serverConfig: ServerConfig` (expo-secure-store)
export interface ServerConfig {
  getBaseUrl(): Promise<string | null>; // e.g. "http://10.0.2.2:4001/api"
  setBaseUrl(url: string): Promise<void>;
}

// ============================== P-A2: local encrypted DB, outbox, counters, sync ==============================

export interface EnrollmentState {
  device_id: number;
  terminal: EnrollResponse['terminal'];
  enrolled_at: string;
}

export interface LocalSale {
  client_uuid: string;
  invoice_number: string; // formatted (formatInvoiceNumber)
  payload: SalePayload;
  sync_status: 'PENDING' | 'RECORDED' | 'REJECTED';
  sync_result: SyncOpResult | null;
  voided: { voided_at: string; reason: string; sync_status: 'PENDING' | 'RECORDED' | 'REJECTED' } | null;
  refunded: boolean;
}

// src/db/localStore.ts → `export const localStore: LocalStore`
// op-sqlite with SQLCipher; the DB key is random, kept in expo-secure-store. EVERY write that assigns an invoice
// number does it in ONE SQL transaction together with saving the sale and enqueuing its signed op — a crash can
// never leave a printed number unsaved, reused or skipped.
export interface LocalStore {
  init(): Promise<void>;
  // enrollment / bootstrap / catalog caches
  getEnrollment(): Promise<EnrollmentState | null>;
  saveEnrollment(e: EnrollmentState, counters: PosCounters): Promise<void>; // also sets the device-owned counters
  clearEnrollment(): Promise<void>;
  getBootstrap(): Promise<PosBootstrap | null>;
  saveBootstrap(b: PosBootstrap): Promise<void>;
  getCatalog(): Promise<PosCatalog | null>;
  saveCatalog(c: PosCatalog): Promise<void>;
  getApprovers(kind: PosApprovalKind): Promise<PosApprover[]>;
  saveApprovers(kind: PosApprovalKind, list: PosApprover[]): Promise<void>;
  // counters (device-owned)
  getCounters(): Promise<PosCounters>;
  /** Atomically: take the next invoice seq, build the payload with it, sign (jose.signOpPayload), save the sale and
   * enqueue the SALE op. `build` receives the seq and returns the full SalePayload. */
  recordSale(build: (invoiceSeq: number) => SalePayload): Promise<LocalSale>;
  /** Enqueue a VOID op for a local sale (same business day — the caller checks). */
  recordVoid(saleUuid: string, payload: VoidPayload): Promise<void>;
  /** Take the next return seq (for an online refund) — only committed via commitReturnSeq after the server accepted. */
  peekReturnSeq(): Promise<number>;
  commitReturnSeq(used: number): Promise<void>;
  listSales(businessDate: string): Promise<LocalSale[]>;
  getSale(clientUuid: string): Promise<LocalSale | null>;
  // outbox
  pendingOps(limit: number): Promise<SyncOp[]>; // oldest first
  pendingCount(): Promise<{ count: number; oldestAt: string | null; offlineSales: number }>;
  applyResults(results: SyncOpResult[]): Promise<void>;
  rejectedOps(): Promise<{ op: SyncOp; result: SyncOpResult }[]>;
  // offline cashier PINs (P-A4 uses these): salted hash only, never the PIN
  savePinVerifier(userId: number, name: string, email: string, permissions: string[], verifier: string): Promise<void>;
  getPinVerifier(userId: number): Promise<{ userId: number; name: string; email: string; permissions: string[]; verifier: string } | null>;
  listPinUsers(): Promise<{ userId: number; name: string }[]>;
  // per-cashier brand cache (src/ui/brandSource.ts) so an offline PIN unlock is themed with no network; logos are
  // stored once per checksum and pruned when no cached cashier brand uses them any more
  getCashierBrand(userId: number): Promise<PosBrand | null>;
  saveCashierBrand(userId: number, brand: PosBrand): Promise<void>;
  getBrandLogo(checksum: string): Promise<PosDisplayImage | null>;
  saveBrandLogo(checksum: string, image: PosDisplayImage): Promise<void>;
  // Receipt logo cache (one per checksum; saving one drops any other).
  getReceiptLogo(checksum: string): Promise<PosDisplayImage | null>;
  saveReceiptLogo(checksum: string, image: PosDisplayImage): Promise<void>;
  // A sale's receipt snapshot (sales.receipt_json — src/sale/receipt.ts ReceiptSnapshot), JSON text.
  getReceiptSnapshot(clientUuid: string): Promise<string | null>;
  saveReceiptSnapshot(clientUuid: string, json: string): Promise<void>;

  // ---- BIR readings + device eJournal (docs/claude/bir-readings.md). recordSale / recordVoid / the drawer ops /
  // recordLocalRefund journal their document in their own transaction; these are the rest.
  /** Today (Manila, corrected clock), the business days a Z is still needed for, the last Z and the closed-through day. */
  readingDays(): Promise<ReadingDays>;
  /** Computes an X or Z for `businessDate` (default: X → today; Z → the oldest open day, else today) WITHOUT recording
   * anything — the screen's preview. `problem` (Z only) = why it can't be printed now. */
  previewReading(kind: ReadingKind, opts: ReadingOptions): Promise<ReadingPreview>;
  /** Records an X / Z: journal entry + signed X_READING / Z_READING op in ONE transaction (a Z also stores which
   * documents it reported), BEFORE it prints. Throws with the preview's `problem` for a Z that can't be made. Returns
   * the lines to print (exactly the journaled `printed_text`). */
  recordReading(kind: ReadingKind, opts: ReadingOptions): Promise<RecordedReading>;
  /** The automatic Z (trigger AUTO_MIDNIGHT, no person): closes every past business day with activity after the last
   * Z, oldest first, by the trusted corrected clock — never today. Postponed (nothing made) while the clock can't be
   * trusted. Under counterLock; never blocks selling. The caller prints `made` (src/bir/autoZ.ts). */
  runAutoZ(opts: { widthChars: number }): Promise<AutoZResult>;
  /** A Z's first print happened (removes it from `ReadingDays.unprintedZ`). Never journaled — not a reprint. */
  markReadingPrinted(clientUuid: string): Promise<void>;
  /** Readings / reprints made here, newest first. */
  listReadings(opts?: { type?: LocalReadingRow['type']; businessDate?: string; limit?: number }): Promise<LocalReadingRow[]>;
  /** Journals a reprint + queues its REPRINT op. RECEIPT: `printedText` = the reprinted receipt's text (required). X /
   * Z: omit it — the stored reading's text is reprinted under a "REPRINT #n" mark. print_no counts per document. */
  recordReprint(input: {
    document: PosReprintDocument;
    refClientUuid: string;
    printedText?: string | null;
    userId: number | null;
    widthChars: number;
  }): Promise<{ payload: PosReprintPayload; lines: string[] }>;
  /** How many times a document was reprinted here (the next reprint is this + 1). */
  reprintCount(document: PosReprintDocument, refClientUuid: string): Promise<number>;
  /** Walks the whole journal chain (page by page). */
  verifyJournal(): Promise<JournalVerifyResult>;
  /** Entry count + chain head. */
  journalSummary(): Promise<{ count: number; head: { seq: number; hash: string } | null }>;
  /** B6 storage check: entry count, total bytes (body_json + printed_text, UTF-8), first entry time and the entries
   * created at / after `sinceIso` (the last 30 days). */
  journalStats(sinceIso: string): Promise<{ count: number; bytes: number; firstAt: string | null; recentCount: number }>;
  /** Journal entries, newest first (`beforeSeq` pages back). */
  listJournal(opts?: { beforeSeq?: number; limit?: number; kind?: JournalKind }): Promise<JournalEntry[]>;
  /** Clock watch (§B8): compares with the stored sample; a set clock / time-zone change → CLOCK_CHANGE journal entry. */
  recordClockSample(sample: ClockSample): Promise<ClockChange | null>;
  // reading op queue (POST /pos/readings — NOT the outbox)
  /** PENDING reading ops that may be sent now (every outbox op created before them is final), oldest first. */
  sendableReadingOps(limit: number): Promise<PosReadingOp[]>;
  applyReadingResults(results: PosReadingResult[]): Promise<void>;
  markReadingAttempt(clientUuids: string[], error: string | null): Promise<void>;
  readingQueueStatus(): Promise<ReadingQueueStatus>;
  // W1b resend (src/bir/resend.ts; docs/claude/bir-readings.md "W1b resend")
  /** What this device has for a server resend request: outbox ops, invoice / return numbers, SALE journal entries,
   * items already answered by an earlier RESEND_REPLY. */
  resendFacts(req: PosResendRequest): Promise<ResendDeviceFacts>;
  /** The signed ops to re-send through POST /pos/sync, EXACTLY as stored (outbox row; a SALE not in the outbox → its
   * journal body). Never rebuilt, never re-signed. */
  opsForResend(clientUuids: string[]): Promise<SyncOp[]>;
  /** Signs + queues one RESEND_REPLY reading op for the plan (null when the plan needs no reply). */
  queueResendReply(plan: ResendPlan): Promise<string | null>;
  getResendSummary(): Promise<ResendSummary | null>;
  saveResendSummary(s: ResendSummary): Promise<void>;
  // B7 "Export journal" (docs/claude/bir-readings.md "Journal export"; src/bir/journalExportService.ts). Never
  // selling-gated: works on a revoked / paused / locked tablet.
  /** Pins what a period's export holds: the contiguous journal seq run of the Manila days from … to, the readings of
   * the period and every not-yet-accepted op (ids / uuids as of now — so the manifest's counts stay exact). */
  journalExportPlan(period: { from: string; to: string }): Promise<JournalExportPlan>;
  /** The plan's journal entries, page by page (ascending seq). */
  exportJournalPages(plan: JournalExportPlan): AsyncGenerator<JournalEntry[]>;
  /** The plan's readings (with their signed ops) / unsynced outbox ops / unsynced reading ops, page by page. */
  exportReadingPages(plan: JournalExportPlan): AsyncGenerator<ExportReading[]>;
  exportOutboxPages(plan: JournalExportPlan): AsyncGenerator<ExportOp[]>;
  exportReadingOpPages(plan: JournalExportPlan): AsyncGenerator<ExportOp[]>;
  /** Journals a completed export (kind EXPORT) and remembers it for the 30-day reminder — one transaction. */
  recordJournalExport(body: Record<string, unknown>, at: string, period: { from: string; to: string }): Promise<{ seq: number; hash: string }>;
  /** Last export (time + period) and the journal's first entry time (the reminder's start when never exported). */
  journalExportStatus(): Promise<JournalExportStatus>;
}

// ---- BIR readings (src/bir/, docs/claude/bir-readings.md) ----
export type ReadingKind = 'X' | 'Z';
export interface ReadingOptions {
  /** YYYY-MM-DD (Manila). Omitted: X → today; Z → the oldest open day, else today. */
  businessDate?: string;
  /** The signed-in cashier (required for a Z: never null for a Z made by hand). */
  userId: number | null;
  /** Printer width in characters (58 mm → 32, 80 mm → 48). */
  widthChars: number;
  /** MANUAL Z: the manager / owner who approved it with their offline PIN (src/bir/zApproval.ts) — required by
   * recordReading('Z'); sent as `approved_by_user_id`. */
  approvedByUserId?: number | null;
  /** Their name, printed under "Approved by". */
  approverName?: string | null;
}
export interface ReadingDays {
  today: string;
  /** Days after the last Z (≤ today) with unreported sales / refunds, oldest first — Z them in this order. */
  openDays: string[];
  /** The latest Z (device's own, or the server's bootstrap last_z when newer). */
  lastZ: PreviousZ | null;
  /** The last business day closed by a MANUAL Z (or a server Z) — selling is refused on it (and before). */
  zClosedThrough: string | null;
  /** Zs recorded here that were never printed (auto-Z with no printer / a failed print), oldest first — "Z of <date>
   * ready to print"; printing one is its FIRST print (not a reprint) → markReadingPrinted. */
  unprintedZ: { client_uuid: string; business_date: string; z_counter: number; lines: string[] }[];
  /** Why the automatic Z is waiting (clock not trusted, first Z refused …), or null. */
  autoZPostponed: string | null;
}
export interface AutoZResult {
  /** Today (Manila) by the corrected clock. */
  today: string;
  /** The automatic Zs just recorded, oldest first (not printed yet). */
  made: RecordedReading[];
  postponed: string | null;
}
export interface ReadingPreview {
  kind: ReadingKind;
  businessDate: string;
  /** The body as it would be sent (no printed_text / journal yet); a Z draft has z_counter + grand totals. */
  body: ReadingBodyDraft | ZBodyDraft;
  lines: string[];
  /** Z only: why it can't be printed now (null = it can). */
  problem: string | null;
  warnings: string[];
  lateEntries: LateEntry[];
  openDaysBefore: string[];
}
export interface RecordedReading {
  client_uuid: string;
  type: 'X_READING' | 'Z_READING';
  payload: PosXReadingPayload | PosZReadingPayload;
  lines: string[];
  warnings: string[];
}
export interface LocalReadingRow {
  client_uuid: string;
  type: 'Z_READING' | 'X_READING' | 'REPRINT';
  business_date: string | null;
  z_counter: number | null;
  document: PosReprintDocument | null;
  ref_client_uuid: string | null;
  print_no: number | null;
  created_at: string;
  printed_text: string;
  status: 'PENDING' | 'DONE' | 'REJECTED';
  result: PosReadingResult | null;
  attempts: number;
  last_error: string | null;
}
export interface JournalVerifyResult {
  ok: boolean;
  checked: number;
  head: { seq: number; hash: string } | null;
  problem: { seq: number; problem: string } | null;
}
/** What one export holds (localStore.journalExportPlan). */
export interface JournalExportPlan {
  period: { from: string; to: string };
  run: JournalRunInfo;
  head: { seq: number; hash: string } | null;
  terminal: PosTerminalInfo;
  deviceId: number;
  bir: ExportManifest['bir'];
  readingUuids: string[];
  zCount: number;
  /** outbox ids + status as of the plan (PENDING / REJECTED). */
  outbox: { id: number; status: 'PENDING' | 'REJECTED' }[];
  readingOps: { client_uuid: string; status: 'PENDING' | 'REJECTED' }[];
}
export interface JournalExportStatus {
  lastExportAt: string | null;
  lastPeriod: { from: string; to: string } | null;
  firstEntryAt: string | null;
}
export interface ReadingQueueStatus {
  /** PENDING reading ops (incl. the waiting ones). */
  pending: number;
  /** Of those, waiting for earlier sales / voids / drawer ops to sync first. */
  waiting: number;
  rejected: number;
  lastError: string | null;
}

export interface SyncStatus {
  online: boolean;
  syncing: boolean;
  pending: number;
  oldestPendingAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  rejected: number;
  revoked: boolean;
  updateRequired: string | null; // min_app_version when this app is too old
  /** Non-null → the server answered 403 COMPANY_INACTIVE / TERMINAL_INACTIVE / MODULE_NOT_INCLUDED: paused by the administrator (not revoked). Cleared by the next successful call. */
  inactive: { code: string; message: string } | null;
  /** Non-null → selling is blocked (revoked, paused/inactive, update required, subscription locked / license expired, offline limits). */
  blockedReason: string | null;
  /** The subscription is locked (403 SUBSCRIPTION_LOCKED, realtime 4402 or a check-in's license.state LOCKED). */
  subscriptionLocked: boolean;
  /** Non-blocking: "Payment overdue — selling stops on …" / "Check in before … or selling stops" (src/db/policy.ts). */
  licenseWarning: string | null;
  /** Non-blocking: "Not checked in for N h …" (docs/plans/pos-offline-unlimited.md A3). */
  offlineWarning: string | null;
  /** License lease diagnostics for the Check-in screen (src/license/). null until first computed. */
  license: { code: LicenseCode; state: 'OK' | 'OVERDUE' | null; validUntil: string | null; detail: string | null } | null;
  /** Real-time channel (src/sync/realtime.ts): true while the WebSocket is connected (its `state` arrived) — the
   * heartbeat / periodic bootstrap polling is paused meanwhile. */
  live: boolean;
  /** 'connected' | 'reconnecting' (wanted but down — polling meanwhile) | 'off' (not running — polling only). */
  realtime: 'connected' | 'reconnecting' | 'off';
  /** BIR reading ops (POST /pos/readings — X / Z / reprints): the Check-in screen's counts. `serverNotReady` = the
   * server answered 404 / 405 / 501 (not built yet): kept PENDING, retried hourly, never blocks anything. */
  readings: ReadingQueueStatus & { serverNotReady: boolean; nextTryAt: string | null };
}

// src/sync/syncEngine.ts → `export const syncEngine: SyncEngine` and `export const useSyncStatus` (zustand hook)
// Syncs every few seconds while online (NetInfo), heartbeats every ~60 s, refreshes bootstrap/catalog when the
// server's catalog_version changes, enforces the terminal's offline limits.
export interface SyncEngine {
  start(): void;
  stop(): void;
  /** `checkVersions` (the manual "Sync now" buttons): also re-check the catalog / display / approvers versions. */
  syncNow(opts?: { checkVersions?: boolean }): Promise<void>;
  refreshCatalog(force?: boolean): Promise<void>;
}

// ============================== P-A3: selling ==============================
// src/sale/cart.ts (zustand store `useCart`), src/sale/totals.ts (wraps @shared/material-issuance-pricing),
// src/screens/SellScreen.tsx, PaymentScreen.tsx, ReceiptScreen.tsx, components in src/components/sale/*,
// src/printer/printer.ts → `export const printer: ReceiptPrinter`.
export interface ReceiptPrinter {
  isAvailable(): Promise<boolean>;
  printText(lines: string[]): Promise<void>; // ESC/POS text lines; the on-screen receipt is always shown too
}

// ============================== P-A4: cashier auth, shell, other screens ==============================
// src/auth/cashierSession.ts → `export const cashierSession: CashierSessionStore` + `export const useCashier` (zustand)
export interface CashierState {
  userId: number;
  name: string;
  email: string;
  permissions: string[];
  mode: 'ONLINE' | 'OFFLINE_PIN'; // OFFLINE_PIN → no server token; cashier calls unavailable
  token: string | null;
}
export interface CashierSessionStore {
  current(): CashierState | null;
  tokenForApi(): string | null;
  loginOnline(email: string, password: string, mfaCode?: string): Promise<'OK' | 'MFA_REQUIRED'>;
  setOfflinePin(pin: string): Promise<void>; // after an online login
  unlockOffline(userId: number, pin: string): Promise<boolean>;
  logout(): void;
}
// App.tsx (navigation shell), src/screens/CashierLoginScreen.tsx, SalesTodayScreen.tsx, VoidDialog, RefundScreen.tsx,
// SyncStatusScreen.tsx, SettingsScreen.tsx.
