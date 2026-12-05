// Self-test of invoice mode / order slips (src/sale/orderSlip.ts; docs/claude/order-slips.md) — pure code, no device, DB
// or server: the mode from the bootstrap (absent / junk = BIR), slip refs (≤ 40 printable chars, -RT- for returns),
// the SALE op fields (what was printed), the server number from the sync result, the refund rule (a BIR invoice's return
// on an ORDER_SLIP terminal is refused), the "BIR invoice no." input, the slip form of the shared receipt (no INVOICE
// wording, no MIN / SN / TIN / PTU / provider, no VAT block, disclaimer top + bottom, slip numbers) on screen data and
// in the printed text at 32 and 48 columns — and that a BIR invoice receipt is unchanged.
//
// Run from the app root:
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/order-slip-selftest.ts
import type { PosBootstrap, SalePayload, SyncOpResult } from '@pos-api/contract';
import { assembleReceipt, DEFAULT_RECEIPT_LAYOUT_SETTINGS, type ReceiptData, type ReceiptProviderDetails, type ReceiptSource } from '@shared/receipt-layout';

import {
  BIR_RETURN_ON_SLIP_TERMINAL,
  ORDER_SLIP_DISCLAIMER_LINE,
  ORDER_SLIP_FOOTER_LINE,
  ORDER_SLIP_RETURN_TITLE_LINE,
  ORDER_SLIP_TITLE_LINE,
  applyOrderSlip,
  birInvoiceNumberInput,
  documentFields,
  documentNumberOf,
  invoiceModeLabel,
  invoiceModeOf,
  isOrderSlipPayload,
  orderSlipInfoOf,
  orderSlipNumberOf,
  orderSlipOf,
  receiptNumberOf,
  refundModeProblem,
  slipRef,
} from '../src/sale/orderSlip';

