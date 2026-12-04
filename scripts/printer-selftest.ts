// Self-test of the receipt printer's layout and encoding — pure code, no printer, device or server:
//   * src/printer/printerConfig.ts — printed width (58 mm → 32, 80 mm → 48, override 32–64), settings normalisation,
//     LAN host/port and characters-per-line parsing, the test page;
//   * src/printer/escpos.ts — init + PC437, codepage-safe text (₱ → P, accents folded, other non-ASCII → "?"), feed,
//     optional cut;
//   * src/sale/receipt.ts receiptTextLines — a real receipt (built by @shared/receipt-layout assembleReceipt) laid out at
//     32 and 48 columns: no line wider than the paper, a long item name / address wraps on 58 mm.
//
// Run from the app root (tsx resolves the @pos-api / @shared aliases from tsconfig.json):
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/printer-selftest.ts
// Exit code 0 = all passed, 1 = a check failed.
import { assembleReceipt, DEFAULT_RECEIPT_LAYOUT_SETTINGS, type ReceiptData, type ReceiptProviderDetails, type ReceiptSource } from '@shared/receipt-layout';

import { ESC_CODEPAGE_PC437, ESC_INIT, escPosFromLines, FEED_LINES, GS_CUT_PARTIAL, toPrinterText } from '../src/printer/escpos';
import {
  DEFAULT_LAN_PORT,
  DEFAULT_PRINTER_SETTINGS,
  normalizePrinterSettings,
  parseCharsPerLine,
  parseLanTarget,
  printerConfigured,
  printerWidthChars,
  testPrintLines,
} from '../src/printer/printerConfig';

