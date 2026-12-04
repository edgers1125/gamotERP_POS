// Self-test of "Bill to company" withholding on the till — the backend's shared test vectors
// (GamotERP apps/pharma/backend/src/lib/withholding.vectors.json; BIR Phase 1 + the government EWT floor / PT) through the
// app's own code: @shared/withholding (the maths), src/sale/totals.ts computeCartTotals (the cart's pricing) and
// src/sale/billing.ts (withholdingFigures / amountDueOf / billingPayload / billingProblem — the till's wiring). Same
// vectors as the server's prisma/withholding-vectors-selftest.ts.
//
// Run from the app root (the repo has no test runner; tsx resolves the @pos-api / @shared aliases from tsconfig.json):
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/withholding-vectors-selftest.ts
// Exit code 0 = all passed, 1 = a check failed.
import { computeWithholding, effectiveWithholdingRates, withholdingLabelText, withholdingVatableBase, type WithholdingEwtMode, type WithholdingType } from '@shared/withholding';
import vectors from '@shared/withholding.vectors.json';
import type { PosClientCompany } from '@pos-api/contract';
import { computeCartTotals, NO_DISCOUNT, type SaleTotals } from '../src/sale/totals';
import { amountDueOf, billingPayload, billingProblem, withholdingFigures, withholdingLabelOf, type BillToDraft } from '../src/sale/billing';

type Line = { quantity: number; unitPrice: number; isVatable: boolean; itemDiscountAmount?: number; isStatutory?: boolean; statutoryRate?: number; statutoryVatExempt?: boolean };
type Vector = {
  name: string;
  type: WithholdingType;
  custom?: { ewt: number; vat: number };
  sellerVatRegistered?: boolean;
  ewtMode?: WithholdingEwtMode;
  refund?: boolean;
  sale?: { pricesIncludeVat: boolean; transactionDiscount: number; lines: Line[] };
  figures?: { grandTotal: number; totalVat: number; vatableBase: number };
  expected: { grandTotal?: number; totalVat?: number; vatableBase?: number; ewtAmount: number; vatAmount: number; amount: number; amountDue: number };
};
const list = (vectors as unknown as { vectors: Vector[] }).vectors;

