// The receipt printer chosen in Settings → Receipt printer: stored on the device, installed as the printer driver.
// Storage: expo-secure-store (like the server URL, src/config/serverConfig.ts) — a device setting, readable before the
// database opens, and kept across a re-enroll (the printer is the tablet's hardware, not the terminal's). Not secret.
// See docs/claude/printer.md.
import * as SecureStore from 'expo-secure-store';
import { PermissionsAndroid, Platform } from 'react-native';
import { create } from 'zustand';

import PosPrinter, { type PosPrinterBluetoothDevice, type PosPrinterUsbDevice } from '../../modules/pos-printer';
import { createPrinterDriver, disconnectPrinter, printerModuleAvailable } from './drivers';
import { printer, setPrinterDriver } from './printer';
import { DEFAULT_PRINTER_SETTINGS, normalizePrinterSettings, printerWidthChars, testPrintLines, type PrinterSettings } from './printerConfig';

const KEY = 'gamoterp_pos.printer_settings';

export interface PrinterSettingsState {
  settings: PrinterSettings;
  loaded: boolean;
}

export const usePrinterSettings = create<PrinterSettingsState>()(() => ({ settings: DEFAULT_PRINTER_SETTINGS, loaded: false }));

function install(settings: PrinterSettings): void {
  setPrinterDriver(createPrinterDriver(settings), { cut: settings.cut });
}

let loading: Promise<void> | null = null;

/** App start (App.tsx): reads the saved printer and installs its driver. Safe to call more than once. */
export function initPrinter(): Promise<void> {
  loading ??= (async () => {
    let settings = DEFAULT_PRINTER_SETTINGS;
    try {
      const raw = await SecureStore.getItemAsync(KEY);
      if (raw) settings = normalizePrinterSettings(JSON.parse(raw));
    } catch {
      settings = DEFAULT_PRINTER_SETTINGS;
    }
    install(settings);
    usePrinterSettings.setState({ settings, loaded: true });
  })();
  return loading;
}

/** Saves the settings and swaps the driver (closing the old printer link). */
export async function savePrinterSettings(next: PrinterSettings): Promise<PrinterSettings> {
  const settings = normalizePrinterSettings(next);
  await SecureStore.setItemAsync(KEY, JSON.stringify(settings));
  await disconnectPrinter();
  install(settings);
  usePrinterSettings.setState({ settings, loaded: true });
  return settings;
}

/** Characters per printed line for the chosen printer (58 mm → 32, 80 mm → 48, or the override). */
export function currentPrinterWidth(): number {
  return printerWidthChars(usePrinterSettings.getState().settings);
}

export { printerModuleAvailable };

/**
 * Android 12+ "Nearby devices" (BLUETOOTH_CONNECT) — asked before listing / using a Bluetooth printer. Throws a message
 * the screen shows when it is refused. Android 11 and older: the install-time BLUETOOTH permission covers it.
 */
export async function ensureBluetoothPermission(): Promise<void> {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 31) return;
  const perm = PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT;
  if (await PermissionsAndroid.check(perm)) return;
  const result = await PermissionsAndroid.request(perm, {
    title: 'Bluetooth printer',
    message: 'GamotERP POS needs "Nearby devices" to print receipts on a Bluetooth printer.',
    buttonPositive: 'Allow',
  });
  if (result === PermissionsAndroid.RESULTS.GRANTED) return;
  if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
    throw new Error('"Nearby devices" is blocked for GamotERP POS — allow it in Android Settings → Apps → GamotERP POS → Permissions.');
  }
  throw new Error('Bluetooth printers need the "Nearby devices" permission.');
}

/** Paired Bluetooth devices, printers first. Pair the printer in Android Settings → Bluetooth first. */
export async function listBluetoothPrinters(): Promise<PosPrinterBluetoothDevice[]> {
  if (!PosPrinter) return [];
  await ensureBluetoothPermission();
  const state = await PosPrinter.bluetoothState();
  if (!state.supported) throw new Error('This tablet has no Bluetooth.');
  if (!state.enabled) throw new Error('Bluetooth is off — turn it on in Android Settings.');
  const list = await PosPrinter.listBluetoothDevices();
  return [...list].sort((a, b) => Number(b.isPrinter) - Number(a.isPrinter) || a.name.localeCompare(b.name));
}

/** Attached USB devices that can take print data, printers first. */
export async function listUsbPrinters(): Promise<PosPrinterUsbDevice[]> {
  if (!PosPrinter) return [];
  const list = await PosPrinter.listUsbDevices();
  return [...list].sort((a, b) => Number(b.isPrinter) - Number(a.isPrinter) || a.name.localeCompare(b.name));
}

/** The system USB permission dialog for a device (no-op when already allowed). */
export async function requestUsbPermission(deviceName: string): Promise<boolean> {
  if (!PosPrinter) return false;
  return PosPrinter.requestUsbPermission(deviceName);
}

/** Can the chosen printer be reached right now? */
export function checkPrinter(): Promise<boolean> {
  return printer.isAvailable();
}

/** Prints the test page on the chosen printer; throws the reason when it can't. */
export async function testPrint(terminalName: string | null): Promise<void> {
  const { settings } = usePrinterSettings.getState();
  if (settings.connection === 'BLUETOOTH') await ensureBluetoothPermission();
  await printer.printText(testPrintLines(settings, terminalName));
}