declare const process: { exitCode?: number };
declare const require: (id: string) => unknown;

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++;
  if (!ok) {
    failures++;
    console.log(`FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

// receipt.ts imports the database (op-sqlite / React Native), which doesn't load under Node: stub that one module, then
// load receipt.ts (receiptTextLines itself never touches the database).
const Module = require('module') as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const realLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (/[\\/]db[\\/]localStore(\.ts)?$/.test(request)) return { localStore: {} };
  return realLoad.call(this, request, parent, isMain);
};
const { receiptTextLines } = require('../src/sale/receipt') as { receiptTextLines: (r: ReceiptData, w?: number) => string[] };

// ---- width ----------------------------------------------------------------------------------------------------------
check('58 mm → 32', printerWidthChars({ paper: 'MM_58', charsPerLine: null }) === 32);
check('80 mm → 48', printerWidthChars({ paper: 'MM_80', charsPerLine: null }) === 48);
check('override wins', printerWidthChars({ paper: 'MM_58', charsPerLine: 42 }) === 42);

// ---- settings -------------------------------------------------------------------------------------------------------
check('garbage → defaults', JSON.stringify(normalizePrinterSettings('x')) === JSON.stringify(DEFAULT_PRINTER_SETTINGS));
check('default is no printer, 80 mm, cut', DEFAULT_PRINTER_SETTINGS.connection === 'NONE' && DEFAULT_PRINTER_SETTINGS.paper === 'MM_80' && DEFAULT_PRINTER_SETTINGS.cut);
const n = normalizePrinterSettings({ connection: 'LAN', host: ' 10.0.0.9 ', port: 70000, paper: 'MM_58', charsPerLine: 20, cut: false });
check('normalize: host trimmed', n.host === '10.0.0.9', n.host);
check('normalize: bad port → 9100', n.port === DEFAULT_LAN_PORT, n.port);
check('normalize: cpl out of range → null', n.charsPerLine === null, n.charsPerLine);
check('normalize: 58 mm + no cut kept', n.paper === 'MM_58' && n.cut === false);
check('normalize: unknown connection → NONE', normalizePrinterSettings({ connection: 'WIFI' }).connection === 'NONE');
check('configured: LAN with host', printerConfigured(n));
check('configured: BT without address', !printerConfigured({ ...DEFAULT_PRINTER_SETTINGS, connection: 'BLUETOOTH' }));
check('configured: USB by vendor/product', printerConfigured({ ...DEFAULT_PRINTER_SETTINGS, connection: 'USB', usbVendorId: 0x0416, usbProductId: 0x5011 }));
check('configured: NONE never', !printerConfigured({ ...DEFAULT_PRINTER_SETTINGS, host: 'x' }));

const lan = parseLanTarget(' 192.168.1.50 ', '');
check('LAN: blank port → 9100', 'host' in lan && lan.host === '192.168.1.50' && lan.port === 9100, lan);
check('LAN: host name ok', 'host' in parseLanTarget('printer-1.local', '9101'));
check('LAN: empty host refused', 'error' in parseLanTarget('  ', '9100'));
check('LAN: bad host refused', 'error' in parseLanTarget('http://1.2.3.4', '9100'));
check('LAN: bad port refused', 'error' in parseLanTarget('1.2.3.4', '0') && 'error' in parseLanTarget('1.2.3.4', '91a'));
const cplBlank = parseCharsPerLine(' ');
check('cpl: blank → null', 'value' in cplBlank && cplBlank.value === null);
const cpl42 = parseCharsPerLine('42');
check('cpl: 42 ok', 'value' in cpl42 && cpl42.value === 42);
check('cpl: 24 refused', 'error' in parseCharsPerLine('24'));
check('cpl: 65 refused', 'error' in parseCharsPerLine('65'));

// ---- encoding -------------------------------------------------------------------------------------------------------
check('₱ → P', toPrinterText('₱1,234.56') === 'P1,234.56');
check('dashes / middle dot → -', toPrinterText('a — b – c · d') === 'a - b - c - d');
check('accents folded', toPrinterText('Señora Muñoz, José, Ñiño') === 'Senora Munoz, Jose, Nino', toPrinterText('Señora Muñoz, José, Ñiño'));
check('curly quotes / ellipsis', toPrinterText('“Hi” it’s…') === '"Hi" it\'s...');
check('emoji / CJK → ?', toPrinterText('ok 😀 药') === 'ok ? ?', toPrinterText('ok 😀 药'));
check('control chars dropped', toPrinterText('a\u0007b\u001bc') === 'abc');

const bytesOf = (u: Uint8Array) => Array.from(u);
const startsWith = (a: number[], b: readonly number[]) => b.every((x, i) => a[i] === x);
const endsWith = (a: number[], b: readonly number[]) => b.every((x, i) => a[a.length - b.length + i] === x);
const cutBytes = bytesOf(escPosFromLines(['Total ₱5.00']));
check('starts with ESC @ + ESC t 0', startsWith(cutBytes, [...ESC_INIT, ...ESC_CODEPAGE_PC437]));
check('ends with GS V 66 0 (cut on by default)', endsWith(cutBytes, GS_CUT_PARTIAL));
const body = cutBytes.slice(ESC_INIT.length + ESC_CODEPAGE_PC437.length, cutBytes.length - GS_CUT_PARTIAL.length);
check('text bytes: "Total P5.00" + LF + feed', String.fromCharCode(...body) === 'Total P5.00\n' + '\n'.repeat(FEED_LINES), String.fromCharCode(...body));
check('every byte printable / LF / command', cutBytes.every((b) => b < 0x80));
const noCut = bytesOf(escPosFromLines(['x'], { cut: false }));
check('cut off → no GS V', !endsWith(noCut, GS_CUT_PARTIAL) && noCut[noCut.length - 1] === 0x0a);
check('embedded newline splits', String.fromCharCode(...bytesOf(escPosFromLines(['a\nb'], { cut: false })).slice(5)).startsWith('a\nb\n'));

// ---- test page ------------------------------------------------------------------------------------------------------
for (const paper of ['MM_58', 'MM_80'] as const) {
  const s = { ...DEFAULT_PRINTER_SETTINGS, connection: 'LAN' as const, host: '192.168.100.200', paper };
  const w = printerWidthChars(s);
  const lines = testPrintLines(s, 'Main Branch Front Counter Terminal (T-01)', new Date('2026-12-05T01:02:03Z'));
  check(`test page ${w}: no line wider`, lines.every((l) => toPrinterText(l).length <= w), lines.filter((l) => l.length > w));
  check(`test page ${w}: ruler is the width`, lines.some((l) => /^[0-9]+$/.test(l) && l.length === w));
}

// ---- the real receipt at 32 / 48 columns ----------------------------------------------------------------------------
const LONG_NAME = 'Amoxicillin Trihydrate 500 mg Capsule Extra Long Brand Name For Wrapping Test';
const LONG_ADDRESS = 'Unit 12B, Tower 3, Extraordinarily Long Street Name Avenue, Barangay San Antonio, Pasig City, Metro Manila 1605';
const source: ReceiptSource = {
  isReturn: false,
  voided: false,
  printCount: 0,
  saleReference: 'SR-000123',
  invoiceNumber: 'T01-000123',
  createdAt: new Date('2026-12-05T02:00:00Z'),
  companyName: 'MedSource Pharmacy and General Merchandise Incorporated',
  branchAddress: LONG_ADDRESS,
  branchTinCode: '00001',
  terminal: { code: 'T-01', birMin: '1234567890', serialNumber: 'SN-0001', ptuNumber: 'PTU-0001' },
  statutory: null,
  client: { name: 'Juan dela Cruz Santos Reyes Jr.', address: LONG_ADDRESS, tin: null },
  lines: [
    { name: LONG_NAME, quantity: 2, unitPrice: 1250, itemDiscount: 0, statutoryDiscount: 0, taxableBase: 2232, vat: 268, lineTotal: 2500, isVatable: true, isStatutory: false },
    { name: 'Paracetamol 500 mg', quantity: 10, unitPrice: 500, itemDiscount: 0, statutoryDiscount: 0, taxableBase: 4464, vat: 536, lineTotal: 5000, isVatable: true, isStatutory: false },
  ],
  totalVat: 804,
  grandTotal: 7500,
  vatExemptSales: 0,
  payments: [{ methodName: 'Cash', methodKind: 'CASH', amount: 7500, reference: null, tendered: 10000, change: 2500 }],
};
const provider = {
  name: 'GamotERP Software Provider Corporation',
  address: LONG_ADDRESS,
  tin: '123-456-789-00000',
  accreditation_no: 'ACC-0001',
  accreditation_issued_at: '2026-01-01',
  accreditation_valid_until: '2031-01-01',
} as ReceiptProviderDetails;
let receipt: ReceiptData | null = null;
try {
  receipt = assembleReceipt(source, { ...DEFAULT_RECEIPT_LAYOUT_SETTINGS, paper_width: 'MM_80' }, provider);
} catch (e) {
  check('assembleReceipt builds the sample', false, String(e));
}
if (receipt) {
  const r = receipt;
  for (const w of [32, 48]) {
    const lines = receiptTextLines(r, w);
    const wide = lines.filter((l) => toPrinterText(l).length > w);
    check(`receipt ${w}: no line wider than the paper`, wide.length === 0, wide);
    check(`receipt ${w}: has lines`, lines.length > 20, lines.length);
    check(`receipt ${w}: rule is the width`, lines.some((l) => l === '-'.repeat(w)));
  }
  const at32 = receiptTextLines(r, 32);
  const at48 = receiptTextLines(r, 48);
  const nameStart32 = at32.findIndex((l) => l.startsWith('Amoxicillin'));
  check('32: long name wraps over 3+ lines', nameStart32 >= 0 && at32[nameStart32]!.length <= 32 && LONG_NAME.length > 64, nameStart32);
  check('32: wrapped name keeps every word', at32.join(' ').replace(/\s+/g, ' ').includes('Brand Name For Wrapping Test'));
  check('32: long address wraps (no line > 32)', at32.some((l) => l.includes('Extraordinarily')) && at32.every((l) => l.length <= 32));
  check('48 has fewer lines than 32', at48.length < at32.length, [at48.length, at32.length]);
  // Width wins over the receipt settings' paper width (the on-screen default).
  const r58 = { ...r, settings: { ...r.settings, paper_width: 'MM_58' as const } };
  check('no width → receipt settings (58 → 32)', receiptTextLines(r58).every((l) => l.length <= 32) && receiptTextLines(r58).includes('-'.repeat(32)));
  check('width 48 overrides 58 mm setting', receiptTextLines(r58, 48).includes('-'.repeat(48)));
  // End to end: the 32-column receipt encodes to bytes with nothing above 0x7f.
  check('receipt bytes are ASCII', Array.from(escPosFromLines(at32)).every((b) => b < 0x80));
}

console.log(`${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exitCode = 1;
