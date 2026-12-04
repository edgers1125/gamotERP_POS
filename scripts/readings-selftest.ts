// Self-test of the tablet's BIR readings core (docs/claude/bir-readings.md) — pure code, no device, DB or server:
//   * src/bir/journal.ts — sha256 (vs Node's crypto), the hash chain, tamper / gap / reorder detection;
//   * src/bir/readings.ts — one sale's figures from its payload (shared pricing), the reading computation (roles SALE /
//     VOIDED_SALE / REFUND / LATE_VOID, late entries, open days, first-Z opening, server-reported days), the identities
//     gross − discounts − returns − voids = net, VATable + VAT + exempt + zero = net, payments + withholding = net, the
//     GROSS grand-total chain and the gapless Z counter over several days, the Z rules (zReadingProblem, zClosedReason);
//   * src/bir/readingText.ts — the printed lines fit the width; src/bir/clockChange.ts — set clock / time zone.
//
// Run from the app root:
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/readings-selftest.ts
// Exit code 0 = all passed, 1 = a check failed.
import type { SalePayload } from '@pos-api/contract';

import { clockChangeOf, clockSampleNeedsSave } from '../src/bir/clockChange';
import { GENESIS_HASH, nextJournalEntry, sha256Hex, verifyJournalChain, type JournalEntry } from '../src/bir/journal';
import { lastZOf } from '../src/bir/readingContract';
import { businessDate } from '@shared/business-day';

import {
  AUTO_Z_AUTO_TIME_OFF,
  AUTO_Z_CLOCK_UNCHECKED,
  AUTO_Z_MAX_DAYS_PER_RUN,
  autoZClockProblem,
  autoZDays,
  manualZConfirmText,
  nextBusinessDay,
  zActivityDays,
  zClosedThroughOf,
  centsText,
  computeReading,
  figuresPayload,
  openReadingDays,
  readingBodyDraft,
  maxDay,
  resolvePreviousZ,
  saleFiguresOf,
  zBodyDraft,
  zClosedReason,
  zReadingProblem,
  type ItemFlags,
  type LocalEntryRole,
  type PreviousZ,
  type ReadingInput,
  type ReadingRefund,
  type ReadingSale,
} from '../src/bir/readings';
import { readingTextLines, reprintTextLines } from '../src/bir/readingText';

