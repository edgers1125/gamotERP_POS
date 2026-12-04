// Settings → "Receipt printer": connection (none / Bluetooth / USB / network), the device or address, paper width,
// optional characters per line, cut, Check + Test print. Any generic ESC/POS printer. A device setting, saved on the
// tablet (src/printer/printerSettings.ts); not shown on an attendance-only terminal. See docs/claude/printer.md.
import { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import type { PosPrinterBluetoothDevice, PosPrinterUsbDevice } from '../../../modules/pos-printer';
import {
  checkPrinter,
  listBluetoothPrinters,
  listUsbPrinters,
  printerModuleAvailable,
  requestUsbPermission,
  savePrinterSettings,
  testPrint,
  usePrinterSettings,
} from '../../printer/printerSettings';
import {
  DEFAULT_LAN_PORT,
  describePrinter,
  parseCharsPerLine,
  parseLanTarget,
  PAPER_CHARS,
  printerConfigured,
  printerWidthChars,
  type PrinterConnection,
  type PrinterSettings,
} from '../../printer/printerConfig';
import { makeStyles, useThemeColors } from '../../ui/brandTheme';
import { Banner, Button, TextField } from '../../ui/components';
import { spacing } from '../../ui/theme';
import { errorMessage } from '../shell/format';
import { Group, Line } from './SettingsGroup';

type Status = 'none' | 'checking' | 'ready' | 'unreachable';
type Busy = null | 'save' | 'find' | 'check' | 'test';

const CONNECTIONS: { value: PrinterConnection; label: string }[] = [
  { value: 'NONE', label: 'None' },
  { value: 'BLUETOOTH', label: 'Bluetooth' },
  { value: 'USB', label: 'USB' },
  { value: 'LAN', label: 'Network' },
];

export function ReceiptPrinterSettings({ terminalName }: { terminalName: string | null }) {
  const styles = useStyles();
  const c = useThemeColors();
  const settings = usePrinterSettings((s) => s.settings);
  const [status, setStatus] = useState<Status>(() => (printerConfigured(settings) ? 'checking' : 'none'));
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState<{ kind: 'success' | 'danger' | 'info'; text: string } | null>(null);
  const [btDevices, setBtDevices] = useState<PosPrinterBluetoothDevice[] | null>(null);
  const [usbDevices, setUsbDevices] = useState<PosPrinterUsbDevice[] | null>(null);
  const [host, setHost] = useState(settings.host ?? '');
  const [port, setPort] = useState(String(settings.port));
  const [cpl, setCpl] = useState(settings.charsPerLine === null ? '' : String(settings.charsPerLine));
  const native = printerModuleAvailable();

  // Re-sync the typed fields when the stored settings change (load at start, another save) — during render, React's
  // "adjust state when a prop changes" pattern.
  const [shown, setShown] = useState(settings);
  if (shown !== settings) {
    setShown(settings);
    setHost(settings.host ?? '');
    setPort(String(settings.port));
    setCpl(settings.charsPerLine === null ? '' : String(settings.charsPerLine));
  }

  const check = useCallback(async (s: PrinterSettings) => {
    if (!printerConfigured(s)) {
      setStatus('none');
      return;
    }
    setStatus('checking');
    setStatus((await checkPrinter()) ? 'ready' : 'unreachable');
  }, []);

  // Once on opening Settings: is the saved printer reachable?
  useEffect(() => {
    if (!printerConfigured(usePrinterSettings.getState().settings)) return;
    let live = true;
    void checkPrinter().then((ok) => live && setStatus(ok ? 'ready' : 'unreachable'));
    return () => {
      live = false;
    };
  }, []);

  async function save(patch: Partial<PrinterSettings>, success?: string) {
    setBusy('save');
    setMessage(null);
    try {
      const next = await savePrinterSettings({ ...settings, ...patch });
      if (success) setMessage({ kind: 'success', text: success });
      void check(next);
    } catch (e) {
      setMessage({ kind: 'danger', text: errorMessage(e, 'The printer setting could not be saved.') });
    } finally {
      setBusy(null);
    }
  }

  async function run(kind: Exclude<Busy, null>, job: () => Promise<void>) {
    setBusy(kind);
    setMessage(null);
    try {
      await job();
    } catch (e) {
      setMessage({ kind: 'danger', text: errorMessage(e, 'Something went wrong with the printer.') });
    } finally {
      setBusy(null);
    }
  }

  const findBluetooth = () =>
    run('find', async () => {
      const list = await listBluetoothPrinters();
      setBtDevices(list);
      if (list.length === 0) setMessage({ kind: 'info', text: 'No paired devices. Pair the printer in Android Settings → Bluetooth first, then tap Find again.' });
    });

  const findUsb = () =>
    run('find', async () => {
      const list = await listUsbPrinters();
      setUsbDevices(list);
      if (list.length === 0) setMessage({ kind: 'info', text: 'No USB printer found. Plug it in (an OTG adapter may be needed) and tap Find again.' });
    });

  const pickUsb = (d: PosPrinterUsbDevice) =>
    run('save', async () => {
      if (!(await requestUsbPermission(d.deviceName))) throw new Error('USB permission was not given — tap the printer again and choose Allow.');
      const next = await savePrinterSettings({
        ...settings,
        usbDeviceName: d.deviceName,
        usbVendorId: d.vendorId,
        usbProductId: d.productId,
        usbName: d.name,
      });
      setUsbDevices(null);
      setMessage({ kind: 'success', text: `Printer set: ${d.name}` });
      void check(next);
    });

  function saveLan() {
    const parsed = parseLanTarget(host, port);
    if ('error' in parsed) {
      setMessage({ kind: 'danger', text: parsed.error });
      return;
    }
    void save({ host: parsed.host, port: parsed.port }, `Printer set: ${parsed.host}:${parsed.port}`);
  }

  function saveCpl() {
    const parsed = parseCharsPerLine(cpl);
    if ('error' in parsed) {
      setMessage({ kind: 'danger', text: parsed.error });
      return;
    }
    void save({ charsPerLine: parsed.value }, 'Characters per line saved.');
  }

  const doTest = () =>
    run('test', async () => {
      await testPrint(terminalName);
      setStatus('ready');
      setMessage({ kind: 'success', text: 'Test page sent to the printer.' });
    });

  const configured = printerConfigured(settings);
  const statusText =
    settings.connection === 'NONE'
      ? 'No printer — receipts are shown on screen'
      : !configured
        ? 'Choose the printer below'
        : status === 'checking'
          ? 'Checking…'
          : status === 'ready'
            ? 'Ready'
            : status === 'unreachable'
              ? 'Not reachable — is it on and connected?'
              : '—';
  const statusColor = status === 'ready' && configured ? c.success : status === 'unreachable' && configured ? c.danger : undefined;
  const disabled = busy !== null;

  if (!native) {
    return (
      <Group title="Receipt printer">
        <Text style={styles.note}>This app build has no printer support (Expo Go preview) — receipts are shown on screen.</Text>
      </Group>
    );
  }

  return (
    <Group title="Receipt printer">
      {message ? <Banner kind={message.kind} message={message.text} style={styles.banner} /> : null}
      <Line label="Printer" value={describePrinter(settings)} />
      <Line label="Status" value={statusText} color={statusColor} />

      <View style={styles.block}>
        <Text style={styles.label}>Connection</Text>
        <View style={styles.choices}>
          {CONNECTIONS.map((o) => (
            <Button
              key={o.value}
              title={o.label}
              compact
              variant={settings.connection === o.value ? 'primary' : 'secondary'}
              disabled={disabled}
              onPress={() => {
                if (settings.connection === o.value) return;
                setBtDevices(null);
                setUsbDevices(null);
                void save({ connection: o.value });
              }}
            />
          ))}
        </View>
      </View>

      {settings.connection === 'BLUETOOTH' ? (
        <View style={styles.block}>
          <Text style={styles.label}>Bluetooth printer (paired in Android Settings → Bluetooth)</Text>
          <Button title={btDevices ? 'Find again' : 'Find paired printers'} variant="secondary" compact loading={busy === 'find'} disabled={disabled} onPress={findBluetooth} />
          {btDevices?.map((d) => (
            <Button
              key={d.address}
              title={`${d.name}${d.isPrinter ? '' : ' (not a printer?)'} · ${d.address}`}
              variant={d.address === settings.bluetoothAddress ? 'primary' : 'ghost'}
              compact
              disabled={disabled}
              onPress={() => {
                setBtDevices(null);
                void save({ bluetoothAddress: d.address, bluetoothName: d.name }, `Printer set: ${d.name}`);
              }}
            />
          ))}
        </View>
      ) : null}

      {settings.connection === 'USB' ? (
        <View style={styles.block}>
          <Text style={styles.label}>USB printer (plugged into this tablet)</Text>
          <Button title={usbDevices ? 'Find again' : 'Find USB printers'} variant="secondary" compact loading={busy === 'find'} disabled={disabled} onPress={findUsb} />
          {usbDevices?.map((d) => (
            <Button
              key={d.deviceName}
              title={`${d.name}${d.isPrinter ? '' : ' (not a printer?)'}`}
              variant={d.deviceName === settings.usbDeviceName ? 'primary' : 'ghost'}
              compact
              disabled={disabled}
              onPress={() => void pickUsb(d)}
            />
          ))}
        </View>
      ) : null}

      {settings.connection === 'LAN' ? (
        <View style={styles.block}>
          <View style={styles.row}>
            <TextField
              label="Printer IP address"
              value={host}
              onChangeText={setHost}
              placeholder="192.168.1.50"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              containerStyle={styles.grow}
            />
            <TextField
              label="Port"
              value={port}
              onChangeText={setPort}
              placeholder={String(DEFAULT_LAN_PORT)}
              keyboardType="number-pad"
              containerStyle={styles.port}
            />
          </View>
          <Button title="Save address" compact loading={busy === 'save'} disabled={disabled} onPress={saveLan} />
        </View>
      ) : null}

      {settings.connection !== 'NONE' ? (
        <>
          <View style={styles.block}>
            <Text style={styles.label}>Paper width</Text>
            <View style={styles.choices}>
              {(['MM_58', 'MM_80'] as const).map((p) => (
                <Button
                  key={p}
                  title={`${p === 'MM_58' ? '58 mm' : '80 mm'} (${PAPER_CHARS[p]} characters)`}
                  compact
                  variant={settings.paper === p ? 'primary' : 'secondary'}
                  disabled={disabled}
                  onPress={() => settings.paper !== p && void save({ paper: p })}
                />
              ))}
            </View>
          </View>
          <View style={styles.block}>
            <View style={styles.row}>
              <TextField
                label="Characters per line (optional)"
                value={cpl}
                onChangeText={setCpl}
                placeholder={`${PAPER_CHARS[settings.paper]} (from the paper)`}
                keyboardType="number-pad"
                hint="Only if the test page's ruler doesn't fit one line (32–64)."
                containerStyle={styles.grow}
              />
            </View>
            <Button title="Save characters per line" variant="secondary" compact disabled={disabled} onPress={saveCpl} />
          </View>
          <View style={styles.block}>
            <Text style={styles.label}>Cut the paper after each receipt</Text>
            <View style={styles.choices}>
              <Button title="Cut" compact variant={settings.cut ? 'primary' : 'secondary'} disabled={disabled} onPress={() => !settings.cut && void save({ cut: true })} />
              <Button title="Don't cut" compact variant={!settings.cut ? 'primary' : 'secondary'} disabled={disabled} onPress={() => settings.cut && void save({ cut: false })} />
            </View>
          </View>
          <Line label="Printed width" value={`${printerWidthChars(settings)} characters per line`} />
          <View style={styles.buttons}>
            <Button
              title="Check"
              variant="secondary"
              loading={busy === 'check'}
              disabled={disabled || !configured}
              onPress={() => void run('check', () => check(settings))}
              style={styles.flex}
            />
            <Button title="Test print" loading={busy === 'test'} disabled={disabled || !configured} onPress={doTest} style={styles.flex} />
          </View>
        </>
      ) : null}
    </Group>
  );
}

const useStyles = makeStyles((c, t) => ({
  banner: { marginHorizontal: spacing.lg, marginBottom: spacing.md },
  block: {
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: c.border,
  },
  label: { ...t.label },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  grow: { flex: 1 },
  port: { width: 110 },
  note: { ...t.caption, paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
  buttons: {
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: c.border,
  },
  flex: { flex: 1 },
}));
