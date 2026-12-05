// Invoice mode per terminal — order slips (owner 2026-12-05; server feature/pos-invoice-mode, GamotERP
// docs/claude/pos-android.md "Invoice mode (order slips)"; tablet notes docs/claude/order-slips.md). PURE — no React
// Native / Expo imports (scripts/order-slip-selftest.ts runs it).
//
// A terminal is BIR_INVOICE (default — today's behaviour) or ORDER_SLIP (not a BIR machine). The mode comes ONLY from the
// cached bootstrap `terminal.invoice_mode` (set in the admin portal; tenants see a read-only chip). In ORDER_SLIP mode a
// sale prints an "ORDER SLIP — NOT AN OFFICIAL INVOICE", numbered by the tablet's OWN slip counter (slip_ref
// "<terminal code>-000123"; the official OS-<branch>-000001 comes back from the server at sync), never touches the BIR
// invoice / return counters, and stays out of the device journal, X / Z and the automatic Z. A sale's kind is its OWN
// payload `document_type` (what was printed), never the terminal's current mode.
//
// The contract types below are additive fields not yet in `@pos-api/contract` / `@shared/receipt-layout` on the
// backend's main branch; when feature/pos-invoice-mode is merged there, import them from there and delete these copies
// (and the `applyOrderSlip` fallback — the shared assembleReceipt then fills `order_slip` itself).
import type { PosBootstrap, PosRefundRequest, SalePayload, SyncOpResult } from '@pos-api/contract';
import type { ReceiptData } from '@shared/receipt-layout';

export type PosInvoiceMode = 'BIR_INVOICE' | 'ORDER_SLIP';
export type PosDocumentType = 'BIR_INVOICE' | 'ORDER_SLIP';
export interface PosOrderSlipInfo {
  title: string;
  return_title: string;
  disclaimer: string;
  footer: string;
  series_prefix: string;
}

/** POST /pos/refunds with the invoice-mode fields: a slip sale is named by batch_id; slip_ref = the return slip's ref. */
export type PosRefundRequestWithSlip = Omit<PosRefundRequest, 'sale'> & {
  sale: { batch_id: number } | { invoice_number: string };
  slip_ref?: string | null;
};

/** PUT /pos/sales/:batch_id/bir-invoice-number answer. */
export interface PosSlipBirInvoiceResponse {
  batch_id: number;
  order_slip_number: string;
  bir_invoice_issued_number: string | null;
  bir_invoice_issued_at: string | null;
}

/** The sale payload with the invoice-mode fields (additive; absent = a BIR invoice). */
export type SalePayloadWithMode = SalePayload & { document_type?: PosDocumentType; slip_ref?: string | null };

// Identical to backend lib/receipt-layout.ts ORDER_SLIP_* (feature/pos-invoice-mode).
export const ORDER_SLIP_TITLE_LINE = 'ORDER SLIP';
export const ORDER_SLIP_RETURN_TITLE_LINE = 'ORDER SLIP — RETURN';
export const ORDER_SLIP_DISCLAIMER_LINE = 'NOT AN OFFICIAL INVOICE';
export const ORDER_SLIP_FOOTER_LINE = 'Your BIR invoice is issued separately. This slip is not valid for claiming input tax.';

/** The receipt data's order-slip block (shared receipt-layout `order_slip`). */
export interface OrderSlipBlock {
  disclaimer: string;
  footer: string;
  number: string | null;
  device_ref: string | null;
  bir_invoice_number: string | null;
}
export type SlipReceiptData = ReceiptData & { order_slip?: OrderSlipBlock | null };

/** The terminal's mode from the cached bootstrap — anything but 'ORDER_SLIP' (older server: absent) = BIR_INVOICE. */
export function invoiceModeOf(bootstrap: PosBootstrap | null | undefined): PosInvoiceMode {
  const t = bootstrap?.terminal as { invoice_mode?: unknown } | undefined;
  return t?.invoice_mode === 'ORDER_SLIP' ? 'ORDER_SLIP' : 'BIR_INVOICE';
}

export function orderSlipInfoOf(bootstrap: PosBootstrap | null | undefined): PosOrderSlipInfo | null {
  const raw = (bootstrap?.terminal as { order_slip?: unknown } | undefined)?.order_slip as Partial<PosOrderSlipInfo> | null | undefined;
  if (!raw || typeof raw !== 'object') return null;
  const s = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v : d);
  return {
    title: s(raw.title, ORDER_SLIP_TITLE_LINE),
    return_title: s(raw.return_title, ORDER_SLIP_RETURN_TITLE_LINE),
    disclaimer: s(raw.disclaimer, ORDER_SLIP_DISCLAIMER_LINE),
    footer: s(raw.footer, ORDER_SLIP_FOOTER_LINE),
    series_prefix: s(raw.series_prefix, ''),
  };
}

/** X / Z on an ORDER_SLIP terminal (the server refuses them too — 409). */
export const ORDER_SLIP_NO_READINGS = 'This terminal prints order slips — it has no X or Z readings.';

/** The read-only chip text. */
export function invoiceModeLabel(mode: PosInvoiceMode): string {
  return mode === 'ORDER_SLIP' ? 'Order slips' : 'BIR invoices';
}

