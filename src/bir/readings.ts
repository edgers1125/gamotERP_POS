// X / Z readings computed on the tablet from its OWN data (docs/plans/pos-offline-unlimited.md §B4; contract
// docs/claude/bir-readings.md) — PURE (no React Native / Expo / DB), so scripts/readings-selftest.ts checks it.
//
// Mirrors GamotERP backend/src/lib/bir-readings.ts `computeReading` (THE server rule) — keep them in step:
//  * Membership, not a time window: every sale / refund is reported once (z_reading_entries on the device). A Z of day D
//    takes every not-yet-reported sale sold before the end of D, plus every not-yet-reported void of an already reported
//    sale (LATE_VOID); anything from before D is a late entry. The FIRST Z (no previous Z anywhere — device or bootstrap
//    `terminal.bir.last_z`) folds everything before D into the opening grand total (roles OPENING / OPENING_VOIDED, kept
//    on the device, never sent).
//  * Figures from the sale's STORED payload, priced by the shared pricing code exactly as its receipt was
//    (src/sale/totals.ts computePayloadTotals → @shared/material-issuance-pricing) — never re-priced from the catalog.
//    gross = Σ (amount + VAT) of SALE entries + Σ grand total of VOIDED_SALE entries; less SC / PWD / NAAC / Solo Parent /
//    Medal of Valor (per line card), item and transaction discounts (SALE only), returns (Σ refunded grand totals) and voids
//    (VOIDED_SALE + LATE_VOID grand totals) = net. VAT breakdown, payments and withholding over SALE + REFUND − LATE_VOID.
//  * Accumulated sales (grand total, basis GROSS): previous Z's new_grand_total (or the opening gross for the first Z) +
//    the day's gross — never reduced, so it never goes backward.
//  * Money in whole centavos (integers) here; strings "123.45" only in the payload.
//
// Sales the server REJECTED are not on the server, so they are left out (like the drawer's tally); a REJECTED void
// leaves its sale unvoided. A refund of a sale rung up on ANOTHER device has no figures here: it is counted, and the
// reading carries a warning (the server's re-computation will differ — READING_MISMATCH).
import type { SalePayload } from '@pos-api/contract';
import { businessDate, endOfBusinessDay, startOfBusinessDay } from '@shared/business-day';
import { STATUTORY_TYPES, type StatutoryType } from '@shared/statutory-rules';

import { computePayloadTotals, payloadStatutoryLines } from '../sale/totals';
import type {
  PosReadingBody,
  PosReadingDrawer,
  PosReadingEntryRole,
  PosReadingFigures,
  PosReadingHeader,
  PosXReadingPayload,
  PosZReadingPayload,
} from './readingContract';

// ---- money -------------------------------------------------------------------------------------------------------

/** "123.45" → 12345 centavos (junk → 0). */
export function toCentsText(s: string | null | undefined): number {
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}
const c2 = (n: number) => Math.round(n * 100);
/** 12345 → "123.45", −5 → "-0.05" (exact: integer arithmetic only). */
export function centsText(c: number): string {
  const v = Math.round(c);
  const abs = Math.abs(v);
  const frac = String(abs % 100).padStart(2, '0');
  return `${v < 0 ? '-' : ''}${Math.floor(abs / 100)}.${frac}`;
}

// ---- one sale's figures ----------------------------------------------------------------------------------------------

/** A sale's figures as the server stores them (per batch aggregates of `bir-readings.ts` batchSelect), in centavos. */
export interface SaleFigures {
  /** Σ before-VAT line amount (saleLineAmountSql twin). */
  amount: number;
  /** Σ item discounts. */
  item: number;
  /** Σ statutory discounts per line card type. */
  stat: Record<StatutoryType, number>;
  /** Σ taxable bases. */
  base: number;
  vat: number;
  /** Σ taxable bases of VAT-charged lines (vatable, not a VAT-exempt statutory line). */
  vatableBase: number;
  /** Σ line totals (= the grand total). */
  grandTotal: number;
  /** EWT + VAT withheld by the buyer ("Bill to company"). */
  withholding: number;
  payments: { payment_method_id: number; amount: number }[];
  /** The payload's own totals.grand_total differs from the recomputation (would be TOTALS_MISMATCH) — informational. */
  totalsMismatch: boolean;
}

export type ItemFlags = (skuId: number) => { isVatable: boolean; scPwdEligible: boolean; soloParentEligible?: boolean };

const zeroStat = (): Record<StatutoryType, number> => ({ SENIOR: 0, PWD: 0, NAAC: 0, SOLO_PARENT: 0, MEDAL_OF_VALOR: 0 });