declare const process: { exitCode?: number };
declare const require: (id: string) => unknown;
// Node only (the app never runs this file): the reference sha256.
const { createHash } = require('node:crypto') as { createHash: (alg: string) => { update: (s: string, enc: string) => { digest: (enc: string) => string } } };

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++;
  if (!ok) {
    failures++;
    console.log(`FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  }
}
const eq = (name: string, a: unknown, b: unknown) => check(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });

// ---- sha256 + journal chain ------------------------------------------------------------------------------------------
for (const s of ['', 'abc', 'GamotERP ₱1,234.50 — ñ 🧾', 'x'.repeat(1000)]) {
  eq(`sha256Hex("${s.slice(0, 12)}…") = node`, sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'));
}

function chain(n: number): JournalEntry[] {
  const out: JournalEntry[] = [];
  let head: { seq: number; hash: string } | null = null;
  for (let i = 0; i < n; i++) {
    const e = nextJournalEntry(head, {
      kind: i % 3 === 0 ? 'SALE' : i % 3 === 1 ? 'VOID' : 'Z_READING',
      created_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
      ref_client_uuid: `uuid-${i}`,
      body: { i, amount: `${i}.50`, nested: { b: [1, 2, { z: null }], a: 'ñ' } },
      printed_text: i % 2 ? `line ${i}\nline two` : null,
    });
    out.push(e);
    head = { seq: e.seq, hash: e.hash };
  }
  return out;
}
const good = chain(12);
eq('journal: first prev_hash = genesis', good[0]!.prev_hash, GENESIS_HASH);
check('journal: seq 1..n', good.every((e, i) => e.seq === i + 1));
const v = verifyJournalChain(good);
check('journal: intact chain verifies', v.ok && v.checked === 12, v);
const tamperedBody = good.map((e) => (e.seq === 5 ? { ...e, body: { ...(e.body as object), amount: '999.00' } } : e));
const t1 = verifyJournalChain(tamperedBody);
check('journal: altered body → caught at #5', !t1.ok && t1.problem.seq === 5, t1);
const tamperedText = good.map((e) => (e.seq === 4 ? { ...e, printed_text: 'changed' } : e));
const t2 = verifyJournalChain(tamperedText);
check('journal: altered printed text → caught at #4', !t2.ok && t2.problem.seq === 4, t2);
const removed = good.filter((e) => e.seq !== 7);
const t3 = verifyJournalChain(removed);
check('journal: removed entry → gap at #8', !t3.ok && t3.problem.seq === 8, t3);
// Re-hashing the altered entry alone isn't enough: the next entry's prev_hash no longer matches.
const rehashed = good.map((e) => {
  if (e.seq !== 6) return e;
  const forged = nextJournalEntry({ seq: 5, hash: good[4]!.hash }, { ...e, body: { forged: true } });
  return forged;
});
const t4 = verifyJournalChain(rehashed);
check('journal: forged + re-hashed entry → caught at the next (#7)', !t4.ok && t4.problem.seq === 7, t4);
const swapped = [...good];
[swapped[2], swapped[3]] = [swapped[3]!, swapped[2]!];
const t5 = verifyJournalChain(swapped);
check('journal: reordered entries → caught', !t5.ok && t5.problem.seq === 4, t5);
const t6 = verifyJournalChain(good.slice(1));
check('journal: missing first entry → caught', !t6.ok, t6);
check('journal: empty chain verifies', verifyJournalChain([]).ok);

// ---- one sale's figures ----------------------------------------------------------------------------------------------
const FLAGS: Record<number, { isVatable: boolean; scPwdEligible: boolean; soloParentEligible?: boolean }> = {
  1: { isVatable: true, scPwdEligible: true },
  2: { isVatable: false, scPwdEligible: false },
  3: { isVatable: true, scPwdEligible: false },
  4: { isVatable: true, scPwdEligible: true, soloParentEligible: true },
};
const flags: ItemFlags = (id) => FLAGS[id] ?? { isVatable: true, scPwdEligible: false };

let seq = 0;
function payload(p: Partial<SalePayload> & { lines: SalePayload['lines'] }, totalPaid?: string): SalePayload {
  seq++;
  const base = {
    cashier_user_id: 7,
    sold_by_user_id: 7,
    invoice_seq: seq,
    sold_at: '2026-12-05T02:00:00.000Z',
    catalog_version: 'v',
    app_version: '1.7.0',
    offline: true,
    pricing_channel_id: 1,
    client: null,
    payments: [] as SalePayload['payments'],
    totals: { subtotal: '0', total_item_discount: '0', transaction_discount_amount: '0', total_statutory_discount: '0', vat_exempt_sales: '0', total_vat: '0', grand_total: '0' },
    ...p,
  } as SalePayload;
  // Fill totals + one CASH payment from the same shared pricing (as the cart would have).
  const f = saleFiguresOf(base, flags);
  base.totals = { ...base.totals, grand_total: centsText(f.grandTotal) };
  const due = f.grandTotal - f.withholding;
  base.payments = p.payments ?? [{ payment_method_id: 1, amount: totalPaid ?? centsText(due), tendered_amount: centsText(due) }];
  return base;
}

const plain = payload({ lines: [{ sku_id: 3, quantity: 2, unit_price: '100.00' }, { sku_id: 2, quantity: 1, unit_price: '50.00' }] });
const fPlain = saleFiguresOf(plain, flags);
eq('plain (VAT on top): amount', fPlain.amount, 25000);
eq('plain: VAT 12% on vatable only', fPlain.vat, 2400);
eq('plain: grand total', fPlain.grandTotal, 27400);
eq('plain: vatable base', fPlain.vatableBase, 20000);
check('plain: base + VAT = grand total', fPlain.base + fPlain.vat === fPlain.grandTotal);

const incl = payload({ prices_include_vat: true, lines: [{ sku_id: 3, quantity: 3, unit_price: '99.99' }, { sku_id: 2, quantity: 1, unit_price: '10.00' }], transaction_discount_amount: '15.00', transaction_discount_reason: 'x' });
const fIncl = saleFiguresOf(incl, flags);
const txIncl = fIncl.amount - fIncl.item - fIncl.base - Object.values(fIncl.stat).reduce((a, b) => a + b, 0);
check('VAT-inclusive: transaction discount as applied ≥ 0', txIncl >= 0, txIncl);
check('VAT-inclusive: base + VAT = grand total', fIncl.base + fIncl.vat === fIncl.grandTotal);
check('VAT-inclusive: amount + VAT − tx = grand total', fIncl.amount + fIncl.vat - txIncl - fIncl.item === fIncl.grandTotal, { fIncl, txIncl });

const senior = payload({
  lines: [{ sku_id: 1, quantity: 1, unit_price: '200.00' }, { sku_id: 3, quantity: 1, unit_price: '100.00' }],
  statutory_discount: { type: 'SENIOR', id_number: 'S1', first_name: 'A', middle_name: null, last_name: 'B', id_issuer: null, id_expiry_date: null, birth_date: null },
});
const fSenior = saleFiguresOf(senior, flags);
eq('senior: 20% off the eligible line, per type', fSenior.stat, { SENIOR: 4000, PWD: 0, NAAC: 0, SOLO_PARENT: 0, MEDAL_OF_VALOR: 0 });
eq('senior: the statutory line is VAT-exempt (vatable = the other line only)', fSenior.vatableBase, 10000);

const multi = payload({
  lines: [
    { sku_id: 1, quantity: 1, unit_price: '200.00', statutory_type: 'PWD' },
    { sku_id: 4, quantity: 1, unit_price: '100.00', statutory_type: 'SOLO_PARENT' },
  ],
  statutory_cards: [
    { type: 'PWD', id_number: 'P', first_name: 'A', middle_name: null, last_name: 'B', id_issuer: null, id_expiry_date: '2030-01-01', birth_date: null, rate: '20.00', vat_exempt: true },
    { type: 'SOLO_PARENT', id_number: 'SP', first_name: 'C', middle_name: null, last_name: 'D', id_issuer: null, id_expiry_date: '2030-01-01', birth_date: null, rate: '10.00', vat_exempt: true },
  ],
});
const fMulti = saleFiguresOf(multi, flags);
eq('several cards: discount split by the line card', fMulti.stat, { SENIOR: 0, PWD: 4000, NAAC: 0, SOLO_PARENT: 1000, MEDAL_OF_VALOR: 0 });

const billed = payload({
  lines: [{ sku_id: 3, quantity: 10, unit_price: '100.00' }],
  client_company_id: 9,
  withholding: { ewt_rate: '1.00', vat_rate: '5.00', ewt_amount: '10.00', vat_amount: '50.00' },
});
const fBilled = saleFiguresOf(billed, flags);
eq('bill to company: withholding = EWT + VAT withheld', fBilled.withholding, 6000);
eq('bill to company: paid = grand total − withholding', fBilled.payments[0]!.amount, fBilled.grandTotal - 6000);

// ---- the reading -----------------------------------------------------------------------------------------------------
const at = (day: string, hh: number) => new Date(`${day}T${String(hh).padStart(2, '0')}:00:00+08:00`).toISOString();
function sale(id: string, day: string, hh: number, p: SalePayload, extra: Partial<ReadingSale> = {}): ReadingSale {
  return { client_uuid: id, invoice_number: `POS1-${id.padStart(6, '0')}`, sold_at: at(day, hh), voided_at: null, reported_as: null, void_reported: false, figures: saleFiguresOf(p, flags), ...extra };
}
function identities(name: string, r: ReturnType<typeof computeReading>) {
  const f = r.figures;
  const stat = f.sc_discount + f.pwd_discount + f.naac_discount + f.solo_parent_discount + f.medal_of_valor_discount;
  check(`${name}: gross − discounts − returns − voids = net`, f.gross_sales - stat - f.item_discount - f.transaction_discount - f.returns_amount - f.voids_amount === f.net_sales);
  check(`${name}: VATable + VAT + exempt + zero-rated = net`, f.vatable_sales + f.vat_amount + f.vat_exempt_sales + f.zero_rated_sales === f.net_sales, f);
  check(`${name}: payments + withholding = net`, f.payments_total + f.withholding_amount === f.net_sales, f);
  eq(`${name}: no warnings`, r.warnings.filter((w) => !w.startsWith('Refund ')), []);
  const fp = figuresPayload(f);
  eq(`${name}: total_discount string`, fp.total_discount, centsText(stat + f.item_discount + f.transaction_discount));
  eq(`${name}: vat_adjustment always 0.00`, fp.vat_adjustment, '0.00');
}

const D1 = '2026-12-03';
const D2 = '2026-12-04';
const D3 = '2026-12-05';
const prevZ: PreviousZ = { z_counter: 41, business_date: '2026-12-02', new_grand_total: '100000.00' };
const reportedSale = sale('90', '2026-12-02', 10, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '500.00' }] }), {
  reported_as: 'SALE',
  voided_at: at(D3, 9), // can't really happen (voids are same-day) — exercises LATE_VOID like the server's rule
});
const refundOk: ReadingRefund = { client_uuid: 'r1', return_number: 'POS1-RT-000003', refunded_at: at(D3, 11), reported: false, sale: saleFiguresOf(plain, flags) };
const refundForeign: ReadingRefund = { client_uuid: 'r2', return_number: 'POS1-RT-000004', refunded_at: at(D3, 12), reported: false, sale: null };
const input: ReadingInput = {
  day: D3,
  now: new Date(at(D3, 20)),
  previousZ: prevZ,
  serverReportedThrough: null,
  sales: [
    sale('1', D3, 9, plain),
    sale('2', D3, 10, incl),
    sale('3', D3, 11, senior),
    sale('4', D3, 12, multi),
    sale('5', D3, 13, billed),
    sale('6', D3, 14, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '80.00' }] }), { voided_at: at(D3, 15) }),
    sale('7', D1, 16, payload({ lines: [{ sku_id: 2, quantity: 2, unit_price: '30.00' }] })), // late, an open day
    sale('8', D3, 23, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] })), // still today (Manila)
    sale('9', '2026-12-06', 0, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] })), // tomorrow: out
    reportedSale,
  ],
  refunds: [refundOk, refundForeign],
  drawers: [
    { session_client_uuid: 'd1', status: 'CLOSED', opened_at: at(D3, 8), closed_at: at(D3, 21), opening_float: '1000.00', expected_cash: '5000.00', counted_cash: '4990.00', tally: { cashSales: 3990, cashIn: 100, cashOut: 90, expected: 5000 } },
    { session_client_uuid: 'd0', status: 'CLOSED', opened_at: at(D1, 8), closed_at: at(D1, 20), opening_float: '1.00', expected_cash: '1.00', counted_cash: '1.00', tally: { cashSales: 0, cashIn: 0, cashOut: 0, expected: 1 } },
  ],
};
const r = computeReading(input);
identities('day reading', r);
const roleOf = (id: string) => r.entries.filter((e) => e.client_uuid === id).map((e) => e.role);
eq('roles: plain sale', roleOf('1'), ['SALE']);
eq('roles: voided today', roleOf('6'), ['VOIDED_SALE']);
eq('roles: refund', roleOf('r1'), ['REFUND']);
eq('roles: late void of a reported sale', roleOf('90'), ['LATE_VOID']);
eq('roles: tomorrow is not on it', roleOf('9'), []);
eq('roles: 23:00 Manila is still the day', roleOf('8'), ['SALE']);
eq('counts', r.counts, { sales: 7, refunds: 2, voids: 2, late: 2 });
eq('open days before (late sale after the last Z)', r.openDaysBefore, [D1]);
eq('late entries', r.lateEntries.map((e) => [e.client_uuid, e.role]), [['7', 'SALE'], ['90', 'LATE_VOID']]);
eq('beginning / ending invoice (the day only, voided included)', [r.beginningInvoice, r.endingInvoice], ['POS1-000001', 'POS1-000008']);
eq('beginning / ending return', [r.beginningReturn, r.endingReturn], ['POS1-RT-000003', 'POS1-RT-000004']);
check('foreign refund → a warning, counted', r.warnings.some((w) => w.startsWith('Refund POS1-RT-000004')));
eq('voids = voided today + late void', r.figures.voids_amount, saleFiguresOf(payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '80.00' }] }), flags).grandTotal + reportedSale.figures.grandTotal);
eq('returns = refunded grand total', r.figures.returns_amount, fPlain.grandTotal);
eq('withholding: from the billed sale', r.figures.withholding_amount, 6000);
eq('drawer: only the session overlapping the day', r.cashDrawer.map((d) => d.session_client_uuid), ['d1']);
eq('drawer: closed in day → stored counted / variance', [r.cashDrawer[0]!.counted_cash, r.cashDrawer[0]!.variance], ['4990.00', '-10.00']);
eq('grand total: previous + gross', r.newGrandTotal, 10000000 + r.figures.gross_sales);
eq('Z counter: previous + 1', r.zCounter, 42);
eq('Z problem: open day first', zReadingProblem(r, D3), `Print the Z-reading of ${D1} first — it still has sales that no Z-reading reported.`);
eq('open reading days', openReadingDays(input, D3), [D1, D3]);

// ---- several Z's in a row: gapless counter, GROSS chain never decreasing ------------------------------------------
{
  const reported = new Map<string, LocalEntryRole[]>();
  const all: ReadingSale[] = [
    sale('a1', D1, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }] })),
    sale('a2', D1, 10, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }] }), { voided_at: at(D1, 11) }),
    sale('b1', D2, 9, payload({ lines: [{ sku_id: 1, quantity: 2, unit_price: '75.00' }] })),
    sale('c1', D3, 9, payload({ lines: [{ sku_id: 2, quantity: 1, unit_price: '1.00' }] })),
  ];
  let last: PreviousZ | null = { z_counter: 0, business_date: '2026-12-01', new_grand_total: '0.00' };
  const counters: number[] = [];
  const totals: number[] = [];
  for (const day of [D1, D2, D3]) {
    const sales = all.map((s) => {
      const roles = reported.get(s.client_uuid) ?? [];
      const first = roles.find((x) => x !== 'LATE_VOID') ?? null;
      return { ...s, reported_as: first, void_reported: roles.some((x) => x === 'VOIDED_SALE' || x === 'LATE_VOID' || x === 'OPENING_VOIDED') };
    });
    const z = computeReading({ day, now: new Date(at(day, 22)), previousZ: last, serverReportedThrough: null, sales, refunds: [], drawers: [] });
    identities(`chain ${day}`, z);
    check(`chain ${day}: Z allowed`, zReadingProblem(z, D3) === null, zReadingProblem(z, D3));
    for (const e of z.localEntries) reported.set(e.client_uuid, [...(reported.get(e.client_uuid) ?? []), e.role]);
    const draft = zBodyDraft(z, readingBodyDraft(z, { terminalId: 3, generatedAt: at(day, 22), userId: 7, header: { min: null, serial_number: null, ptu_number: null, ptu_issued_at: null, tin: null, business_name: 'B', branch_name: 'X' } }));
    eq(`chain ${day}: previous = last new`, draft.previous_grand_total, last!.new_grand_total);
    eq(`chain ${day}: sales for the day = gross`, draft.sales_for_the_day, draft.figures.gross_sales);
    check(`chain ${day}: never below previous`, Number(draft.new_grand_total) >= Number(draft.previous_grand_total));
    counters.push(draft.z_counter);
    totals.push(Number(draft.new_grand_total));
    last = { z_counter: draft.z_counter, business_date: day, new_grand_total: draft.new_grand_total };
    // Printed text fits the paper.
    for (const w of [32, 48]) {
      const lines = readingTextLines(draft, { widthChars: w, methodName: (id) => `Method ${id}` });
      check(`text ${day} @${w}: fits`, lines.every((l) => l.length <= w), lines.filter((l) => l.length > w));
      check(`text ${day} @${w}: has the counter`, lines.some((l) => l.startsWith('Z counter') && l.endsWith(String(draft.z_counter))));
    }
  }
  eq('chain: gapless counter', counters, [1, 2, 3]);
  check('chain: grand total non-decreasing', totals.every((t, i) => i === 0 || t >= totals[i - 1]!), totals);
  // A Z of the same day again / an earlier day → refused.
  const again = computeReading({ day: D3, now: new Date(at(D3, 23)), previousZ: last, serverReportedThrough: null, sales: [], refunds: [], drawers: [] });
  check('same day again → refused', zReadingProblem(again, D3)?.includes('already closed') === true);
  const earlier = computeReading({ day: D2, now: new Date(at(D3, 23)), previousZ: last, serverReportedThrough: null, sales: [], refunds: [], drawers: [] });
  check('earlier day after a later Z → refused', zReadingProblem(earlier, D3)?.startsWith('A later business day') === true);
  check('future day → refused', zReadingProblem({ ...earlier, businessDate: '2026-12-06' }, D3)?.includes("hasn't started") === true);
}

// ---- the first Z: opening accumulated sales -----------------------------------------------------------------------
{
  const s1 = sale('o1', D1, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }] }));
  const s2 = sale('o2', D1, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '50.00' }] }), { voided_at: at(D1, 10) });
  const s3 = sale('o3', D3, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] }));
  const z = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: null, serverReportedThrough: null, sales: [s1, s2, s3], refunds: [], drawers: [] });
  identities('first Z', z);
  eq('first Z: opening gross = sale (amount + VAT) + voided (grand total)', z.openingGross, 11200 + 5600);
  eq('first Z: previous = opening', z.previousGrandTotal, z.openingGross);
  eq('first Z: counter 1', z.zCounter, 1);
  eq('first Z: OPENING roles stay local', z.localEntries.filter((e) => e.role.startsWith('OPENING')).map((e) => e.role), ['OPENING', 'OPENING_VOIDED']);
  check('first Z: OPENING never sent', z.entries.every((e) => !e.role.startsWith('OPENING')));
  eq('first Z: no late entries, no open days', [z.counts.late, z.openDaysBefore], [0, []]);
}

// ---- bootstrap last_z (server ahead): its days count as reported ---------------------------------------------------
{
  eq('lastZOf: missing → null', lastZOf({ terminal: { bir: {} } }), null);
  eq('lastZOf: read', lastZOf({ terminal: { bir: { last_z: { z_counter: 5, business_date: D2, new_grand_total: '10.00' } } } }), { z_counter: 5, business_date: D2, new_grand_total: '10.00' });
  eq('lastZOf: malformed → null', lastZOf({ terminal: { bir: { last_z: { z_counter: 'x', business_date: D2, new_grand_total: '1' } } } }), null);
  const server = { z_counter: 5, business_date: D2, new_grand_total: '10.00' };
  eq('resolve: server newer', resolvePreviousZ({ z_counter: 4, business_date: D1, new_grand_total: '5.00' }, server), { previousZ: server, serverReportedThrough: D2 });
  eq('resolve: device equal / newer wins', resolvePreviousZ({ z_counter: 5, business_date: D2, new_grand_total: '10.00' }, server).serverReportedThrough, null);
  const old = sale('s1', D1, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }] }));
  const today = sale('s2', D3, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }] }));
  const z = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: server, serverReportedThrough: D2, sales: [old, today], refunds: [], drawers: [] });
  eq('server-reported days are not late entries', z.entries.map((e) => e.client_uuid), ['s2']);
  eq('server chain continues', [z.zCounter, z.previousGrandTotal], [6, 1000]);
}

// ---- server Z → device Z → device Z: the server-reported floor is kept (no double count) ---------------------------
{
  const D0 = '2026-12-02';
  const serverZ5: PreviousZ = { z_counter: 5, business_date: D0, new_grand_total: '1000.00' };
  const old = sale('f0', D0, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }] })); // server-reported
  const d1 = sale('f1', D1, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '50.00' }] }));
  const d2 = sale('f2', D2, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '20.00' }] }));
  // Device Z #6 (D1): server Z #5 is previous → floor D0.
  let floor: string | null = null;
  const r6 = resolvePreviousZ(null, serverZ5, floor);
  eq('floor: first device Z uses the server date', r6.serverReportedThrough, D0);
  const z6 = computeReading({ day: D1, now: new Date(at(D1, 22)), previousZ: r6.previousZ, serverReportedThrough: r6.serverReportedThrough, sales: [old, d1], refunds: [], drawers: [] });
  eq('floor: Z #6 counts only its day', z6.entries.map((e) => e.client_uuid), ['f1']);
  floor = maxDay(floor, r6.serverReportedThrough); // what recordReading stores in the Z's transaction
  const devZ6: PreviousZ = { z_counter: 6, business_date: D1, new_grand_total: centsText(z6.newGrandTotal) };
  const asReported = (s: ReadingSale): ReadingSale => ({ ...s, reported_as: z6.localEntries.find((e) => e.client_uuid === s.client_uuid)?.role ?? null });
  // Device Z #7 (D2): the device's Z is previous now (server still #5).
  const r7 = resolvePreviousZ(devZ6, serverZ5, floor);
  eq('floor: kept when the device Z is previous', r7.serverReportedThrough, D0);
  const z7 = computeReading({ day: D2, now: new Date(at(D2, 22)), previousZ: r7.previousZ, serverReportedThrough: r7.serverReportedThrough, sales: [old, d1, d2].map(asReported), refunds: [], drawers: [] });
  eq('floor: Z #7 does not count the server-reported sale again', z7.entries.map((e) => e.client_uuid), ['f2']);
  eq('floor: Z #7 no late entries', z7.counts.late, 0);
  eq('floor: Z #7 grand total = #6 + its day', z7.newGrandTotal, z6.newGrandTotal + d2.figures.amount + d2.figures.vat);
  eq('floor: open days agree', openReadingDays({ previousZ: r7.previousZ, serverReportedThrough: r7.serverReportedThrough, sales: [old, d1, d2].map(asReported), refunds: [] }, D2), [D2]);
  // Without the floor (the bug): the server-reported sale came back as a late entry.
  const bug = computeReading({ day: D2, now: new Date(at(D2, 22)), previousZ: devZ6, serverReportedThrough: null, sales: [old, d1, d2].map(asReported), refunds: [], drawers: [] });
  check('floor: without it the old sale would be double counted', bug.entries.some((e) => e.client_uuid === 'f0'));
  // A later bootstrap last_z with a LOWER counter / older date never lowers the floor.
  const lower: PreviousZ = { z_counter: 4, business_date: '2026-11-30', new_grand_total: '900.00' };
  eq('floor: lower server last_z does not lower it', resolvePreviousZ(devZ6, lower, floor).serverReportedThrough, D0);
  eq('floor: newer server Z with an older date keeps the higher floor', resolvePreviousZ(devZ6, { ...lower, z_counter: 9 }, floor).serverReportedThrough, D0);
  eq('floor: newer server Z raises it', resolvePreviousZ(devZ6, { z_counter: 9, business_date: D2, new_grand_total: '1.00' }, floor).serverReportedThrough, D2);
  eq('maxDay: max-only', [maxDay(D1, D0), maxDay(null, D0), maxDay(D0, null), maxDay(null, null)], [D1, D0, D0, null]);
}

// ---- first Z with documents of an earlier enrollment → refused --------------------------------------------------
{
  const s = sale('e1', D3, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] }));
  const first = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: null, serverReportedThrough: null, otherDeviceDocuments: 3, sales: [s], refunds: [], drawers: [] });
  check('re-enrolled: first Z refused', zReadingProblem(first, D3)?.includes('earlier enrollment') === true, zReadingProblem(first, D3));
  const firstClean = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: null, serverReportedThrough: null, otherDeviceDocuments: 0, sales: [s], refunds: [], drawers: [] });
  check('first Z without other devices → allowed', zReadingProblem(firstClean, D3) === null, zReadingProblem(firstClean, D3));
  const withServer = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: { z_counter: 5, business_date: D2, new_grand_total: '10.00' }, serverReportedThrough: D2, otherDeviceDocuments: 3, sales: [s], refunds: [], drawers: [] });
  check('re-enrolled with bootstrap last_z → allowed', zReadingProblem(withServer, D3) === null, zReadingProblem(withServer, D3));
}

// ---- selling after a Z ------------------------------------------------------------------------------------------------
check('zClosedReason: no Z → sells', zClosedReason(null, D3) === null);
check('zClosedReason: Z of today → refused', zClosedReason(D3, D3) !== null);
check('zClosedReason: Z of yesterday → sells today', zClosedReason(D2, D3) === null);

// ---- automatic Z (owner decision 2026-12-05): business day 00:00:00–23:59:59 Manila ------------------------------------
{
  const D4 = '2026-12-06';
  const lastSecond = new Date(`${D3}T23:59:59+08:00`).toISOString();
  const midnight = new Date(`${D4}T00:00:00+08:00`).toISOString();
  const p1 = () => payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] });
  const late = sale('m1', D3, 0, p1(), { sold_at: lastSecond });
  const early = sale('m2', D4, 0, p1(), { sold_at: midnight });
  eq('midnight: 23:59:59 is the old day, 00:00:00 the new one', zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [late, early], refunds: [] }), [D3, D4]);
  const zD3 = computeReading({ day: D3, now: new Date(`${D4}T00:00:30+08:00`), previousZ: { z_counter: 41, business_date: D2, new_grand_total: '0.00' }, serverReportedThrough: null, sales: [late, early], refunds: [], drawers: [] });
  eq('midnight: the Z of the old day takes 23:59:59, not 00:00:00', zD3.entries.map((e) => e.client_uuid), ['m1']);
  eq('nextBusinessDay', [nextBusinessDay(D3), nextBusinessDay('2026-12-31')], [D4, '2027-01-01']);

  // Which days close: never today / a future day; oldest first; days without activity get no Z.
  eq('auto: at 00:00 the closed day only (never today)', autoZDays([D3, D4], D4, true), [D3]);
  eq('auto: before midnight nothing closes', autoZDays([D3], D3, true), []);
  eq('auto: missed days oldest first, the empty day skipped', autoZDays(zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [sale('a', D1, 9, p1()), sale('b', D3, 9, p1())], refunds: [] }), D4, true), [D1, D3]);
  eq('auto: no activity → no Z', autoZDays(zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [], refunds: [] }), D4, true), []);
  eq('auto: no Z anywhere → ONE first Z for the latest day', autoZDays([D1, D2, D3], D4, false), [D3]);
  eq('auto: at most 31 days per run', autoZDays(Array.from({ length: 40 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`), D4, true).length, AUTO_Z_MAX_DAYS_PER_RUN);
  // Activity kinds: a refund, a late void of an already-reported sale (the void's day), a late document folded forward.
  eq('activity: refund day', zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [], refunds: [{ refunded_at: at(D2, 10), reported: false }] }), [D2]);
  eq('activity: late void → the void day', zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [{ ...reportedSale, voided_at: at(D2, 9) }], refunds: [] }), [D2]);
  eq('activity: reported void → nothing', zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [{ ...reportedSale, void_reported: true }], refunds: [] }), []);
  const lateDoc = sale('l1', '2026-12-01', 9, p1()); // dated before the last Z (2026-12-02), never reported
  eq('activity: late doc alone → the day after the last Z', zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [lateDoc], refunds: [] }), [D1]);
  eq('activity: late doc joins a later activity day', zActivityDays({ previousZ: prevZ, serverReportedThrough: null, sales: [lateDoc, sale('l2', D3, 9, p1())], refunds: [] }), [D3]);
  eq('activity: server-reported days are not activity', zActivityDays({ previousZ: prevZ, serverReportedThrough: D1, sales: [sale('s', D1, 9, p1())], refunds: [] }), []);

  // Clock trust: the corrected clock decides — a device clock set ahead never closes the day early.
  eq('clock: auto time off → waits', autoZClockProblem({ autoTimeKnown: true, autoTimeOn: false, anchored: true }), AUTO_Z_AUTO_TIME_OFF);
  eq('clock: no anchor + auto time unknown → waits', autoZClockProblem({ autoTimeKnown: false, autoTimeOn: false, anchored: false }), AUTO_Z_CLOCK_UNCHECKED);
  eq('clock: no anchor but auto time on → runs', autoZClockProblem({ autoTimeKnown: true, autoTimeOn: true, anchored: false }), null);
  eq('clock: anchored, old build (auto time unknown) → runs', autoZClockProblem({ autoTimeKnown: false, autoTimeOn: false, anchored: true }), null);
  const corrected = new Date(`${D3}T23:58:00+08:00`); // the wall clock says 00:05 next day; the anchor says 23:58
  eq('clock ahead: today comes from the corrected time', autoZDays([D3], businessDate(corrected), true), []);

  // Who blocks selling: a MANUAL Z of today (or a server Z of today) — never an AUTO Z.
  eq('confirm text (owner wording)', manualZConfirmText(D3), `This closes ${D3}. Selling stops for the rest of the day and resumes at midnight.`);
  const manualToday = zClosedThroughOf([{ business_date: D3, trigger: 'MANUAL' }], null);
  check('manual Z of today → selling refused today', zClosedReason(manualToday, D3) !== null);
  check('manual Z of today → sells again at midnight', zClosedReason(manualToday, D4) === null);
  check('legacy Z (no trigger) counts as manual', zClosedReason(zClosedThroughOf([{ business_date: D3 }], null), D3) !== null);
  const autoOnly = zClosedThroughOf([{ business_date: D3, trigger: 'AUTO_MIDNIGHT' }], null);
  eq('auto Z never closes selling', autoOnly, null);
  check('auto Z of a day + clock back on that day → still sells', zClosedReason(autoOnly, D3) === null);
  eq('manual of yesterday + auto of today-1 → max of manual only', zClosedThroughOf([{ business_date: D1, trigger: 'MANUAL' }, { business_date: D2, trigger: 'AUTO_MIDNIGHT' }], null), D1);
  eq('server Z date still counts', zClosedThroughOf([], D3), D3);
  // A manual Z of today → midnight makes no second Z of it (the day is the last Z's, nothing after).
  eq('manual Z of today → no auto Z of it at midnight', autoZDays(zActivityDays({ previousZ: { z_counter: 42, business_date: D3, new_grand_total: '1.00' }, serverReportedThrough: null, sales: [{ ...sale('x', D3, 9, p1()), reported_as: 'SALE' }], refunds: [] }), D4, true), []);

  // Payload + print of the trigger.
  const body = readingBodyDraft(zD3, { terminalId: 1, generatedAt: midnight, userId: 7, header: { min: null, serial_number: null, ptu_number: null, ptu_issued_at: null, tin: null, business_name: 'B', branch_name: null } });
  const autoDraft = zBodyDraft(zD3, body, { trigger: 'AUTO_MIDNIGHT', approvedByUserId: 99 });
  eq('auto draft: trigger + nobody', [autoDraft.trigger, autoDraft.generated_by_user_id, autoDraft.approved_by_user_id, autoDraft.business_date, autoDraft.generated_at], ['AUTO_MIDNIGHT', null, null, D3, midnight]);
  const manualDraft = zBodyDraft(zD3, body, { trigger: 'MANUAL', approvedByUserId: 99 });
  eq('manual draft: cashier + approver', [manualDraft.trigger, manualDraft.generated_by_user_id, manualDraft.approved_by_user_id], ['MANUAL', 7, 99]);
  const txt = readingTextLines(manualDraft, { widthChars: 32, methodName: () => 'Cash', approverName: 'Ana Reyes' });
  check('manual print: Made Manual + Approved by', txt.some((l) => l.startsWith('Made') && l.endsWith('Manual')) && txt.some((l) => l.includes('Ana Reyes')));
  check('auto print: Made Automatic', readingTextLines(autoDraft, { widthChars: 32, methodName: () => 'Cash' }).some((l) => l.includes('Automatic')));
  check('trigger lines fit the width', [...txt, ...readingTextLines(autoDraft, { widthChars: 32, methodName: () => 'Cash' })].every((l) => l.length <= 32));
}

