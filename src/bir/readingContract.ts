// The reading sync contract (v1) — POST /pos/readings — EXACTLY as written in docs/claude/bir-readings.md "Reading sync
// contract (v1)". The server side (W1) isn't built yet, so these shapes are not in `@pos-api/contract`; when W1 adds them
// there, delete this file and import them from `@pos-api/contract` instead (never keep two copies). Field names are final
// unless the doc changes first. Pure types only.
import type { PosClockReport } from '@pos-api/contract';

export type PosReadingOpType = 'Z_READING' | 'X_READING' | 'REPRINT';
export type PosReadingEntryRole = 'SALE' | 'VOIDED_SALE' | 'REFUND' | 'LATE_VOID';

export interface PosReadingFigures {
  gross_sales: string;
  total_discount: string;
  vat_adjustment: string;
  sc_discount: string;
  pwd_discount: string;
  naac_discount: string;
  solo_parent_discount: string;
  medal_of_valor_discount: string;
  item_discount: string;
  transaction_discount: string;
  returns_amount: string;
  voids_amount: string;
  net_sales: string;
  vatable_sales: string;
  vat_amount: string;
  vat_exempt_sales: string;
  zero_rated_sales: string;
  payments_total: string;
  withholding_amount: string;
}

export interface PosReadingDrawer {
  session_client_uuid: string;
  status: 'OPEN' | 'CLOSED';
  opened_at: string;
  closed_at: string | null;
  opening_float: string;
  cash_sales: string;
  cash_in: string;
  cash_out: string;
  expected_cash: string;
  counted_cash: string | null;
  variance: string | null;
}

export interface PosReadingHeader {
  min: string | null;
  serial_number: string | null;
  ptu_number: string | null;
  ptu_issued_at: string | null;
  tin: string | null;
  business_name: string | null;
  branch_name: string | null;
}

export interface PosReadingBody {
  terminal_id: number;
  business_date: string;
  generated_at: string;
  clock?: PosClockReport | null;
  generated_by_user_id: number | null;
  header: PosReadingHeader;
  beginning_invoice_number: string | null;
  ending_invoice_number: string | null;
  beginning_return_number: string | null;
  ending_return_number: string | null;
  counts: { sales: number; refunds: number; voids: number; late: number };
  figures: PosReadingFigures;
  payments: { payment_method_id: number; count: number; amount: string }[];
  cash_drawer: PosReadingDrawer[];
  entries: { client_uuid: string; role: PosReadingEntryRole; sale_date: string }[];
  printed_text: string;
  journal: { seq: number; hash: string };
}

export interface PosZReadingPayload extends PosReadingBody {
  z_counter: number;
  reset_counter: 0;
  previous_grand_total: string;
  new_grand_total: string;
  sales_for_the_day: string;
  grand_total_basis: 'GROSS';
  // v1.1 (additive; absent = MANUAL): AUTO_MIDNIGHT = the tablet closed a past business day by itself (generated_by and
  // approved_by null); MANUAL = Print Z mid-day, approved by a manager / owner (approved_by_user_id).
  trigger?: 'AUTO_MIDNIGHT' | 'MANUAL';
  approved_by_user_id?: number | null;
}
export type PosXReadingPayload = PosReadingBody;

export type PosReprintDocument = 'RECEIPT' | 'X_READING' | 'Z_READING';
export interface PosReprintPayload {
  terminal_id: number;
  printed_at: string;
  printed_by_user_id: number | null;
  document: PosReprintDocument;
  ref_client_uuid: string;
  print_no: number;
  printed_text: string;
  journal: { seq: number; hash: string };
}

export type PosReadingPayload = PosZReadingPayload | PosXReadingPayload | PosReprintPayload;

export interface PosReadingOp {
  client_uuid: string;
  type: PosReadingOpType;
  created_at: string;
  payload: PosReadingPayload;
  signature: string;
}

export interface PosReadingsRequest {
  ops: PosReadingOp[];
}

export type PosReadingExceptionKind =
  | 'READING_MISMATCH'
  | 'Z_COUNTER_GAP'
  | 'GRAND_TOTAL_CHAIN'
  | 'SERVER_Z_EXISTS'
  | 'UNKNOWN_ENTRY'
  | 'OTHER';

export interface PosReadingResult {
  client_uuid: string;
  status: 'RECORDED' | 'DUPLICATE' | 'REJECTED';
  id: number | null;
  exceptions: { kind: PosReadingExceptionKind; message: string }[];
  error: string | null;
}

export interface PosReadingsResponse {
  results: PosReadingResult[];
  server_time: string;
}

/** Bootstrap `terminal.bir.last_z` (additive; not in the shared contract yet) — the terminal's latest stored Z. */
export interface PosLastZ {
  z_counter: number;
  business_date: string;
  new_grand_total: string;
}

/** Reads `terminal.bir.last_z` leniently (absent / malformed → null — an older server). */
export function lastZOf(bootstrap: unknown): PosLastZ | null {
  const t = (bootstrap as { terminal?: { bir?: { last_z?: unknown } } } | null | undefined)?.terminal;
  const z = t?.bir?.last_z as Partial<PosLastZ> | null | undefined;
  if (!z || typeof z !== 'object') return null;
  if (typeof z.z_counter !== 'number' || !Number.isInteger(z.z_counter) || z.z_counter < 0) return null;
  if (typeof z.business_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(z.business_date)) return null;
  const gt = typeof z.new_grand_total === 'string' ? z.new_grand_total : typeof z.new_grand_total === 'number' ? String(z.new_grand_total) : null;
  if (gt === null || !Number.isFinite(Number(gt))) return null;
  return { z_counter: z.z_counter, business_date: z.business_date, new_grand_total: gt };
}