/** The sale's figures from its signed payload + the item flags it was sold with (receipt snapshot, else catalog). */
export function saleFiguresOf(payload: SalePayload, flags: ItemFlags): SaleFigures {
  const t = computePayloadTotals(payload, flags);
  const cards = payloadStatutoryLines(payload, flags);
  const inclusive = t.pricesIncludeVat;
  const f: SaleFigures = {
    amount: 0,
    item: 0,
    stat: zeroStat(),
    base: 0,
    vat: 0,
    vatableBase: 0,
    grandTotal: 0,
    withholding: 0,
    payments: [],
    totalsMismatch: false,
  };
  t.lines.forEach((l, idx) => {
    const item = c2(t.itemDiscountAmounts[idx] ?? 0);
    const stat = c2(l.statutoryDiscountAmount);
    const base = c2(l.taxableBase);
    const vat = c2(l.vatAmount);
    // saleLineAmountSql (backend lib/sale-line-amount-sql.ts): the BEFORE-VAT gross of the line.
    let amount: number;
    if (!inclusive) amount = c2(l.quantity * l.unitPrice);
    else if (l.isStatutory) amount = base + stat + item;
    else if (l.isVatable) amount = c2(l.quantity * l.shownUnitPrice) - vat;
    else amount = c2(l.quantity * l.unitPrice);
    f.amount += amount;
    f.item += item;
    f.base += base;
    f.vat += vat;
    f.grandTotal += c2(l.lineTotal);
    if (l.isVatable && (!l.isStatutory || !l.statutoryVatExempt)) f.vatableBase += base;
    if (stat !== 0) {
      // The line's own card type; a statutory line with no resolvable card counts as Senior (the server's fallback).
      const type = cards[idx]?.type ?? 'SENIOR';
      f.stat[type] += stat;
    }
  });
  if (payload.withholding) f.withholding = toCentsText(payload.withholding.ewt_amount) + toCentsText(payload.withholding.vat_amount);
  for (const p of payload.payments ?? []) f.payments.push({ payment_method_id: p.payment_method_id, amount: toCentsText(p.amount) });
  f.totalsMismatch = toCentsText(payload.totals?.grand_total) !== f.grandTotal;
  return f;
}

// ---- inputs ----------------------------------------------------------------------------------------------------------

/** How a document was reported on an earlier Z of this device (z_reading_entries), null = not yet. */
export type LocalEntryRole = PosReadingEntryRole | 'OPENING' | 'OPENING_VOIDED';

export interface ReadingSale {
  client_uuid: string;
  invoice_number: string;
  sold_at: string;
  /** The void's time — null when not voided or its void was REJECTED by the server. */
  voided_at: string | null;
  /** First-report role on an earlier Z (SALE / VOIDED_SALE / OPENING / OPENING_VOIDED), null = not yet reported. */
  reported_as: LocalEntryRole | null;
  /** Its void was already reported (VOIDED_SALE / LATE_VOID / OPENING_VOIDED). */
  void_reported: boolean;
  figures: SaleFigures;
}

export interface ReadingRefund {
  client_uuid: string;
  return_number: string | null;
  refunded_at: string;
  reported: boolean;
  /** The refunded sale's figures (positive, as sold) — null when it was rung up on another device. */
  sale: SaleFigures | null;
}

export interface ReadingDrawerInput {
  session_client_uuid: string;
  status: 'OPEN' | 'CLOSED';
  opened_at: string;
  closed_at: string | null;
  opening_float: string;
  expected_cash: string | null;
  counted_cash: string | null;
  /** The drawer tally (src/drawer/cashDrawer.ts drawerTally, pesos) up to `drawerTallyUntil`. */
  tally: { cashSales: number; cashIn: number; cashOut: number; expected: number };
}

export interface PreviousZ {
  z_counter: number;
  business_date: string;
  new_grand_total: string;
}

export interface ReadingInput {
  day: string;
  now: Date;
  /** The latest Z of the terminal: the device's own, or bootstrap `terminal.bir.last_z` when that one is newer. */
  previousZ: PreviousZ | null;
  /** Every document of a business day up to this date counts as already reported by a SERVER Z: max(the floor stored
   * on the device by earlier Z's, bootstrap last_z's date when that Z is the previous one) — `resolvePreviousZ`.
   * null = no server Z ever applied. */
  serverReportedThrough: string | null;
  /** Local sales / refunds of OTHER device_ids (an earlier enrollment of this tablet) — never on a reading, so a FIRST
   * Z (no Z anywhere) is refused while there are any (`zReadingProblem`). Missing = 0. */
  otherDeviceDocuments?: number;
  /** Candidate sales: at least every sale not yet first-reported, and every reported sale whose void isn't reported. */
  sales: ReadingSale[];
  /** Candidate refunds (not yet reported). */
  refunds: ReadingRefund[];
  /** Drawer sessions of the terminal (any; filtered to the day here). */
  drawers: ReadingDrawerInput[];
}

/** The instant a drawer session is tallied up to on the reading of `day`: min(closed_at ?? now, end of the day). */
export function drawerTallyUntil(s: { closed_at: string | null }, day: string, now: Date): string {
  const cutoff = endOfBusinessDay(day).getTime();
  const end = s.closed_at ? new Date(s.closed_at).getTime() : now.getTime();
  return new Date(Math.min(end, cutoff)).toISOString();
}

