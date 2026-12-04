// The printed text of an X / Z reading and of a reprint — PURE. What this returns is EXACTLY what is printed, stored
// in the device journal (journal.printed_text) and sent as the op's `printed_text` (contract docs/claude/bir-readings.md).
// Layout follows BIR's sample Z-reading (RMO 24-2023 Annex D-2) as the web's reading print does: header, counters,
// beginning / ending numbers, Gross → Less Discount → Less Return → Less Void → Less VAT Adjustment → Net, VAT breakdown,
// payments, cash drawer, and (Z only) the accumulated sales.
import { BUSINESS_TIME_ZONE } from '@shared/business-day';

import type { PosReadingBody, PosZReadingPayload } from './readingContract';
import type { ReadingBodyDraft, ZBodyDraft } from './readings';

const dateTimeFmt = new Intl.DateTimeFormat('en-PH', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
export function manilaDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dateTimeFmt.format(d);
}

const peso = (s: string) => {
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  const [i, f] = Math.abs(n).toFixed(2).split('.');
  return `${n < 0 ? '-' : ''}${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`;
};
const dash = (v: string | null | undefined) => (v && v.trim() ? v : '—');

function center(s: string, w: number): string {
  if (s.length >= w) return s;
  const left = Math.floor((w - s.length) / 2);
  return ' '.repeat(left) + s;
}
/** "label ....... value" on one line; a too-long label wraps with the value right-aligned below. */
function row(label: string, value: string, w: number): string[] {
  const room = w - value.length - 1;
  if (label.length <= room) return [label + ' '.repeat(w - label.length - value.length) + value];
  return [label.slice(0, w), ' '.repeat(Math.max(w - value.length, 0)) + value];
}

export interface ReadingTextOptions {
  /** Printer width in characters (58 mm → 32, 80 mm → 48). */
  widthChars: number;
  /** payment_method_id → name (bootstrap / catalog payment methods). */
  methodName: (id: number) => string;
  terminalName?: string | null;
  /** Z: the approving manager's name (MANUAL), printed under "Approved by". */
  approverName?: string | null;
}

type AnyBody = ReadingBodyDraft | PosReadingBody;
const isZ = (b: AnyBody | ZBodyDraft | PosZReadingPayload): b is ZBodyDraft => typeof (b as ZBodyDraft).z_counter === 'number';

/** The lines of an X (no counter) or Z reading. */
export function readingTextLines(b: AnyBody | ZBodyDraft, opts: ReadingTextOptions): string[] {
  const w = Math.max(24, Math.floor(opts.widthChars));
  const out: string[] = [];
  const push = (...xs: string[]) => out.push(...xs);
  const rule = () => push('-'.repeat(w));
  const kv = (label: string, value: string) => push(...row(label, value, w));
  const money = (label: string, value: string) => kv(label, peso(value));
  const h = b.header;
  const z = isZ(b) ? b : null;

  if (h.business_name) push(center(h.business_name, w));
  if (h.branch_name) push(center(h.branch_name, w));
  push(center(`VAT REG TIN: ${dash(h.tin)}`, w));
  push(center(`MIN: ${dash(h.min)}`, w), center(`SN: ${dash(h.serial_number)}`, w));
  push(center(`PTU No.: ${dash(h.ptu_number)}`, w));
  if (h.ptu_issued_at) push(center(`Date Issued: ${h.ptu_issued_at}`, w));
  push('='.repeat(w), center(z ? 'Z - R E A D I N G' : 'X - R E A D I N G', w), '='.repeat(w));
  kv('Business date', b.business_date);
  kv('Printed', manilaDateTime(b.generated_at));
  if (opts.terminalName) kv('Terminal', opts.terminalName);
  if (z) {
    kv('Z counter', String(z.z_counter));
    kv('Reset counter', String(z.reset_counter));
    if (z.trigger === 'AUTO_MIDNIGHT') kv('Made', 'Automatic (day end)');
    else if (z.trigger === 'MANUAL') {
      kv('Made', 'Manual');
      if (opts.approverName) kv('Approved by', opts.approverName);
    }
  }
  rule();
  kv('Beg. Invoice No.', dash(b.beginning_invoice_number));
  kv('End. Invoice No.', dash(b.ending_invoice_number));
  kv('Beg. Return No.', dash(b.beginning_return_number));
  kv('End. Return No.', dash(b.ending_return_number));
  rule();
  const f = b.figures;
  money('Gross Amount', f.gross_sales);
  money('Less Discount', f.total_discount);
  const sub = (label: string, v: string) => {
    if (Number(v) !== 0) money(`  ${label}`, v);
  };
  sub('Senior Citizen', f.sc_discount);
  sub('PWD', f.pwd_discount);
  sub('NAAC', f.naac_discount);
  sub('Solo Parent', f.solo_parent_discount);
  sub('Medal of Valor', f.medal_of_valor_discount);
  sub('Item discount', f.item_discount);
  sub('Transaction discount', f.transaction_discount);
  money('Less Return', f.returns_amount);
  money('Less Void', f.voids_amount);
  money('Less VAT Adjustment', f.vat_adjustment);
  money('Net Amount', f.net_sales);
  rule();
  money('VATable Sales', f.vatable_sales);
  money('VAT Amount', f.vat_amount);
  money('VAT-Exempt Sales', f.vat_exempt_sales);
  money('Zero-Rated Sales', f.zero_rated_sales);
  rule();
  push('PAYMENTS');
  if (b.payments.length === 0) push('  (none)');
  for (const p of b.payments) money(`  ${opts.methodName(p.payment_method_id)} (${p.count})`, p.amount);
  if (Number(f.withholding_amount) !== 0) money('Withholding Tax', f.withholding_amount);
  money('Total Payments', f.payments_total);
  rule();
  kv('Sales', String(b.counts.sales));
  kv('Refunds', String(b.counts.refunds));
  kv('Voids', String(b.counts.voids));
  kv('Late entries', String(b.counts.late));
  if (b.cash_drawer.length > 0) {
    rule();
    push('CASH DRAWER');
    b.cash_drawer.forEach((d, i) => {
      push(`  #${i + 1} ${d.status === 'CLOSED' ? 'Closed' : 'Open'} · opened ${manilaDateTime(d.opened_at)}`);
      money('  Opening float', d.opening_float);
      money('  Cash sales', d.cash_sales);
      money('  Cash in', d.cash_in);
      money('  Cash out', d.cash_out);
      money('  Expected cash', d.expected_cash);
      if (d.counted_cash !== null) money('  Counted cash', d.counted_cash);
      if (d.variance !== null) money('  Over / Short', d.variance);
    });
  }
  if (z) {
    rule();
    money('Previous Accum. Sales', z.previous_grand_total);
    money('Sales for the Day', z.sales_for_the_day);
    money('Present Accum. Sales', z.new_grand_total);
  }
  push('='.repeat(w));
  return out;
}

/** A reprint of any journal document: the REPRINT mark + count + time, then the original text unchanged. */
export function reprintTextLines(originalText: string, printNo: number, printedAt: string, widthChars: number): string[] {
  const w = Math.max(24, Math.floor(widthChars));
  return ['='.repeat(w), center(`R E P R I N T  #${printNo}`, w), center(`Reprinted ${manilaDateTime(printedAt)}`, w), '='.repeat(w), ...originalText.split('\n')];
}