declare const require: (id: string) => unknown;

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++;
  if (!ok) {
    failures++;
    console.error(`FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

// receipt.ts imports the database (op-sqlite / React Native): stub that one module (as scripts/printer-selftest.ts).
const Module = require('module') as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const realLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (/[\\/]db[\\/]localStore(\.ts)?$/.test(request)) return { localStore: {} };
  return realLoad.call(this, request, parent, isMain);
};
const { receiptTextLines } = require('../src/sale/receipt') as { receiptTextLines: (r: ReceiptData, w?: number) => string[] };

// ---- mode -------------------------------------------------------------------------------------------------------------
const boot = (terminal: Record<string, unknown>) => ({ terminal: { code: 'T1', ...terminal } }) as unknown as PosBootstrap;
check('mode: older server (absent) → BIR', invoiceModeOf(boot({})) === 'BIR_INVOICE');
check('mode: null bootstrap → BIR', invoiceModeOf(null) === 'BIR_INVOICE');
check('mode: junk → BIR', invoiceModeOf(boot({ invoice_mode: 'order_slip' })) === 'BIR_INVOICE');
check('mode: ORDER_SLIP', invoiceModeOf(boot({ invoice_mode: 'ORDER_SLIP' })) === 'ORDER_SLIP');
check('chip labels', invoiceModeLabel('ORDER_SLIP') === 'Order slips' && invoiceModeLabel('BIR_INVOICE') === 'BIR invoices');
check('slip info: null in BIR mode', orderSlipInfoOf(boot({ order_slip: null })) === null);
check(
  'slip info: read, blanks defaulted',
  JSON.stringify(orderSlipInfoOf(boot({ order_slip: { title: 'ORDER SLIP', return_title: '', disclaimer: 'NOT AN OFFICIAL INVOICE', footer: 'f', series_prefix: 'OS-MNL' } }))) ===
    JSON.stringify({ title: 'ORDER SLIP', return_title: ORDER_SLIP_RETURN_TITLE_LINE, disclaimer: 'NOT AN OFFICIAL INVOICE', footer: 'f', series_prefix: 'OS-MNL' }),
);

// ---- numbering + op fields ---------------------------------------------------------------------------------------------
check('slip ref', slipRef('T1', 45) === 'T1-000045');
check('return slip ref', slipRef('T1', 12, true) === 'T1-RT-000012');
check('slip ref: 7 digits kept', slipRef('T1', 1234567) === 'T1-1234567');
const longRef = slipRef(`${'X'.repeat(60)} é`, 999999, true);
check('slip ref: ≤ 40 printable ASCII', longRef.length <= 40 && /^[\x21-\x7e]+$/.test(longRef) && longRef.endsWith('-RT-999999'), longRef);
let threw = false;
try {
  slipRef('T1', 0);
} catch {
  threw = true;
}
check('slip ref: 0 refused', threw);
check('op fields: BIR says so explicitly', JSON.stringify(documentFields('BIR_INVOICE', null)) === '{"document_type":"BIR_INVOICE"}');
check('op fields: slip carries its ref', JSON.stringify(documentFields('ORDER_SLIP', 'T1-000001')) === '{"document_type":"ORDER_SLIP","slip_ref":"T1-000001"}');
threw = false;
try {
  documentFields('ORDER_SLIP', null);
} catch {
  threw = true;
}
check('op fields: slip without ref refused', threw);

const slipPayload = { document_type: 'ORDER_SLIP', slip_ref: 'T1-000007', invoice_seq: 7 } as unknown as SalePayload;
const birPayload = { document_type: 'BIR_INVOICE', invoice_seq: 7 } as unknown as SalePayload;
const oldPayload = { invoice_seq: 7 } as unknown as SalePayload;
check('kind: slip / BIR / older payload', isOrderSlipPayload(slipPayload) && !isOrderSlipPayload(birPayload) && !isOrderSlipPayload(oldPayload));
check('server number: present', orderSlipNumberOf({ order_slip_number: 'OS-MNL-000001' } as unknown as SyncOpResult) === 'OS-MNL-000001');
check('server number: absent / blank', orderSlipNumberOf(null) === null && orderSlipNumberOf({ order_slip_number: ' ' } as unknown as SyncOpResult) === null);
check(
  'list number: slip before / after sync, BIR',
  documentNumberOf({ invoice_number: 'T1-000007', payload: slipPayload, sync_result: null }) === 'T1-000007' &&
    documentNumberOf({ invoice_number: 'T1-000007', payload: slipPayload, sync_result: { order_slip_number: 'OS-MNL-000003' } as unknown as SyncOpResult }) === 'OS-MNL-000003' &&
    documentNumberOf({ invoice_number: 'POS1-000007', payload: birPayload, sync_result: null }) === 'POS1-000007',
);

// ---- refunds + BIR invoice no. -----------------------------------------------------------------------------------------
check('refund: BIR invoice on a slip terminal → refused', refundModeProblem(birPayload, 'ORDER_SLIP') === BIR_RETURN_ON_SLIP_TERMINAL);
check('refund: slip on a slip terminal ok', refundModeProblem(slipPayload, 'ORDER_SLIP') === null);
check('refund: anything on a BIR terminal ok (server decides)', refundModeProblem(slipPayload, 'BIR_INVOICE') === null && refundModeProblem(birPayload, 'BIR_INVOICE') === null);
check('BIR no.: trimmed', JSON.stringify(birInvoiceNumberInput('  SI-0042 ')) === '{"value":"SI-0042"}');
check('BIR no.: blank clears', JSON.stringify(birInvoiceNumberInput('   ')) === '{"value":null}');
check('BIR no.: > 40 refused', 'error' in birInvoiceNumberInput('9'.repeat(41)));

// ---- receipt ----------------------------------------------------------------------------------------------------------
const source: ReceiptSource = {
  isReturn: false,
  voided: false,
  printCount: 0,
  saleReference: 'SR-000123',
  invoiceNumber: null,
  createdAt: new Date('2026-12-05T02:00:00Z'),
  companyName: 'MedSource Pharmacy',
  branchAddress: 'Mabini St., Manila',
  branchTinCode: '00001',
  terminal: { code: 'T1', birMin: '1234567890', serialNumber: 'SN-0001', ptuNumber: 'PTU-0001' },
  statutory: null,
  client: { name: 'Juan dela Cruz', address: null, tin: null },
  lines: [{ name: 'Paracetamol 500 mg', quantity: 10, unitPrice: 500, itemDiscount: 0, statutoryDiscount: 0, taxableBase: 4464, vat: 536, lineTotal: 5000, isVatable: true, isStatutory: false }],
  totalVat: 536,
  grandTotal: 5000,
  vatExemptSales: 0,
  payments: [{ methodName: 'Cash', methodKind: 'CASH', amount: 5000, reference: null, tendered: 5000, change: 0 }],
};
const provider = { name: 'Provider Corp', address: 'Pasig', tin: '123-456-789-00000', accreditation_no: 'ACC-0001', accreditation_issued_at: '2026-01-01', accreditation_valid_until: '2031-01-01' } as ReceiptProviderDetails;
const settings = { ...DEFAULT_RECEIPT_LAYOUT_SETTINGS, paper_width: 'MM_80' as const, tin_base: '123-456-789', vat_registered: true };
const birData = assembleReceipt({ ...source, invoiceNumber: 'POS1-000123' }, settings, provider);
const slip = { number: null, deviceRef: 'T1-000007', birInvoiceNumber: null };
const slipData = applyOrderSlip(assembleReceipt(source, settings, provider), slip, false);
const block = orderSlipOf(slipData);

check('BIR receipt: applyOrderSlip(null) leaves it as is', applyOrderSlip(birData, null, false) === birData && orderSlipOf(birData) === null);
check('slip: title + block', (slipData.title_line as string) === ORDER_SLIP_TITLE_LINE && block?.disclaimer === ORDER_SLIP_DISCLAIMER_LINE && block.footer === ORDER_SLIP_FOOTER_LINE);
check('slip: numbers (offline: ref only)', block?.number === null && block.device_ref === 'T1-000007' && block.bir_invoice_number === null);
check('slip: no invoice number', slipData.invoice_number === null);
check('slip: heading = address only (no TIN / MIN / SN)', slipData.heading.fixed_lines.length === 1 && slipData.heading.fixed_lines[0] === 'Mabini St., Manila');
check('slip: no provider / PTU', Object.values(slipData.provider).every((v) => v === null));
check('slip: not valid for input tax', slipData.not_valid_for_input_tax);
check('slip: nothing BIR missing', slipData.missing_required.length === 0);
check('slip: totals untouched', slipData.total === birData.total && slipData.amount_due === birData.amount_due);
check('slip: return title', (applyOrderSlip(assembleReceipt(source, settings, provider), slip, true).title_line as string) === ORDER_SLIP_RETURN_TITLE_LINE);
check('screen number: slip ref / BIR no.', receiptNumberOf(slipData) === 'T1-000007' && receiptNumberOf(birData) === 'POS1-000123');

const synced = applyOrderSlip(assembleReceipt(source, settings, provider), { number: 'OS-MNL-000003', deviceRef: 'T1-000007', birInvoiceNumber: 'SI-0042' }, false);
check('synced slip: server number shown', receiptNumberOf(synced) === 'OS-MNL-000003');

for (const w of [32, 48]) {
  const text = receiptTextLines(synced, w);
  const all = text.join('\n');
  check(`text ${w}: fits the width`, text.every((l) => l.length <= w), text.filter((l) => l.length > w));
  check(`text ${w}: never "invoice" except the BIR invoice no. line / footer`, !/INVOICE No\.|Invoice No\.|^\s*INVOICE\s*$/m.test(all) && !/\bOR\b/.test(all), all);
  check(`text ${w}: no MIN / SN / PTU / accreditation / provider / VAT block`, !/MIN:|SN:|PTU|Accreditation|POS System Provider|VAT Sales|Total VAT/.test(all), all);
  const compact = (l: string) => l.replace(/\s/g, '');
  const disclaimerAt = text.map((l, i) => (compact(l).includes('NOTANOFFICIAL') ? i : -1)).filter((i) => i >= 0);
  const titleAt = text.findIndex((l) => l.trim() === ORDER_SLIP_TITLE_LINE);
  check(
    `text ${w}: title, disclaimer right under it and again at the very bottom`,
    titleAt >= 0 && disclaimerAt.length >= 2 && disclaimerAt[0]! <= titleAt + 3 && disclaimerAt[disclaimerAt.length - 1]! >= text.length - 3,
    all,
  );
  check(`text ${w}: slip numbers + BIR invoice no.`, /Order slip no\.\s+OS-MNL-000003/.test(all) && /Slip ref\s+T1-000007/.test(all) && /BIR invoice no\.\s+SI-0042/.test(all), all);
  check(`text ${w}: footer`, all.replace(/\s+/g, ' ').includes(ORDER_SLIP_FOOTER_LINE), all);
}
const birText = receiptTextLines(birData, 48).join('\n');
check('BIR text: unchanged sections (Invoice No., VAT block, provider, title)', /Invoice No\.\s+POS1-000123/.test(birText) && /VAT Sales/.test(birText) && /POS System Provider/.test(birText) && /^\s*INVOICE\s*$/m.test(birText) && !birText.includes('ORDER SLIP'));

console.log(`${checks - failures}/${checks} passed`);
if (failures > 0) process.exitCode = 1;