/** Does the drawer session overlap the business day (opened before its end, not closed before its start)? */
export function drawerOverlapsDay(s: { opened_at: string; closed_at: string | null }, day: string): boolean {
  const start = startOfBusinessDay(day).getTime();
  const cutoff = endOfBusinessDay(day).getTime();
  return new Date(s.opened_at).getTime() < cutoff && (s.closed_at === null || new Date(s.closed_at).getTime() > start);
}

// ---- the computation -------------------------------------------------------------------------------------------------

export type FigureKey = Exclude<keyof PosReadingFigures, 'total_discount' | 'vat_adjustment'>;

export interface LateEntry {
  client_uuid: string;
  number: string | null;
  role: PosReadingEntryRole;
  sale_date: string;
  /** The document's grand total in centavos (a refund's negative). */
  amount: number;
}

export interface ComputedReading {
  businessDate: string;
  isFirst: boolean;
  /** The next Z's counter (previous + 1). */
  zCounter: number;
  previousZ: PreviousZ | null;
  /** `ReadingInput.otherDeviceDocuments` (0 when not given). */
  otherDeviceDocuments: number;
  /** What the payload sends (SALE / VOIDED_SALE / REFUND / LATE_VOID). */
  entries: { client_uuid: string; role: PosReadingEntryRole; sale_date: string }[];
  /** What a Z stores on the device (the above + OPENING / OPENING_VOIDED of the first Z). */
  localEntries: { client_uuid: string; role: LocalEntryRole; sale_date: string }[];
  openingCount: number;
  openingGross: number;
  /** Earlier business days after the last Z that still have unreported sales (a Z must close them first). */
  openDaysBefore: string[];
  beginningInvoice: string | null;
  endingInvoice: string | null;
  beginningReturn: string | null;
  endingReturn: string | null;
  counts: { sales: number; refunds: number; voids: number; late: number };
  figures: Record<FigureKey, number>;
  payments: { payment_method_id: number; count: number; amount: number }[];
  cashDrawer: PosReadingDrawer[];
  lateEntries: LateEntry[];
  previousGrandTotal: number;
  newGrandTotal: number;
  /** Non-blocking notes (a refund without figures, a sale whose stored totals differ, identity breaks). */
  warnings: string[];
}

const timeOf = (iso: string) => new Date(iso).getTime();
const dayOf = (iso: string) => businessDate(new Date(iso));

function seqOf(n: string): number {
  const m = /(\d+)$/.exec(n);
  return m ? Number(m[1]) : Number.NaN;
}
function numberRange(numbers: (string | null)[]): { first: string | null; last: string | null } {
  const list = numbers.filter((n): n is string => !!n).sort((a, b) => seqOf(a) - seqOf(b) || a.localeCompare(b));
  return { first: list[0] ?? null, last: list[list.length - 1] ?? null };
}

const FIRST_REPORT_ROLES: LocalEntryRole[] = ['SALE', 'VOIDED_SALE', 'OPENING', 'OPENING_VOIDED'];