// ---- SERVER_Z_EXISTS: the next device Z continues after the server's Z ----------------------------------------------
{
  const devZ: PreviousZ = { z_counter: 5, business_date: D2, new_grand_total: '100.00' };
  const serverSameDay: PreviousZ = { z_counter: 5, business_date: D2, new_grand_total: '120.00' };
  const r1 = resolvePreviousZ(devZ, serverSameDay, null);
  eq('server Z exists (same counter + day, other total) → server wins', r1, { previousZ: serverSameDay, serverReportedThrough: D2 });
  eq('server Z of a later day at the same counter → server wins', resolvePreviousZ(devZ, { ...serverSameDay, business_date: D3 }).previousZ?.business_date, D3);
  eq('same Z echoed back → stays the device one (no floor)', resolvePreviousZ(devZ, { ...devZ }, null), { previousZ: devZ, serverReportedThrough: null });
  eq('server Z older at the same counter → device', resolvePreviousZ(devZ, { ...serverSameDay, business_date: D1 }).previousZ, devZ);
  eq('server lower counter, later day → device (counter never goes back)', resolvePreviousZ(devZ, { z_counter: 4, business_date: D3, new_grand_total: '1.00' }).previousZ, devZ);
  const s = sale('c1', D3, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] }));
  const old = { ...sale('c0', D2, 9, payload({ lines: [{ sku_id: 3, quantity: 1, unit_price: '10.00' }] })), reported_as: 'SALE' as LocalEntryRole };
  const next = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: r1.previousZ, serverReportedThrough: r1.serverReportedThrough, sales: [old, s], refunds: [], drawers: [] });
  eq('continuation: counter = server + 1, previous total = server', [next.zCounter, next.previousGrandTotal], [6, 12000]);
  eq('continuation: only the new day counted', next.entries.map((e) => e.client_uuid), ['c1']);
  eq('continuation: no Z problem', zReadingProblem(next, D3), null);
  // Persisted floor after that Z (max-only); a stale bootstrap later (lower counter) keeps it.
  const floor = maxDay(null, r1.serverReportedThrough);
  const devZ6: PreviousZ = { z_counter: 6, business_date: D3, new_grand_total: centsText(next.newGrandTotal) };
  eq('continuation: device Z #6 previous next, floor kept', resolvePreviousZ(devZ6, serverSameDay, floor), { previousZ: devZ6, serverReportedThrough: D2 });
}

