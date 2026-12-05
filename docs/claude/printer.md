# Receipt printer — notes for Claude

Core rules: ../../CLAUDE.md (read first). Paths are relative to the repo root (gamotERP_POS).

## File map

- `modules/pos-printer/` — local Expo module (Kotlin `PosPrinterModule.kt`): Bluetooth bonded list + SPP connect, USB
  list + permission dialog + bulk-out, LAN raw TCP; `connect` / `write` / `isConnected` / `disconnect`. JS types:
  `src/PosPrinter.types.ts`. Manifest entries (BLUETOOTH / BLUETOOTH_ADMIN maxSdk 30, BLUETOOTH_CONNECT, optional
  bluetooth / usb.host features): `android/src/main/AndroidManifest.xml`; `app.json` `android.permissions` also lists
  BLUETOOTH_CONNECT
- `src/printer/printer.ts` — the `ReceiptPrinter` seam (contracts.ts): `setPrinterDriver(driver, { cut })`, `printer`
- `src/printer/escpos.ts` — pure: `escPosFromLines(lines, { cut })`, `toPrinterText` (codepage-safe ASCII)
- `src/printer/printerConfig.ts` — pure: `PrinterSettings`, defaults, `normalizePrinterSettings`, `printerWidthChars`,
  `parseLanTarget`, `parseCharsPerLine`, `testPrintLines`
- `src/printer/drivers.ts` — `createPrinterDriver(settings)` (one `EscPosDriver` per transport), `findUsbPrinter`
  (by deviceName — only if the saved vendor/product ids match too — else by vendor + product id)
- `plugins/withUsbPrinterAttach.js` (registered in `app.json` plugins) — MainActivity `USB_DEVICE_ATTACHED`
  intent-filter + meta-data → generated `res/xml/pos_usb_device_filter.xml` (class 7 + a few vendor:product pairs);
  also sets MainActivity `launchMode="singleTask"` (Expo's template default)
- `src/printer/printerSettings.ts` — storage (expo-secure-store), `initPrinter` (App.tsx), `savePrinterSettings`,
  `currentPrinterWidth`, Bluetooth permission (`ensureBluetoothPermission`), lists, `testPrint`
- `src/components/settings/ReceiptPrinterSettings.tsx` — Settings → "Receipt printer" group;
  `src/components/settings/SettingsGroup.tsx` — the Settings `Group` / `Line` blocks
- `src/sale/receipt.ts` `receiptTextLines(r, widthChars?)` — the text receipt; `src/screens/ReceiptScreen.tsx` prints it (a reprint is
  journaled first — `localStore.recordReprint`, docs/claude/bir-readings.md); `src/screens/BirReadingsScreen.tsx` prints
  X / Z readings and their reprints with the same `printer.printText`
- `scripts/printer-selftest.ts` — width, settings, encoding, the real receipt at 32 / 48 columns

## Rules

- **Any generic ESC/POS printer, no model list.** Only ESC @, ESC t 0 (PC437), text, LF and GS V 66 0 (partial cut,
  Settings "Cut / Don't cut") are sent. No model-specific commands, no graphics (the logo / VOID watermark stay
  on-screen only — the VOID banner is text).
- **Printed width comes from the printer setting**, never from the server: 58 mm → 32 characters, 80 mm → 48 (Font A),
  or the "Characters per line" override (32–64; below 32 the item columns don't fit). `receipt_settings.paper_width`
  is only the on-screen receipt's default and the fallback when no width is passed. The receipt data is
  width-agnostic; `receiptTextLines` wraps long names / addresses (word wrap, a too-long word is cut).
- **Codepage-safe text:** everything is folded to printable ASCII before it is sent (₱ → P, — – · → -, curly quotes,
  ñ → n, é → e…; anything else → "?"). Never send raw UTF-8 to the printer.
- **Settings are a device setting** in expo-secure-store (key `gamoterp_pos.printer_settings`, JSON, normalised on
  read) — like the server URL; readable before the DB opens and kept across a re-enroll (the printer belongs to the
  tablet). Not in the `meta` table and not synced to the server.
- **Transports** (`drivers.ts`): Bluetooth and USB keep one link open between receipts and on a failed write reconnect
  and retry ONCE; LAN opens one TCP connection per receipt (connect → write → close; port 9100 by default). Calls on a
  driver are queued (a status check never interleaves with a print). `isAvailable()` connects (may take a few seconds),
  so the Receipt screen's auto-print works on the first sale after a start.
- **Permissions:** Android 12+ Bluetooth needs "Nearby devices" (BLUETOOTH_CONNECT) — asked from JS
  (`PermissionsAndroid`) when the user taps "Find paired printers" or Test print. Pairing itself is done in Android
  Settings → Bluetooth (the app lists bonded devices only; no scanning, so no BLUETOOTH_SCAN / location). USB: see "USB permission" below.
- **USB permission:** a grant from the "Allow access" dialog (`requestUsbPermission`, skipped when `hasPermission`)
  is forgotten on re-plug / restart. `plugins/withUsbPrinterAttach.js` makes Android ask "Open GamotERP POS to handle
  <printer>?" when a matching printer is attached; the owner ticks **"Always open"** (once per printer, on the tablet)
  → Android grants the permission on every attach, boot included, and no dialog appears at print time. Without
  "Always" (or for a printer the filter doesn't match) the per-print "Allow access" dialog still works. Opening the app
  that way changes nothing (singleTask → `onNewIntent`, no data URI → no deep link / navigation). Never add a bare
  class 255 or vendor-only filter entry for a vendor that also makes other devices (every one would prompt); add an
  unmatched printer as a `vendor-id` + `product-id` pair (decimal).
- **Never blocks selling:** no printer / unreachable → the on-screen receipt is the receipt (rule from the plan); a
  print error shows on the Receipt screen. The Expo Go preview has no module → "no printer support" in Settings.
- Hidden on attendance-only terminals (no receipts there).

## Device-only checks (owner's manual test — nothing native is compiled on the dev machine)

1. Bluetooth: pair a 58 mm printer in Android Settings, Settings → Receipt printer → Bluetooth → Find paired printers
   (the "Nearby devices" prompt on Android 12+) → pick it → Status "Ready" → Test print: the ruler fills exactly one line.
2. Sell → the receipt prints automatically; a long item name and the branch address wrap inside 32 characters; ₱ prints
   as P; the paper is cut (or not, with "Don't cut").
3. Switch the printer off and on, then reprint: it reconnects and prints once (no double receipt).
4. USB (OTG): plug the printer in → "Open GamotERP POS to handle …?" → tick "Always open" → OK (the app opens on the
   screen it was on). Find USB printers → pick it (no Allow dialog) → Test print. Unplug / re-plug, then restart the
   tablet with the printer attached → the next print prints with NO dialog. On the Sell screen with items in the cart,
   re-plug → same screen, cart intact, only one GamotERP POS in Recents. A printer that doesn't bring up the
   "Open …?" prompt isn't in the filter: it still prints via the Allow dialog (report its vendor:product id).
5. LAN: Network → IP + 9100 → Save → Test print; a wrong IP shows "Could not reach the printer…" within ~5 s.
6. 80 mm printer: paper 80 mm → 48-character receipt; try the characters-per-line override (e.g. 42) on a printer whose
   ruler wraps.
7. Order slips (`docs/claude/order-slips.md`): on an ORDER_SLIP terminal the printed slip has ORDER SLIP + "NOT AN
   OFFICIAL INVOICE" (letter-spaced on 80 mm, plain on 58 mm) at the top and the bottom, and no MIN / SN / PTU / provider
   / VAT block.