/** THE device reading of `input.day` (X, Z preview and Z alike). */
export function computeReading(input: ReadingInput): ComputedReading {
  const { day, previousZ } = input;
  const start = startOfBusinessDay(day).getTime();
  const cutoff = endOfBusinessDay(day).getTime();
  const isFirst = previousZ === null;
  const srt = input.serverReportedThrough;

  const firstReported = (s: ReadingSale) =>
    (s.reported_as !== null && FIRST_REPORT_ROLES.includes(s.reported_as)) || (srt !== null && dayOf(s.sold_at) <= srt);
  const voidReported = (s: ReadingSale) => s.void_reported || (srt !== null && s.voided_at !== null && dayOf(s.voided_at) <= srt);
  const refundReported = (r: ReadingRefund) => r.reported || (srt !== null && dayOf(r.refunded_at) <= srt);

  const f: Record<FigureKey, number> = {
    gross_sales: 0,
    sc_discount: 0,
    pwd_discount: 0,
    naac_discount: 0,
    solo_parent_discount: 0,
    medal_of_valor_discount: 0,
    item_discount: 0,
    transaction_discount: 0,
    returns_amount: 0,
    voids_amount: 0,
    net_sales: 0,
    vatable_sales: 0,
    vat_amount: 0,
    vat_exempt_sales: 0,
    zero_rated_sales: 0,
    payments_total: 0,
    withholding_amount: 0,
  };
  const counts = { sales: 0, refunds: 0, voids: 0, late: 0 };
  const entries: ComputedReading['entries'] = [];
  const localEntries: ComputedReading['localEntries'] = [];
  const lateEntries: LateEntry[] = [];
  const warnings: string[] = [];
  const openDays = new Set<string>();
  let netFromTotals = 0;
  const daySales: string[] = [];
  const dayReturns: (string | null)[] = [];
  // Payments per method: count = documents paid with it; sign +1 SALE / REFUND (refund amounts already negative), −1 LATE_VOID.
  const byMethod = new Map<number, { count: number; amount: number }>();
  const addPayments = (payments: { payment_method_id: number; amount: number }[], sign: 1 | -1) => {
    const seen = new Set<number>();
    for (const p of payments) {
      const row = byMethod.get(p.payment_method_id) ?? { count: 0, amount: 0 };
      if (!seen.has(p.payment_method_id)) row.count += 1;
      seen.add(p.payment_method_id);
      row.amount += p.amount * sign;
      byMethod.set(p.payment_method_id, row);
    }
  };
  const addVat = (d: SaleFigures, sign: 1 | -1) => {
    f.vatable_sales += d.vatableBase * sign;
    f.vat_amount += d.vat * sign;
    f.vat_exempt_sales += (d.base - d.vatableBase) * sign;
  };
  const checkSale = (s: { invoice_number: string; figures: SaleFigures }) => {
    if (s.figures.totalsMismatch) warnings.push(`${s.invoice_number}: its stored total differs from its lines (reported from its lines).`);
  };

  // First Z: everything before the day is history — the opening accumulated sales (a sale: amount + VAT; a voided sale:
  // its grand total; a refund: nothing).
  let openingCount = 0;
  let openingGross = 0;
  if (isFirst) {
    for (const s of input.sales) {
      if (firstReported(s) || timeOf(s.sold_at) >= start) continue;
      openingCount++;
      openingGross += s.voided_at !== null ? s.figures.grandTotal : s.figures.amount + s.figures.vat;
      localEntries.push({ client_uuid: s.client_uuid, role: s.voided_at !== null ? 'OPENING_VOIDED' : 'OPENING', sale_date: dayOf(s.sold_at) });
    }
    for (const r of input.refunds) {
      if (refundReported(r) || timeOf(r.refunded_at) >= start) continue;
      openingCount++;
      localEntries.push({ client_uuid: r.client_uuid, role: 'OPENING', sale_date: dayOf(r.refunded_at) });
    }
  }

  type Doc =
    | { kind: 'SALE'; at: number; s: ReadingSale }
    | { kind: 'REFUND'; at: number; r: ReadingRefund };
  const docs: Doc[] = [];
  for (const s of input.sales) {
    if (firstReported(s)) continue;
    const at = timeOf(s.sold_at);
    if (at >= cutoff || (isFirst && at < start)) continue;
    docs.push({ kind: 'SALE', at, s });
  }
  for (const r of input.refunds) {
    if (refundReported(r)) continue;
    const at = timeOf(r.refunded_at);
    if (at >= cutoff || (isFirst && at < start)) continue;
    docs.push({ kind: 'REFUND', at, r });
  }
  docs.sort((a, b) => a.at - b.at);

  for (const d of docs) {
    const saleDate = businessDate(new Date(d.at));
    let role: PosReadingEntryRole;
    let uuid: string;
    let number: string | null;
    let gt: number;
    if (d.kind === 'SALE') {
      const s = d.s;
      const fig = s.figures;
      checkSale(s);
      uuid = s.client_uuid;
      number = s.invoice_number;
      gt = fig.grandTotal;
      role = s.voided_at !== null ? 'VOIDED_SALE' : 'SALE';
      if (role === 'SALE') {
        f.gross_sales += fig.amount + fig.vat;
        f.sc_discount += fig.stat.SENIOR;
        f.pwd_discount += fig.stat.PWD;
        f.naac_discount += fig.stat.NAAC;
        f.solo_parent_discount += fig.stat.SOLO_PARENT;
        f.medal_of_valor_discount += fig.stat.MEDAL_OF_VALOR;
        f.item_discount += fig.item;
        const statAll = STATUTORY_TYPES.reduce((a, t) => a + fig.stat[t], 0);
        f.transaction_discount += fig.amount - fig.item - statAll - fig.base;
        addVat(fig, 1);
        netFromTotals += fig.grandTotal;
        addPayments(fig.payments, 1);
        f.withholding_amount += fig.withholding;
        counts.sales += 1;
      } else {
        // Enters gross at its grand total and leaves again as a void — its discounts, VAT and payments aren't reported.
        f.gross_sales += fig.grandTotal;
        f.voids_amount += fig.grandTotal;
        counts.voids += 1;
      }
    } else {
      const r = d.r;
      uuid = r.client_uuid;
      number = r.return_number;
      role = 'REFUND';
      counts.refunds += 1;
      if (r.sale) {
        const fig = r.sale;
        gt = -fig.grandTotal;
        f.returns_amount += fig.grandTotal;
        addVat(fig, -1);
        netFromTotals -= fig.grandTotal;
        // The refund's own payment lines = the server's rule (lib/record-sale.ts refund: the sale's tender lines, same
        // methods, each its share negated — a POS refund is always the WHOLE sale, so each line negated in full); counted
        // once per method per document, like the server's per-batch grouping in bir-readings.ts computeReading.
        addPayments(
          fig.payments.map((p) => ({ payment_method_id: p.payment_method_id, amount: -p.amount })),
          1,
        );
        f.withholding_amount -= fig.withholding;
      } else {
        gt = 0;
        warnings.push(`Refund ${r.return_number ?? r.client_uuid}: the refunded sale was rung up on another device — its amounts are not on this tablet.`);
      }
    }
    entries.push({ client_uuid: uuid, role, sale_date: saleDate });
    localEntries.push({ client_uuid: uuid, role, sale_date: saleDate });
    if (saleDate < day) {
      counts.late += 1;
      if (previousZ && saleDate > previousZ.business_date) openDays.add(saleDate);
      lateEntries.push({ client_uuid: uuid, number, role, sale_date: saleDate, amount: gt });
    } else if (role === 'REFUND') {
      dayReturns.push(number);
    } else {
      daySales.push(number!);
    }
  }

  // Late voids (never on a first Z): reported earlier as SALE / OPENING, voided before the end of the day, the void
  // not reported yet — taken back out of net, VAT, payments and withholding.
  if (!isFirst) {
    const lateVoids = input.sales
      .filter(
        (s) =>
          s.voided_at !== null &&
          timeOf(s.voided_at) < cutoff &&
          (s.reported_as === 'SALE' || s.reported_as === 'OPENING' || (srt !== null && dayOf(s.sold_at) <= srt)) &&
          !voidReported(s),
      )
      .sort((a, b) => timeOf(a.sold_at) - timeOf(b.sold_at));
    for (const s of lateVoids) {
      const fig = s.figures;
      const saleDate = dayOf(s.sold_at);
      entries.push({ client_uuid: s.client_uuid, role: 'LATE_VOID', sale_date: saleDate });
      localEntries.push({ client_uuid: s.client_uuid, role: 'LATE_VOID', sale_date: saleDate });
      f.voids_amount += fig.grandTotal;
      addVat(fig, -1);
      netFromTotals -= fig.grandTotal;
      addPayments(fig.payments, -1);
      f.withholding_amount -= fig.withholding;
      counts.voids += 1;
      counts.late += 1;
      lateEntries.push({ client_uuid: s.client_uuid, number: s.invoice_number, role: 'LATE_VOID', sale_date: saleDate, amount: fig.grandTotal });
    }
  }

  const statutoryTotal = f.sc_discount + f.pwd_discount + f.naac_discount + f.solo_parent_discount + f.medal_of_valor_discount;
  f.net_sales = f.gross_sales - statutoryTotal - f.item_discount - f.transaction_discount - f.returns_amount - f.voids_amount;
  if (f.net_sales !== netFromTotals) warnings.push(`gross − deductions (${centsText(f.net_sales)}) ≠ Σ grand totals (${centsText(netFromTotals)})`);
  const vatTotal = f.vatable_sales + f.vat_amount + f.vat_exempt_sales + f.zero_rated_sales;
  if (vatTotal !== f.net_sales) warnings.push(`VATable + VAT + VAT-exempt + zero-rated (${centsText(vatTotal)}) ≠ net sales (${centsText(f.net_sales)})`);

  const payments = [...byMethod.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, row]) => {
      f.payments_total += row.amount;
      return { payment_method_id: id, count: row.count, amount: row.amount };
    });

  const cashDrawer: PosReadingDrawer[] = input.drawers
    .filter((s) => drawerOverlapsDay(s, day))
    .sort((a, b) => timeOf(a.opened_at) - timeOf(b.opened_at) || a.session_client_uuid.localeCompare(b.session_client_uuid))
    .map((s) => {
      const closedInDay = s.status === 'CLOSED' && s.closed_at !== null && timeOf(s.closed_at) <= cutoff;
      const expected = closedInDay && s.expected_cash !== null ? toCentsText(s.expected_cash) : c2(s.tally.expected);
      const counted = closedInDay && s.counted_cash !== null ? toCentsText(s.counted_cash) : null;
      return {
        session_client_uuid: s.session_client_uuid,
        status: closedInDay ? 'CLOSED' : 'OPEN',
        opened_at: s.opened_at,
        closed_at: closedInDay ? s.closed_at : null,
        opening_float: centsText(toCentsText(s.opening_float)),
        cash_sales: centsText(c2(s.tally.cashSales)),
        cash_in: centsText(c2(s.tally.cashIn)),
        cash_out: centsText(c2(s.tally.cashOut)),
        expected_cash: centsText(expected),
        counted_cash: counted !== null ? centsText(counted) : null,
        variance: counted !== null ? centsText(counted - expected) : null,
      };
    });

  const sales = numberRange(daySales);
  const returns = numberRange(dayReturns);
  const previousGrandTotal = previousZ ? toCentsText(previousZ.new_grand_total) : openingGross;
  return {
    businessDate: day,
    isFirst,
    zCounter: (previousZ?.z_counter ?? 0) + 1,
    previousZ,
    otherDeviceDocuments: input.otherDeviceDocuments ?? 0,
    entries,
    localEntries,
    openingCount,
    openingGross,
    openDaysBefore: [...openDays].sort(),
    beginningInvoice: sales.first,
    endingInvoice: sales.last,
    beginningReturn: returns.first,
    endingReturn: returns.last,
    counts,
    figures: f,
    payments,
    cashDrawer,
    lateEntries,
    previousGrandTotal,
    newGrandTotal: previousGrandTotal + f.gross_sales,
    warnings,
  };
}

