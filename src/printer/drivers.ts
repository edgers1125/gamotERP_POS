// One EscPosDriver per transport, over the local PosPrinter module (modules/pos-printer). See docs/claude/printer.md.
//   * Bluetooth / USB: the link is kept open between receipts (a Bluetooth connect takes 1–3 s); a write on a link that
//     died (printer switched off and on) fails at once, so it reconnects and retries ONCE.
//   * LAN: one TCP connection per receipt (connect → write → close) — raw port 9100 printers expect a job per
//     connection, and a write on a half-dead idle socket can "succeed" while nothing prints.
// Calls on one driver run one at a time (a status check never interleaves with a print).
import PosPrinter, { type PosPrinterKind, type PosPrinterUsbDevice } from '../../modules/pos-printer';

import type { PrinterSettings } from './printerConfig';
import type { EscPosDriver } from './printer';

const CONNECT_TIMEOUT_MS = 5000;

/** Whether this build has the printer module (false in Expo Go / an older dev build). */
export function printerModuleAvailable(): boolean {
  return PosPrinter !== null;
}

function nativeModule() {
  if (!PosPrinter) throw new Error('This app build has no printer support — install the latest POS app.');
  return PosPrinter;
}

/**
 * The chosen USB printer as attached now: by deviceName, else by vendor + product id (deviceName changes on re-plug).
 * When the ids are saved, a deviceName match must have them too — after a re-plug another bulk device can get the
 * printer's old /dev/bus/usb path.
 */
export async function findUsbPrinter(s: PrinterSettings): Promise<PosPrinterUsbDevice | null> {
  const list = await nativeModule().listUsbDevices();
  const hasIds = s.usbVendorId !== null && s.usbProductId !== null;
  const sameIds = (d: PosPrinterUsbDevice) => d.vendorId === s.usbVendorId && d.productId === s.usbProductId;
  return (
    list.find((d) => d.deviceName === s.usbDeviceName && (!hasIds || sameIds(d))) ??
    (hasIds ? list.find(sameIds) : undefined) ??
    null
  );
}

function serial(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>) => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };
}

class NativeDriver implements EscPosDriver {
  private readonly queue = serial();

  constructor(
    private readonly kind: PosPrinterKind,
    private readonly target: () => Promise<string>,
    private readonly port: number,
    private readonly perJob: boolean,
  ) {}

  private async connect(): Promise<void> {
    await nativeModule().connect(this.kind, await this.target(), this.port, CONNECT_TIMEOUT_MS);
  }

  isConnected(): Promise<boolean> {
    return this.queue(async () => {
      try {
        await this.connect();
        if (this.perJob) await nativeModule().disconnect();
        return true;
      } catch {
        return false;
      }
    });
  }

  write(bytes: Uint8Array): Promise<void> {
    return this.queue(async () => {
      const m = nativeModule();
      try {
        await this.connect();
        try {
          await m.write(bytes);
        } catch (e) {
          if (this.perJob) throw e;
          // The kept link had died (the native write closed it): one fresh connection, one retry.
          await this.connect();
          await m.write(bytes);
        }
      } finally {
        if (this.perJob) await m.disconnect().catch(() => undefined);
      }
    });
  }
}

/** The driver for the saved settings, or null (no printer chosen / no printer module in this build). */
export function createPrinterDriver(s: PrinterSettings): EscPosDriver | null {
  if (!PosPrinter) return null;
  switch (s.connection) {
    case 'BLUETOOTH': {
      const address = s.bluetoothAddress;
      return address ? new NativeDriver('BLUETOOTH', async () => address, 0, false) : null;
    }
    case 'USB': {
      if (!s.usbDeviceName && (s.usbVendorId === null || s.usbProductId === null)) return null;
      return new NativeDriver(
        'USB',
        async () => {
          const device = await findUsbPrinter(s);
          if (!device) throw new Error('The USB printer is not plugged in.');
          // Granted automatically on attach once the owner ticked "Always" (plugins/withUsbPrinterAttach.js);
          // otherwise lost on re-plug / restart and the system dialog appears once more.
          if (!device.hasPermission && !(await nativeModule().requestUsbPermission(device.deviceName))) {
            throw new Error('USB permission for the printer was not given.');
          }
          return device.deviceName;
        },
        0,
        false,
      );
    }
    case 'LAN': {
      const host = s.host;
      return host ? new NativeDriver('LAN', async () => host, s.port, true) : null;
    }
    default:
      return null;
  }
}

/** Closes any open printer link (before switching printers). */
export async function disconnectPrinter(): Promise<void> {
  await PosPrinter?.disconnect().catch(() => undefined);
}