// ---- refund payments: the refund's own lines = the sale's tender lines negated (server rule) -------------------------
{
  const split = payload({
    lines: [{ sku_id: 3, quantity: 1, unit_price: '100.00' }],
    payments: [
      { payment_method_id: 1, amount: '60.00', tendered_amount: '60.00' },
      { payment_method_id: 4, amount: '52.00', reference_number: 'R1' },
    ],
  });
  const sold = { ...sale('p1', D2, 9, split), reported_as: 'SALE' as LocalEntryRole };
  const refund: ReadingRefund = { client_uuid: 'pr1', return_number: 'POS1-RT-000009', refunded_at: at(D3, 10), reported: false, sale: saleFiguresOf(split, flags) };
  const z = computeReading({ day: D3, now: new Date(at(D3, 22)), previousZ: { z_counter: 7, business_date: D2, new_grand_total: '500.00' }, serverReportedThrough: null, sales: [sold], refunds: [refund], drawers: [] });
  eq('refund payments: each method negated, counted once', z.payments, [
    { payment_method_id: 1, count: 1, amount: -6000 },
    { payment_method_id: 4, count: 1, amount: -5200 },
  ]);
  eq('refund payments: total = −grand total = net', [z.figures.payments_total, z.figures.net_sales], [-11200, -11200]);
}