let failed = 0;
let run = 0;
const eq = (what: string, got: unknown, want: unknown) => {
  run++;
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    failed++;
    console.error(`FAIL ${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
};
const neg = (n: number) => -n + 0;
const r2 = (n: number) => Math.round(n * 100) / 100 + 0;
const amountsOf = (a: { ewtAmount: number; vatAmount: number; amount: number; amountDue: number }) => ({ ewtAmount: a.ewtAmount, vatAmount: a.vatAmount, amount: a.amount, amountDue: a.amountDue });

// The company as GET /pos/client-companies sends it: the server's rate strings are worked out WITHOUT the seller's VAT
// status (GOVERNMENT always "1.00" / "5.00") — the till derives PT from the type itself.
function company(type: WithholdingType, custom?: { ewt: number; vat: number }): PosClientCompany {
  const r = effectiveWithholdingRates(type, custom?.ewt, custom?.vat);
  return { id: 7, name: 'Acme Corp', address: 'Manila', tin: '123-456-789-000', withholding_type: type, withholding_label: type, ewt_rate: r.ewtRate.toFixed(2), vat_rate: r.vatRate.toFixed(2) };
}

for (const v of list) {
  const bill: BillToDraft = { company: company(v.type, v.custom), tin: '', override: null };
  const seller = v.sellerVatRegistered !== false;
  const mode = v.ewtMode ?? 'AUTO';
  // Whole-sale vectors: the till's own pricing (a refund isn't priced on the device — it is checked on the figures below).
  if (v.sale && !v.refund) {
    const t = computeCartTotals(
      v.sale.lines.map((l) => ({
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        isVatable: l.isVatable,
        isStatutory: l.isStatutory ?? false,
        // BIR Phase 2: the card type's rate (fraction) and VAT treatment (NAAC / Solo Parent / Medal of Valor vectors).
        ...(l.statutoryRate !== undefined ? { statutoryDiscountRate: l.statutoryRate } : {}),
        ...(l.statutoryVatExempt !== undefined ? { statutoryVatExempt: l.statutoryVatExempt } : {}),
        itemDiscount: l.itemDiscountAmount ? { value: String(l.itemDiscountAmount), mode: 'amount' } : NO_DISCOUNT,
      })),
      v.sale.transactionDiscount > 0 ? { value: String(v.sale.transactionDiscount), mode: 'amount' } : NO_DISCOUNT,
      v.sale.lines.some((l) => l.isStatutory),
      v.sale.pricesIncludeVat,
    );
    const vatableBase = withholdingVatableBase(t.lines, { sellerVatRegistered: v.sellerVatRegistered });
    eq(`${v.name} - till figures`, [t.grandTotal, t.totalVat, vatableBase], [v.expected.grandTotal, v.expected.totalVat, v.expected.vatableBase]);
    const expected = amountsOf(v.expected);
    if (mode !== 'AUTO') {
      // A POS sale is always EWT mode AUTO, so the till can't produce a FORCED_* vector (those pin the pre-floor
      // GOVERNMENT EWT maths): its amounts are checked through the shared maths on the till's own figures instead.
      const rates = effectiveWithholdingRates(v.type, v.custom?.ewt, v.custom?.vat, { sellerVatRegistered: v.sellerVatRegistered });
      eq(`${v.name} - shared amounts (${mode})`, amountsOf(computeWithholding({ grandTotal: t.grandTotal, totalVat: t.totalVat, vatableBase }, rates, { ewtMode: mode })), expected);
      continue;
    }
    const f = withholdingFigures(t, bill, seller);
    eq(`${v.name} - till amounts`, f && amountsOf(f.amounts), expected);
    eq(`${v.name} - amount due`, amountDueOf(t, f), v.expected.amountDue);
    eq(`${v.name} - payload`, billingPayload(bill, f), {
      client_company_id: 7,
      withholding: { ewt_rate: f!.rates.ewtRate.toFixed(2), vat_rate: f!.rates.vatRate.toFixed(2), ewt_amount: v.expected.ewtAmount.toFixed(2), vat_amount: v.expected.vatAmount.toFixed(2), override_reason: null },
    });
    continue;
  }
  // `figures` / refund vectors: the shared maths directly (the till never prices a refund), with the vector's EWT mode.
  // (a `sale` vector's expected figures are already the refund's negated ones.)
  let figures = v.figures ?? { grandTotal: v.expected.grandTotal!, totalVat: v.expected.totalVat!, vatableBase: v.expected.vatableBase! };
  if (v.refund && v.figures) figures = { grandTotal: neg(figures.grandTotal), totalVat: neg(figures.totalVat), vatableBase: neg(figures.vatableBase) };
  const got = computeWithholding(figures, effectiveWithholdingRates(v.type, v.custom?.ewt, v.custom?.vat, { sellerVatRegistered: v.sellerVatRegistered }), { ewtMode: mode });
  eq(v.name, got, amountsOf(v.expected));
}

// ---- the till's rules around it -------------------------------------------------------------------------------------
const totalsOf = (grandTotal: number, totalVat = 0, vatable = 0): SaleTotals =>
  ({ grandTotal, totalVat, lines: vatable > 0 ? [{ taxableBase: vatable, isVatable: true, isStatutory: false }] : [] }) as unknown as SaleTotals;
const gov = company('GOVERNMENT');
const plain = (c: PosClientCompany, tin = ''): BillToDraft => ({ company: c, tin, override: null });
// No company: nothing changes.
eq('no company: amount due = total', amountDueOf(totalsOf(500), withholdingFigures(totalsOf(500), null, true)), 500);
eq('no company: no payload fields', billingPayload(null, null), {});
eq('no company: no problem', billingProblem(null, totalsOf(5000), true), null);
// TIN: required from 1,000 only when neither the company nor the cashier has one.
const noTin = { ...gov, tin: null };
eq('TIN required at 1000', billingProblem(plain(noTin), totalsOf(1000), true) !== null, true);
eq('TIN not required at 999.99', billingProblem(plain(noTin), totalsOf(999.99), true), null);
eq('typed TIN satisfies it', billingProblem(plain(noTin, '111-222-333-000'), totalsOf(5000), true), null);
eq('company TIN satisfies it', billingProblem(plain(gov), totalsOf(5000), true), null);
const t500 = totalsOf(500);
eq('typed TIN goes out as buyer_tin', (billingPayload(plain(noTin, ' 111-222 '), withholdingFigures(t500, plain(noTin), true)) as { buyer_tin?: string }).buyer_tin, '111-222');
eq('company TIN is not re-sent', 'buyer_tin' in billingPayload(plain(gov), withholdingFigures(t500, plain(gov), true)), false);
// Override: needs valid rates and, when they differ from the company's, a reason; the reason goes out.
const ov = (ewtRate: string, vatRate: string, reason: string): BillToDraft => ({ company: gov, tin: '', override: { ewtRate, vatRate, reason } });
eq('override: differing rates need a reason', billingProblem(ov('2', '0', ''), t500, true) !== null, true);
eq('override: reason given', billingProblem(ov('2', '0', 'Services'), t500, true), null);
eq('override: same rates as the company need none', billingProblem(ov('1.00', '5', ''), t500, true), null);
eq('override: EWT above 15 refused', billingProblem(ov('16', '0', 'x'), t500, true) !== null, true);
eq('override: junk refused', billingProblem(ov('', '0', 'x'), t500, true) !== null, true);
{
  // A WITHHOLDING_AGENT (no floor) overridden to 2 % + 0 %.
  const t = totalsOf(1120, 120, 1000);
  const b: BillToDraft = { company: company('WITHHOLDING_AGENT'), tin: '', override: { ewtRate: '2', vatRate: '0', reason: ' Services ' } };
  const f = withholdingFigures(t, b, true)!;
  eq('override: amounts', [f.amounts.ewtAmount, f.amounts.vatAmount, f.amounts.amountDue].map(r2), [20, 0, 1100]);
  eq('override: payload', billingPayload(b, f), {
    client_company_id: 7,
    withholding: { ewt_rate: '2.00', vat_rate: '0.00', ewt_amount: '20.00', vat_amount: '0.00', override_reason: 'Services' },
  });
}

// ---- Government buyer on the till: ₱10,000 EWT floor (AUTO) and PT 3 % for a non-VAT seller ---------------------------
const pick = (f: ReturnType<typeof withholdingFigures>) => f && [f.amounts.ewtAmount, f.amounts.vatAmount, f.amounts.amountDue].map(r2);
// VAT seller, under / at / over the floor (grand total VAT incl.).
eq('GOV floor: 5,600.00 → no EWT, VAT 5 %', pick(withholdingFigures(totalsOf(5600, 600, 5000), plain(gov), true)), [0, 250, 5350]);
eq('GOV floor: exactly 10,000.00 → no EWT', pick(withholdingFigures(totalsOf(10000, 1071.43, 8928.57), plain(gov), true)), [0, 446.43, 9553.57]);
eq('GOV floor: 11,200.00 → EWT 1 % + VAT 5 %', pick(withholdingFigures(totalsOf(11200, 1200, 10000), plain(gov), true)), [100, 500, 10600]);
eq('GOV floor: label says no EWT', withholdingLabelOf(withholdingFigures(totalsOf(5600, 600, 5000), plain(gov), true)!), 'Less: Withholding Tax (VAT 5%; no EWT ≤ ₱10,000)');
eq('GOV floor: payload keeps the rates, EWT 0.00', billingPayload(plain(gov), withholdingFigures(totalsOf(5600, 600, 5000), plain(gov), true)), {
  client_company_id: 7,
  withholding: { ewt_rate: '1.00', vat_rate: '5.00', ewt_amount: '0.00', vat_amount: '250.00', override_reason: null },
});
// Non-VAT seller: PT 3 % on the whole total (no VAT), floor still applies; the server's "5.00" string is not used.
{
  const under = withholdingFigures(totalsOf(5000), plain(gov), false)!;
  eq('non-VAT GOV under floor: PT 3 % only', pick(under), [0, 150, 4850]);
  eq('non-VAT GOV: rates 1 % + 3 % PT', [under.rates.ewtRate, under.rates.vatRate, under.rates.businessTax], [1, 3, 'PT']);
  eq('non-VAT GOV: payload vat_rate 3.00, no reason', billingPayload(plain(gov), under), {
    client_company_id: 7,
    withholding: { ewt_rate: '1.00', vat_rate: '3.00', ewt_amount: '0.00', vat_amount: '150.00', override_reason: null },
  });
  eq('non-VAT GOV: label', withholdingLabelOf(under), 'Less: Withholding Tax (PT 3%; no EWT ≤ ₱10,000)');
  eq('non-VAT GOV over floor: EWT 1 % + PT 3 %', pick(withholdingFigures(totalsOf(20000), plain(gov), false)), [200, 600, 19200]);
  eq('non-VAT GOV: company rates need no reason', billingProblem(ov('1', '3', ''), t500, false), null);
  eq('non-VAT GOV: 1 % + 5 % differs from the company → reason', billingProblem(ov('1', '5', ''), t500, false) !== null, true);
  // Non-VAT seller, CUSTOM 1 % + 5 %: no PT outside GOVERNMENT (VAT part 0).
  const cust = company('CUSTOM', { ewt: 1, vat: 5 });
  eq('non-VAT CUSTOM: VAT part 0, no PT', pick(withholdingFigures(totalsOf(20000), plain(cust), false)), [200, 0, 19800]);
}
// Override keeps the company TYPE's floor and business tax.
{
  const b = (vat: string): BillToDraft => ({ company: gov, tin: '', override: { ewtRate: '2', vatRate: vat, reason: 'Services' } });
  const f = withholdingFigures(totalsOf(5600, 600, 5000), b('5'), true)!;
  eq('override GOV under floor: still no EWT', pick(f), [0, 250, 5350]);
  eq('override GOV under floor: payload', billingPayload(b('5'), f), {
    client_company_id: 7,
    withholding: { ewt_rate: '2.00', vat_rate: '5.00', ewt_amount: '0.00', vat_amount: '250.00', override_reason: 'Services' },
  });
  eq('override GOV over floor: EWT 2 %', pick(withholdingFigures(totalsOf(11200, 1200, 10000), b('5'), true)), [200, 500, 10500]);
  eq('override non-VAT GOV: PT kept (2 % PT on the total)', pick(withholdingFigures(totalsOf(20000), b('2'), false)), [400, 400, 19200]);
  eq('override non-VAT GOV: label', withholdingLabelOf(withholdingFigures(totalsOf(20000), b('2'), false)!), withholdingLabelText({ ewtRate: 2, vatRate: 2, businessTax: 'PT', ewtMode: 'AUTO', ewtAmount: 400 }));
}

console.log(failed === 0 ? `withholding vectors: all ${run} passed` : `withholding vectors: ${failed} of ${run} FAILED`);
process.exit(failed === 0 ? 0 : 1);