/** The payload's figures block (strings; total_discount and vat_adjustment derived as on the server). */
export function figuresPayload(f: Record<FigureKey, number>): PosReadingFigures {
  const total = f.sc_discount + f.pwd_discount + f.naac_discount + f.solo_parent_discount + f.medal_of_valor_discount + f.item_discount + f.transaction_discount;
  return {
    gross_sales: centsText(f.gross_sales),
    total_discount: centsText(total),
    vat_adjustment: '0.00',
    sc_discount: centsText(f.sc_discount),
    pwd_discount: centsText(f.pwd_discount),
    naac_discount: centsText(f.naac_discount),
    solo_parent_discount: centsText(f.solo_parent_discount),
    medal_of_valor_discount: centsText(f.medal_of_valor_discount),
    item_discount: centsText(f.item_discount),
    transaction_discount: centsText(f.transaction_discount),
    returns_amount: centsText(f.returns_amount),
    voids_amount: centsText(f.voids_amount),
    net_sales: centsText(f.net_sales),
    vatable_sales: centsText(f.vatable_sales),
    vat_amount: centsText(f.vat_amount),
    vat_exempt_sales: centsText(f.vat_exempt_sales),
    zero_rated_sales: centsText(f.zero_rated_sales),
    payments_total: centsText(f.payments_total),
    withholding_amount: centsText(f.withholding_amount),
  };
}

