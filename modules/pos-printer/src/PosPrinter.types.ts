// JS API of the local `PosPrinter` Expo module (android/src/main/java/com/medsource/gamoterp/posprinter/PosPrinterModule.kt).

export type PosPrinterKind = 'BLUETOOTH' | 'USB' | 'LAN';

export interface PosPrinterBluetoothState {
  supported: boolean;
  enabled: boolean;
}

/** A bonded (paired) Bluetooth device. */
export interface PosPrinterBluetoothDevice {
  name: string;
  /** MAC address, e.g. "66:22:3A:1B:00:01" — what the settings store. */
  address: string;
  /** The Bluetooth class says imaging/printer (many printers report "uncategorized" — list every device). */
  isPrinter: boolean;
}

/** An attached USB device with a bulk-OUT endpoint. */
export interface PosPrinterUsbDevice {
  /** /dev/bus/usb/… — can change after a re-plug (re-found by vendorId + productId). */
  deviceName: string;
  name: string;
  vendorId: number;
  productId: number;
  /** USB printer class (7) interface. */
  isPrinter: boolean;
  hasPermission: boolean;
}

export interface PosPrinterNativeModule {
  bluetoothState(): Promise<PosPrinterBluetoothState>;
  /** Rejects when BLUETOOTH_CONNECT isn't granted (Android 12+) or Bluetooth is off. */
  listBluetoothDevices(): Promise<PosPrinterBluetoothDevice[]>;
  listUsbDevices(): Promise<PosPrinterUsbDevice[]>;
  /** Shows the system USB permission dialog when needed; true = allowed. */
  requestUsbPermission(deviceName: string): Promise<boolean>;
  /** target: MAC address (BLUETOOTH), deviceName (USB) or host (LAN; port used only there). Reuses an open link. */
  connect(kind: PosPrinterKind, target: string, port: number, timeoutMs: number): Promise<void>;
  isConnected(): Promise<boolean>;
  /** Raw bytes on the open connection; a failure closes it. */
  write(data: Uint8Array): Promise<void>;
  disconnect(): Promise<void>;
}