/** Was this sale printed as an order slip (its own payload — never the terminal's mode now). */
export function isOrderSlipPayload(p: SalePayload | null | undefined): boolean {
  return (p as SalePayloadWithMode | null | undefined)?.document_type === 'ORDER_SLIP';
}

const SLIP_REF_MAX = 40;

/**
 * The tablet's printed slip reference: "<terminal code>-000123" (return "<code>-RT-000012"), ≤ 40 printable ASCII
 * characters (the code is trimmed of anything else and shortened so the number always fits).
 */
export function slipRef(terminalCode: string, seq: number, isReturn = false): string {
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`Invalid slip number ${seq}`);
  const num = `${isReturn ? 'RT-' : ''}${String(seq).padStart(6, '0')}`;
  const code = (terminalCode.replace(/[^\x21-\x7e]/g, '') || 'POS').slice(0, SLIP_REF_MAX - num.length - 1);
  return `${code}-${num}`;
}

/** The SALE op's invoice-mode fields: what was printed (a BIR invoice says so explicitly). */
export function documentFields(mode: PosInvoiceMode, ref: string | null): { document_type: PosDocumentType; slip_ref?: string } {
  if (mode === 'ORDER_SLIP') {
    if (!ref) throw new Error('An order slip needs its slip reference');
    return { document_type: 'ORDER_SLIP', slip_ref: ref };
  }
  return { document_type: 'BIR_INVOICE' };
}

/** The server's branch-series number of a synced slip (SyncOpResult.order_slip_number, additive). */
export function orderSlipNumberOf(result: SyncOpResult | null | undefined): string | null {
  const n = (result as { order_slip_number?: unknown } | null | undefined)?.order_slip_number;
  return typeof n === 'string' && n.trim() ? n : null;
}

/** What a sale's receipt shows as its number in lists: the server's slip no. once synced, else the tablet's ref. */
export function documentNumberOf(sale: { invoice_number: string; payload: SalePayload; sync_result: SyncOpResult | null }): string {
  if (!isOrderSlipPayload(sale.payload)) return sale.invoice_number;
  return orderSlipNumberOf(sale.sync_result) ?? (sale.payload as SalePayloadWithMode).slip_ref ?? sale.invoice_number;
}

/** A refund on this terminal now: a BIR invoice's return on an ORDER_SLIP terminal is refused (server 409). */
export const BIR_RETURN_ON_SLIP_TERMINAL =
  'This sale was a BIR invoice — its return must be made on a BIR-invoice terminal (this one prints order slips).';
export function refundModeProblem(salePayload: SalePayload, mode: PosInvoiceMode): string | null {
  return mode === 'ORDER_SLIP' && !isOrderSlipPayload(salePayload) ? BIR_RETURN_ON_SLIP_TERMINAL : null;
}

/** "BIR invoice no." typed for a slip: 1–40 characters after trimming; blank = clear (null). */
export function birInvoiceNumberInput(raw: string): { value: string | null } | { error: string } {
  const t = raw.trim();
  if (!t) return { value: null };
  if (t.length > 40) return { error: 'At most 40 characters.' };
  return { value: t };
}

export interface OrderSlipSource {
  number: string | null;
  deviceRef: string | null;
  birInvoiceNumber?: string | null;
}

const blank = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);

/**
 * The slip form of an assembled receipt. When the shared assembleReceipt already knows order slips (it returned an
 * `order_slip` key — feature/pos-invoice-mode merged), its result is used as is. Otherwise this mirrors that code:
 * slip titles, address-only heading (no TIN / MIN / SN), no provider / PTU block, no invoice number, not valid for input
 * tax, nothing BIR "missing".
 */
export function applyOrderSlip(data: ReceiptData, slip: OrderSlipSource | null, isReturn: boolean): SlipReceiptData {
  if (!slip) return data;
  if ('order_slip' in data && (data as SlipReceiptData).order_slip) return data as SlipReceiptData;
  const out: SlipReceiptData = {
    ...data,
    heading: { ...data.heading, fixed_lines: data.heading.fixed_lines.slice(0, 1) },
    title_line: (isReturn ? ORDER_SLIP_RETURN_TITLE_LINE : ORDER_SLIP_TITLE_LINE) as ReceiptData['title_line'],
    not_valid_for_input_tax: true,
    invoice_number: null,
    provider: {
      ...data.provider,
      name: null,
      address: null,
      tin: null,
      accreditation_no: null,
      accreditation_issued: null,
      accreditation_valid_until: null,
      ptu_no: null,
      ptu_issued: null,
      validity_note: null,
    },
    order_slip: {
      disclaimer: ORDER_SLIP_DISCLAIMER_LINE,
      footer: ORDER_SLIP_FOOTER_LINE,
      number: blank(slip.number),
      device_ref: blank(slip.deviceRef),
      bir_invoice_number: blank(slip.birInvoiceNumber ?? null),
    },
    missing_required: [],
  };
  return out;
}

/** The number shown big on the receipt screen / thank-you: the slip no. (or its tablet ref), else the invoice no. */
export function receiptNumberOf(data: ReceiptData): string {
  const s = orderSlipOf(data);
  return s ? (s.number ?? s.device_ref ?? '') : (data.invoice_number ?? '');
}

/** The order-slip block of receipt data (null = a BIR invoice). */
export function orderSlipOf(data: ReceiptData): OrderSlipBlock | null {
  return (data as SlipReceiptData).order_slip ?? null;
}