/** A reading's body before it is printed and journaled (no printed_text / journal yet). */
export type ReadingBodyDraft = Omit<PosReadingBody, 'printed_text' | 'journal'>;
export type ZBodyDraft = Omit<PosZReadingPayload, 'printed_text' | 'journal'>;

export function readingBodyDraft(
  c: ComputedReading,
  meta: { terminalId: number; generatedAt: string; clock?: PosReadingBody['clock']; userId: number | null; header: PosReadingHeader },
): ReadingBodyDraft {
  return {
    terminal_id: meta.terminalId,
    business_date: c.businessDate,
    generated_at: meta.generatedAt,
    ...(meta.clock !== undefined ? { clock: meta.clock } : {}),
    generated_by_user_id: meta.userId,
    header: meta.header,
    beginning_invoice_number: c.beginningInvoice,
    ending_invoice_number: c.endingInvoice,
    beginning_return_number: c.beginningReturn,
    ending_return_number: c.endingReturn,
    counts: { ...c.counts },
    figures: figuresPayload(c.figures),
    payments: c.payments.map((p) => ({ payment_method_id: p.payment_method_id, count: p.count, amount: centsText(p.amount) })),
    cash_drawer: c.cashDrawer,
    entries: c.entries,
  };
}

/** How a Z was made (contract v1.1): AUTO_MIDNIGHT = the tablet closed a past business day by itself; MANUAL = a person
 * pressed Print Z with a manager's / owner's approval. */
export type ZTrigger = 'AUTO_MIDNIGHT' | 'MANUAL';

export function zBodyDraft(
  c: ComputedReading,
  body: ReadingBodyDraft,
  made: { trigger: ZTrigger; approvedByUserId: number | null } = { trigger: 'MANUAL', approvedByUserId: null },
): ZBodyDraft {
  const auto = made.trigger === 'AUTO_MIDNIGHT';
  return {
    ...body,
    // An automatic Z is made by nobody.
    generated_by_user_id: auto ? null : body.generated_by_user_id,
    z_counter: c.zCounter,
    reset_counter: 0,
    previous_grand_total: centsText(c.previousGrandTotal),
    new_grand_total: centsText(c.newGrandTotal),
    sales_for_the_day: centsText(c.newGrandTotal - c.previousGrandTotal),
    grand_total_basis: 'GROSS',
    trigger: made.trigger,
    approved_by_user_id: auto ? null : made.approvedByUserId,
  };
}

export type { PosXReadingPayload, PosZReadingPayload };

// ---- rules around the Z ----------------------------------------------------------------------------------------------

