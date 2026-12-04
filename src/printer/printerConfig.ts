// Receipt printer settings — pure (types, defaults, validation, printed width, test page). No React Native imports, so
// scripts/printer-selftest.ts can run it. Storage + the installed driver: printerSettings.ts. See docs/claude/printer.md.

export type PrinterConnection = 'NONE' | 'BLUETOOTH' | 'USB' | 'LAN';
export type PrinterPaper = 'MM_58' | 'MM_80';

export interface PrinterSettings {
  connection: PrinterConnection;
  /** BLUETOOTH: the bonded device's MAC address + its name (for display). */
  bluetoothAddress: string | null;
  bluetoothName: string | null;
  /** USB: the device as last seen (deviceName can change after a re-plug → re-found by vendor/product id). */
  usbDeviceName: string | null;
  usbVendorId: number | null;
  usbProductId: number | null;
  usbName: string | null;
  /** LAN: raw TCP (JetDirect). */
  host: string | null;
  port: number;
  paper: PrinterPaper;
  /** Characters per line override (null = from the paper: 58 mm → 32, 80 mm → 48). */
  charsPerLine: number | null;
  /** Send the cut command after each receipt. */
  cut: boolean;
}

export const DEFAULT_LAN_PORT = 9100;
/** Font A (12 × 24 dots): 384 dots / 12 = 32 on 58 mm, 576 / 12 = 48 on 80 mm. */
export const PAPER_CHARS: Record<PrinterPaper, number> = { MM_58: 32, MM_80: 48 };
/** The override's bounds: below 32 the receipt's item columns don't fit; above 64 no common printer goes. */
export const MIN_CHARS_PER_LINE = 32;
export const MAX_CHARS_PER_LINE = 64;

export const DEFAULT_PRINTER_SETTINGS: PrinterSettings = {
  connection: 'NONE',
  bluetoothAddress: null,
  bluetoothName: null,
  usbDeviceName: null,
  usbVendorId: null,
  usbProductId: null,
  usbName: null,
  host: null,
  port: DEFAULT_LAN_PORT,
  paper: 'MM_80',
  charsPerLine: null,
  cut: true,
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** Anything (stored JSON, possibly from an older build) → valid settings; unknown / bad values fall back to defaults. */
export function normalizePrinterSettings(raw: unknown): PrinterSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const connection: PrinterConnection = o.connection === 'BLUETOOTH' || o.connection === 'USB' || o.connection === 'LAN' ? o.connection : 'NONE';
  const port = int(o.port);
  const cpl = int(o.charsPerLine);
  return {
    connection,
    bluetoothAddress: str(o.bluetoothAddress),
    bluetoothName: str(o.bluetoothName),
    usbDeviceName: str(o.usbDeviceName),
    usbVendorId: int(o.usbVendorId),
    usbProductId: int(o.usbProductId),
    usbName: str(o.usbName),
    host: str(o.host),
    port: port !== null && port >= 1 && port <= 65535 ? port : DEFAULT_LAN_PORT,
    paper: o.paper === 'MM_58' ? 'MM_58' : 'MM_80',
    charsPerLine: cpl !== null && cpl >= MIN_CHARS_PER_LINE && cpl <= MAX_CHARS_PER_LINE ? cpl : null,
    cut: o.cut !== false,
  };
}

/** The printed receipt's width in characters: the override, else from the paper. */
export function printerWidthChars(s: Pick<PrinterSettings, 'paper' | 'charsPerLine'>): number {
  return s.charsPerLine ?? PAPER_CHARS[s.paper];
}

/** The chosen connection has everything it needs (a device / an address). */
export function printerConfigured(s: PrinterSettings): boolean {
  switch (s.connection) {
    case 'BLUETOOTH':
      return s.bluetoothAddress !== null;
    case 'USB':
      return s.usbDeviceName !== null || (s.usbVendorId !== null && s.usbProductId !== null);
    case 'LAN':
      return s.host !== null;
    default:
      return false;
  }
}

/** "Bluetooth · RPP02N" / "USB · XP-80C" / "Network · 192.168.1.50:9100" / "None". */
export function describePrinter(s: PrinterSettings): string {
  switch (s.connection) {
    case 'BLUETOOTH':
      return `Bluetooth · ${s.bluetoothName ?? s.bluetoothAddress ?? 'no printer chosen'}`;
    case 'USB':
      return `USB · ${s.usbName ?? s.usbDeviceName ?? 'no printer chosen'}`;
    case 'LAN':
      return s.host ? `Network · ${s.host}:${s.port}` : 'Network · no address';
    default:
      return 'None';
  }
}

// An IPv4 address or a host name (letters, digits, dots, hyphens). The tablet resolves names through its Wi-Fi's DNS.
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** Typed host / port / chars-per-line → values, or the first problem as a message. */
export function parseLanTarget(hostInput: string, portInput: string): { host: string; port: number } | { error: string } {
  const host = hostInput.trim();
  if (!host) return { error: 'Enter the printer’s IP address (e.g. 192.168.1.50).' };
  if (!HOST_RE.test(host)) return { error: 'That is not an IP address or host name.' };
  const portText = portInput.trim();
  const port = portText === '' ? DEFAULT_LAN_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'The port must be a number from 1 to 65535 (usually 9100).' };
  return { host, port };
}

export function parseCharsPerLine(input: string): { value: number | null } | { error: string } {
  const t = input.trim();
  if (t === '') return { value: null };
  const n = Number(t);
  if (!Number.isInteger(n) || n < MIN_CHARS_PER_LINE || n > MAX_CHARS_PER_LINE) {
    return { error: `Characters per line: ${MIN_CHARS_PER_LINE}–${MAX_CHARS_PER_LINE}, or blank for the paper’s default.` };
  }
  return { value: n };
}

/** Word wrap at `w` (a word longer than the line is cut) — the same rule as the receipt's text layout. */
function wrapAt(text: string, w: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > w) {
    const cut = rest.lastIndexOf(' ', w);
    const end = cut > 0 ? cut : w;
    out.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  out.push(rest);
  return out;
}

/** The Settings → Test print page: a ruler at the printer's width, a wrapped long line, the ₱ fold. */
export function testPrintLines(s: PrinterSettings, terminalName: string | null, at: Date = new Date()): string[] {
  const w = printerWidthChars(s);
  const center = (t: string) => (t.length >= w ? t : ' '.repeat(Math.floor((w - t.length) / 2)) + t);
  let ruler = '';
  for (let i = 1; i <= w; i++) ruler += String(i % 10);
  const body = [
    `Printer: ${describePrinter(s)}`,
    `Paper: ${s.paper === 'MM_58' ? '58 mm' : '80 mm'}, ${w} characters per line`,
    ...(terminalName ? [`Terminal: ${terminalName}`] : []),
    `Printed: ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
  ];
  return [
    center('PRINTER TEST'),
    center('GamotERP POS'),
    '-'.repeat(w),
    ...body.flatMap((l) => wrapAt(l, w)),
    '-'.repeat(w),
    ruler,
    ...wrapAt('This long line should wrap onto the next line at the edge of the paper without cutting words in half.', w),
    'Total ₱1,234.56'.padStart(w),
    '-'.repeat(w),
    center('If the ruler fits on one line,'),
    center('the width is right.'),
  ];
}
