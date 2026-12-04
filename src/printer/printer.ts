// Receipt printer seam (contracts.ts ReceiptPrinter). The driver for the printer chosen in Settings → Receipt printer
// (Bluetooth / USB / LAN, src/printer/drivers.ts) is installed by printerSettings.ts (`initPrinter` at app start, again
// on every settings change). No driver (none chosen, Expo Go) → `isAvailable()` is false and the on-screen receipt
// (always shown) is the receipt. The Receipt screen sends `receiptTextLines(receipt, currentPrinterWidth())` here.
// See docs/claude/printer.md.
import type { ReceiptPrinter } from '../contracts';
import { escPosFromLines } from './escpos';

export { escPosFromLines, toPrinterText } from './escpos';

export interface EscPosDriver {
  /** True when the printer is reachable (connects if needed — may take a few seconds). */
  isConnected(): Promise<boolean>;
  /** Writes raw ESC/POS bytes. */
  write(bytes: Uint8Array): Promise<void>;
}

export interface PrinterDriverOptions {
  /** Send the cut command after each receipt. */
  cut: boolean;
}

let driver: EscPosDriver | null = null;
let options: PrinterDriverOptions = { cut: true };

export function setPrinterDriver(next: EscPosDriver | null, opts?: PrinterDriverOptions): void {
  driver = next;
  if (opts) options = opts;
}

export const printer: ReceiptPrinter = {
  async isAvailable() {
    if (!driver) return false;
    try {
      return await driver.isConnected();
    } catch {
      return false;
    }
  },
  async printText(lines: string[]) {
    if (!driver) throw new Error('No receipt printer is set up (Settings → Receipt printer) — the receipt is on screen.');
    await driver.write(escPosFromLines(lines, { cut: options.cut }));
  },
};