/** Why a Z for `day` can't be printed now, or null. `today` = the Manila business date of the corrected clock. */
export function zReadingProblem(
  c: Pick<ComputedReading, 'businessDate' | 'previousZ' | 'openDaysBefore' | 'isFirst' | 'otherDeviceDocuments'>,
  today: string,
): string | null {
  const day = c.businessDate;
  if (day > today) return `Business day ${day} hasn't started yet.`;
  // First Z with documents of an earlier enrollment on the tablet: they aren't in this device's opening grand total, so
  // it would start below the server's. Only the server's last Z (bootstrap last_z → not a first Z) can continue it.
  if (c.isFirst && c.otherDeviceDocuments > 0) {
    return `This tablet holds ${c.otherDeviceDocuments} document(s) from an earlier enrollment, so its first Z-reading can't start the grand total by itself. Check in online so the server's last Z-reading for this terminal is loaded, then try again.`;
  }
  const p = c.previousZ;
  if (p && day === p.business_date) return `Business day ${day} is already closed by Z-reading #${p.z_counter}.`;
  if (p && day < p.business_date) return `A later business day (${p.business_date}, Z-reading #${p.z_counter}) is already closed — ${day} can't get a Z-reading now; its sales are reported as late entries on the next one.`;
  if (c.openDaysBefore.length > 0) return `Print the Z-reading of ${c.openDaysBefore[0]} first — it still has sales that no Z-reading reported.`;
  return null;
}

/**
 * Selling after a Z (owner decision 2026-12-05): only a MANUAL Z (Print Z mid-day, manager-approved) of the sale's day
 * — or a server Z of that day (bootstrap last_z: a person closed it on the web) — stops selling, for the rest of that
 * Manila day; the till sells again at midnight. An AUTO_MIDNIGHT Z only ever closes a PAST day, so it never blocks
 * (it isn't part of `zClosedThrough` — `zClosedThroughOf`). Voids are NOT refused (CLAUDE.md rule 6): one made after
 * its day's Z is reported as a LATE_VOID on the next Z.
 */
export function zClosedReason(zClosedThrough: string | null | undefined, saleDay: string): string | null {
  if (!zClosedThrough || saleDay > zClosedThrough) return null;
  return `Business day ${saleDay} is closed by a Z-reading. Selling resumes at midnight.`;
}

/** The last business day on which selling is refused: the latest MANUAL device Z (absent trigger = MANUAL — Zs made
 * before v1.1) or the server's last Z date, whichever is later. AUTO_MIDNIGHT Zs never count. */
export function zClosedThroughOf(deviceZs: { business_date: string; trigger?: ZTrigger | null }[], serverLastZDate: string | null): string | null {
  let out: string | null = serverLastZDate;
  for (const z of deviceZs) if (z.trigger !== 'AUTO_MIDNIGHT') out = maxDay(out, z.business_date);
  return out;
}

/** The confirm text of a manual Z (owner wording, 2026-12-05). */
export function manualZConfirmText(day: string): string {
  return `This closes ${day}. Selling stops for the rest of the day and resumes at midnight.`;
}

// ---- the automatic Z (owner decision 2026-12-05; server twin: backend lib/bir-auto-z.ts) ----------------------------

/** The Manila business day after `day`. */
export function nextBusinessDay(day: string): string {
  return businessDate(endOfBusinessDay(day));
}

/** At most this many days are closed per run (server MAX_DAYS_PER_RUN). */
export const AUTO_Z_MAX_DAYS_PER_RUN = 31;

type ActivitySale = Pick<ReadingSale, 'sold_at' | 'voided_at' | 'reported_as' | 'void_reported'>;
type ActivityRefund = Pick<ReadingRefund, 'refunded_at' | 'reported'>;

/**
 * Manila days with something a Z must report — an unreported sale / refund of that day, or an unreported void (made
 * that day) of an already-reported sale — oldest first (server `activityDays` + `foldLateDays`). A late document
 * (dated on / before the last Z's day) counts for the earliest later activity day, or — when there is none — for the
 * day right after the last Z, so the next automatic Z reports it as a late entry. A day without activity gets no Z.
 */
export function zActivityDays(input: {
  previousZ: PreviousZ | null;
  serverReportedThrough: string | null;
  sales: ActivitySale[];
  refunds: ActivityRefund[];
}): string[] {
  const srt = input.serverReportedThrough;
  const days = new Set<string>();
  for (const s of input.sales) {
    const soldDay = dayOf(s.sold_at);
    const reported = (s.reported_as !== null && FIRST_REPORT_ROLES.includes(s.reported_as)) || (srt !== null && soldDay <= srt);
    if (!reported) {
      days.add(soldDay);
      continue;
    }
    // Reported as a sale (not as a voided one): its void, when not reported yet, is a LATE_VOID of the void's day.
    if (s.voided_at === null || s.void_reported || s.reported_as === 'VOIDED_SALE' || s.reported_as === 'OPENING_VOIDED') continue;
    const voidDay = dayOf(s.voided_at);
    if (srt !== null && voidDay <= srt) continue;
    days.add(voidDay);
  }
  for (const r of input.refunds) {
    const d = dayOf(r.refunded_at);
    if (r.reported || (srt !== null && d <= srt)) continue;
    days.add(d);
  }
  const sorted = [...days].sort();
  const lastZ = input.previousZ?.business_date ?? null;
  if (!lastZ) return sorted;
  const later = sorted.filter((d) => d > lastZ);
  if (later.length === sorted.length) return sorted;
  return later.length ? later : [nextBusinessDay(lastZ)];
}