// ---- reprint text + clock watch ---------------------------------------------------------------------------------------
{
  const lines = reprintTextLines('A\nB', 2, at(D3, 10), 32);
  check('reprint: marked with its number', lines.some((l) => l.includes('R E P R I N T  #2')) && lines.slice(-2).join('|') === 'A|B');
  const base = { wallMs: 1_000_000_000_000, elapsedMs: 50_000, bootId: 'b1', tzOffsetMin: -480 };
  check('clock: normal passage → no change', clockChangeOf(base, { ...base, wallMs: base.wallMs + 60_000, elapsedMs: base.elapsedMs + 60_000 }) === null);
  eq('clock: set back 1 h', clockChangeOf(base, { ...base, wallMs: base.wallMs - 3_600_000 + 1000, elapsedMs: base.elapsedMs + 1000 })?.kind, 'SET_BACK');
  eq('clock: set forward 10 min', clockChangeOf(base, { ...base, wallMs: base.wallMs + 600_000, elapsedMs: base.elapsedMs })?.kind, 'SET_FORWARD');
  check('clock: 4 min drift → ignored', clockChangeOf(base, { ...base, wallMs: base.wallMs + 240_000 }) === null);
  eq('clock: time zone', clockChangeOf(base, { ...base, tzOffsetMin: 0 })?.kind, 'TIME_ZONE');
  check('clock: reboot → nothing to compare, save', clockChangeOf(base, { ...base, bootId: 'b2', wallMs: 0 }) === null && clockSampleNeedsSave(base, { ...base, bootId: 'b2' }, null));
}

console.log(`${checks - failures}/${checks} passed`);
if (failures > 0) process.exitCode = 1;