/**
 * The days the automatic Z closes now, oldest first: activity days strictly BEFORE `today` (the Manila date of the
 * trusted corrected clock — never today or a future day). No Z anywhere yet → ONE first Z, for the latest such day
 * (everything earlier folds into its opening grand total, as the server's first automatic Z does).
 */
export function autoZDays(activityDays: string[], today: string, hasPreviousZ: boolean): string[] {
  const due = activityDays.filter((d) => d < today);
  if (!hasPreviousZ) return due.length ? [due[due.length - 1]!] : [];
  return due.slice(0, AUTO_Z_MAX_DAYS_PER_RUN);
}

export const AUTO_Z_AUTO_TIME_OFF =
  'Automatic Z-reading is waiting: Android "Automatic date & time" is off. Turn it on (Date & time settings) so the tablet can tell when the business day ended.';
export const AUTO_Z_CLOCK_UNCHECKED =
  "Automatic Z-reading is waiting: the tablet's clock hasn't been checked with the server since it restarted. It runs after the next check-in (or once Automatic date & time is on).";

/**
 * Can the corrected clock decide "the business day is over"? Not while Android's Automatic date & time is OFF (the
 * clock may have been set — a clock set ahead must never close a day early), nor while nothing vouches for the clock:
 * no monotonic server anchor (after a reboot, before the next contact) AND automatic time not known to be on.
 */
export function autoZClockProblem(c: { autoTimeKnown: boolean; autoTimeOn: boolean; anchored: boolean }): string | null {
  if (c.autoTimeKnown && !c.autoTimeOn) return AUTO_Z_AUTO_TIME_OFF;
  if (!c.anchored && !(c.autoTimeKnown && c.autoTimeOn)) return AUTO_Z_CLOCK_UNCHECKED;
  return null;
}

/** Business days after the last Z (up to `today`) that have unreported sales or refunds, oldest first — the screen's
 * "Z-reading needed for" list. Today is NOT added unless it has something. */
export function openReadingDays(input: Pick<ReadingInput, 'previousZ' | 'serverReportedThrough' | 'sales' | 'refunds'>, today: string): string[] {
  const srt = input.serverReportedThrough;
  const after = input.previousZ?.business_date ?? '';
  const days = new Set<string>();
  for (const s of input.sales) {
    if ((s.reported_as !== null && FIRST_REPORT_ROLES.includes(s.reported_as)) || (srt !== null && dayOf(s.sold_at) <= srt)) continue;
    const d = dayOf(s.sold_at);
    if (d > after && d <= today) days.add(d);
  }
  for (const r of input.refunds) {
    if (r.reported || (srt !== null && dayOf(r.refunded_at) <= srt)) continue;
    const d = dayOf(r.refunded_at);
    if (d > after && d <= today) days.add(d);
  }
  return [...days].sort();
}

/**
 * Which Z is "previous": the device's own latest, or the server's (bootstrap last_z) when it has a higher counter —
 * or the SAME counter with a business date ≥ the device's but a different Z (W1 SERVER_Z_EXISTS: the server closed
 * that day first while the tablet was offline; the server's Z stays the record, so the tablet's next Z continues after
 * it — its counter + 1 and its grand total). The same Z echoed back (equal counter, date and grand total) stays the
 * device's own (no server-reported floor from it).
 * `serverReportedThrough` = max(`storedFloor`, that server Z's date when it is the previous one). `storedFloor` = the
 * highest server-reported day a device Z was computed with (saved in that Z's transaction, max-only) — so after
 * server Z → device Z → device Z the server's days stay reported (never counted again as late entries), and a later
 * bootstrap last_z with a lower counter never lowers it.
 */
export function resolvePreviousZ(
  device: PreviousZ | null,
  server: PreviousZ | null,
  storedFloor: string | null = null,
): { previousZ: PreviousZ | null; serverReportedThrough: string | null } {
  const serverWins =
    !!server &&
    (!device ||
      server.z_counter > device.z_counter ||
      (server.z_counter === device.z_counter &&
        server.business_date >= device.business_date &&
        (server.business_date !== device.business_date || toCentsText(server.new_grand_total) !== toCentsText(device.new_grand_total))));
  if (server && serverWins) {
    return { previousZ: server, serverReportedThrough: maxDay(storedFloor, server.business_date) };
  }
  return { previousZ: device, serverReportedThrough: storedFloor };
}

/** The later of two YYYY-MM-DD days (null = none). */
export function maxDay(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}
