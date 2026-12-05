// BIR readings (top-bar section "Readings"; docs/claude/bir-readings.md "Screen API"). X / Z readings computed on the
// tablet from its own data, recorded (journal + signed op) BEFORE they print, then printed on the receipt printer; the
// on-screen text is the reading when there is no printer. Past readings can be reprinted (journaled REPRINT). Never
// blocked by selling blocks (CLAUDE.md rule 6) and not on attendance-only terminals (the route isn't registered there).
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';

import type { RootStackParamList } from '../../App';
import { useCashier } from '../auth/cashierSession';
import { runAutoZ } from '../bir/autoZ';
import { resendSummaryText, type ResendSummary } from '../bir/resend';
import { ORDER_SLIP_NO_READINGS, invoiceModeOf } from '../sale/orderSlip';
import type { ZApprover } from '../bir/zApproval';
import { ManualZDialog } from '../components/bir/ManualZDialog';
import { readingQueueSummary, readingRowBadge } from '../components/bir/readingQueue';
import { Chip, Segmented, StatusBadge } from '../components/sale/ui';
import { errorMessage, formatDateTime } from '../components/shell/format';
import type { JournalVerifyResult, LocalReadingRow, ReadingDays, ReadingKind, ReadingPreview } from '../contracts';
import { onLocalStoreEvent } from '../db/events';
import { localStore } from '../db/localStore';
import { printer } from '../printer/printer';
import { currentPrinterWidth, usePrinterSettings } from '../printer/printerSettings';
import { syncEngine, useSyncStatus } from '../sync/syncEngine';
import { Banner, Button, Card, Screen } from '../ui/components';
import { makeStyles } from '../ui/brandTheme';
import { radius, spacing } from '../ui/theme';

type Props = NativeStackScreenProps<RootStackParamList, 'Readings'>;

/** What the text pane shows: the live preview, or a reading just printed / picked from the list. */
type Shown = { title: string; lines: string[] } | null;
type Notice = { kind: 'success' | 'warning' | 'danger'; message: string } | null;

const DOC_LABEL: Record<string, string> = { RECEIPT: 'receipt', X_READING: 'X-reading', Z_READING: 'Z-reading' };

function rowTitle(r: LocalReadingRow): string {
  if (r.type === 'Z_READING') return `Z-reading #${r.z_counter ?? '—'} · ${r.business_date ?? '—'}`;
  if (r.type === 'X_READING') return `X-reading · ${r.business_date ?? '—'}`;
  return `Reprint #${r.print_no ?? '—'} of ${DOC_LABEL[r.document ?? ''] ?? 'document'}`;
}

export function BirReadingsScreen(_props: Props) {
  const styles = useStyles();
  const cashier = useCashier((s) => s.cashier);
  const userId = cashier?.userId ?? null;
  const queue = useSyncStatus((s) => s.readings);
  // Invoice mode (src/sale/orderSlip.ts): an ORDER_SLIP terminal has no X / Z (past readings, reprints and the journal
  // stay viewable).
  const [slipMode, setSlipMode] = useState(false);
  useEffect(() => {
    void localStore.getBootstrap().then((b) => setSlipMode(invoiceModeOf(b) === 'ORDER_SLIP')).catch(() => undefined);
  }, [queue]);
  const printerChosen = usePrinterSettings((s) => s.settings.connection !== 'NONE');

  const [days, setDays] = useState<ReadingDays | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [mode, setMode] = useState<ReadingKind>('X');
  const [previews, setPreviews] = useState<{ X: ReadingPreview | null; Z: ReadingPreview | null }>({ X: null, Z: null });
  const [history, setHistory] = useState<LocalReadingRow[]>([]);
  const [journal, setJournal] = useState<{ count: number } | null>(null);
  const [resend, setResend] = useState<ResendSummary | null>(null);
  const [verify, setVerify] = useState<JournalVerifyResult | null>(null);
  const [shown, setShown] = useState<Shown>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<null | 'X' | 'Z' | 'verify' | string>(null);
  const [zDialog, setZDialog] = useState(false);

  // Day choices: the days a Z is still needed for (oldest first) + today.
  const dayOptions = useMemo(() => {
    if (!days) return [];
    return [...new Set([...days.openDays, days.today])].sort();
  }, [days]);
  const selectedDate = picked ?? days?.openDays[0] ?? days?.today ?? null;

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const d = await localStore.readingDays();
      const date = picked ?? d.openDays[0] ?? d.today;
      const widthChars = currentPrinterWidth();
      const [x, z, h, j, rs] = await Promise.all([
        localStore.previewReading('X', { businessDate: date, userId, widthChars }),
        localStore.previewReading('Z', { businessDate: date, userId, widthChars }),
        localStore.listReadings({ limit: 50 }),
        localStore.journalSummary(),
        localStore.getResendSummary().catch(() => null),
      ]);
      setDays(d);
      setPreviews({ X: x, Z: z });
      setHistory(h);
      setJournal({ count: j.count });
      setResend(rs);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e, 'The readings could not be computed.'));
    } finally {
      setLoading(false);
    }
  }, [picked, userId]);

  useFocusEffect(
    useCallback(() => {
      void reload();
      void runAutoZ(); // a past day still open closes now (throttled; its Z shows up through the store event)
    }, [reload]),
  );
  // Sales, voids, drawer ops and sync results all change the figures / statuses.
  useEffect(() => onLocalStoreEvent(() => void reload()), [reload]);

  /** Prints recorded lines; returns the note to show and whether it printed (the reading is already recorded either way).
   * `retry` = where to print it again (a Z: "ready to print" above; an X / reprint: Reprint). */
  const printLines = async (lines: string[], what: string, retry: string): Promise<{ notice: Notice; printed: boolean }> => {
    if (!printerChosen) {
      return {
        notice: { kind: 'warning', message: `${what} is recorded. No receipt printer is set up (Settings → Receipt printer) — it is shown on screen.` },
        printed: false,
      };
    }
    try {
      await printer.printText(lines);
      return { notice: { kind: 'success', message: `${what} is recorded and printed.` }, printed: true };
    } catch (e) {
      return {
        notice: {
          kind: 'warning',
          message: `${what} is recorded, but printing failed: ${errorMessage(e, 'printer error')}. It is shown on screen — ${retry} once the printer is back.`,
        },
        printed: false,
      };
    }
  };

  const record = async (kind: ReadingKind, approver?: ZApprover) => {
    if (!selectedDate) return;
    setBusy(kind);
    setNotice(null);
    try {
      const r = await localStore.recordReading(kind, {
        businessDate: selectedDate,
        userId,
        widthChars: currentPrinterWidth(),
        approvedByUserId: approver?.userId ?? null,
        approverName: approver?.name ?? null,
      });
      const what = kind === 'Z' ? `The Z-reading for ${selectedDate}` : `The X-reading for ${selectedDate}`;
      setShown({ title: kind === 'Z' ? `Z-reading · ${selectedDate} (printed)` : `X-reading · ${selectedDate} (printed)`, lines: r.lines });
      // A Z'd day leaves the "Z needed for" list: fall back to the next default day.
      if (kind === 'Z') setPicked(null);
      const out = await printLines(r.lines, what, kind === 'Z' ? 'use "Print" under "ready to print"' : 'use Reprint');
      if (kind === 'Z' && out.printed) await localStore.markReadingPrinted(r.client_uuid).catch(() => undefined);
      setNotice(out.notice);
      syncEngine.syncNow().catch(() => undefined);
    } catch (e) {
      setNotice({ kind: 'danger', message: errorMessage(e, 'The reading could not be recorded.') });
    } finally {
      setBusy(null);
      void reload();
    }
  };

  /** First print of a Z recorded earlier (automatic Z / failed print) — not a reprint, nothing is journaled. */
  const printReady = async (z: ReadingDays['unprintedZ'][number]) => {
    setBusy(z.client_uuid);
    setNotice(null);
    try {
      const out = await printLines(z.lines, `The Z-reading for ${z.business_date}`, 'try "Print" again');
      if (out.printed) await localStore.markReadingPrinted(z.client_uuid);
      setNotice(out.notice);
    } catch (e) {
      setNotice({ kind: 'danger', message: errorMessage(e, 'The Z-reading could not be printed.') });
    } finally {
      setBusy(null);
      void reload();
    }
  };

  const confirmZ = () => {
    if (!selectedDate || !days) return;
    setZDialog(true);
  };

  const reprint = async (row: LocalReadingRow) => {
    if (row.type === 'REPRINT') return;
    setBusy(row.client_uuid);
    setNotice(null);
    try {
      const r = await localStore.recordReprint({ document: row.type, refClientUuid: row.client_uuid, userId, widthChars: currentPrinterWidth() });
      setShown({ title: `${rowTitle(row)} — reprint #${r.payload.print_no}`, lines: r.lines });
      setNotice((await printLines(r.lines, `Reprint #${r.payload.print_no}`, 'use Reprint')).notice);
      syncEngine.syncNow().catch(() => undefined);
    } catch (e) {
      setNotice({ kind: 'danger', message: errorMessage(e, 'The reprint could not be recorded.') });
    } finally {
      setBusy(null);
      void reload();
    }
  };

  const runVerify = async () => {
    setBusy('verify');
    try {
      setVerify(await localStore.verifyJournal());
    } catch (e) {
      setVerify({ ok: false, checked: 0, head: null, problem: { seq: 0, problem: errorMessage(e, 'The journal could not be read.') } });
    } finally {
      setBusy(null);
    }
  };

  const preview = previews[mode];
  const zProblem = previews.Z?.problem ?? null;
  const paneTitle = shown?.title ?? (preview ? `${mode}-reading preview · ${preview.businessDate} (not printed)` : 'Preview');
  const paneLines = shown?.lines ?? preview?.lines ?? [];

  return (
    <Screen title="BIR readings" refreshing={loading} onRefresh={() => void reload()}>
      {loadError ? <Banner kind="danger" message={loadError} style={styles.gap} /> : null}
      {notice ? <Banner kind={notice.kind} message={notice.message} style={styles.gap} /> : null}
      {slipMode ? <Banner kind="info" title="Order slips" message={ORDER_SLIP_NO_READINGS} style={styles.gap} /> : null}
      {days?.autoZPostponed ? <Banner kind="warning" title="Automatic Z-reading waiting" message={days.autoZPostponed} style={styles.gap} /> : null}
      {days?.unprintedZ.map((z) => (
        <View key={z.client_uuid} style={[styles.ready, styles.gap]}>
          <Text style={styles.readyText}>
            Z of {z.business_date} ready to print (Z-reading #{z.z_counter} — recorded, not printed yet).
          </Text>
          <Button
            title="Print"
            compact
            onPress={() => void printReady(z)}
            loading={busy === z.client_uuid}
            disabled={!!busy && busy !== z.client_uuid}
          />
          <Button title="View" variant="ghost" compact onPress={() => setShown({ title: `Z-reading #${z.z_counter} · ${z.business_date}`, lines: z.lines })} />
        </View>
      ))}

      <View style={styles.columns}>
        <View style={styles.column}>
          <Card title="Business day" style={styles.gap}>
            {days && days.openDays.length > 0 ? (
              <Text style={styles.caption}>Z-reading needed for: {days.openDays.join(', ')} (oldest first).</Text>
            ) : null}
            {days?.lastZ ? (
              <Text style={styles.caption}>
                Last Z-reading: #{days.lastZ.z_counter} · {days.lastZ.business_date}
              </Text>
            ) : days ? (
              <Text style={styles.caption}>No Z-reading yet on this terminal.</Text>
            ) : null}
            <View style={styles.chips}>
              {dayOptions.map((d) => (
                <Chip
                  key={d}
                  label={d === days?.today ? `${d} (today)` : d}
                  selected={d === selectedDate}
                  onPress={() => {
                    setPicked(d);
                    setShown(null);
                  }}
                  disabled={!!busy}
                />
              ))}
            </View>
            <View style={styles.actions}>
              <Button
                title="Print X-reading"
                variant="secondary"
                onPress={() => void record('X')}
                loading={busy === 'X'}
                disabled={slipMode || !selectedDate || (!!busy && busy !== 'X')}
                style={styles.action}
              />
              <Button
                title="Print Z-reading"
                onPress={confirmZ}
                loading={busy === 'Z'}
                disabled={slipMode || !selectedDate || !!zProblem || !cashier || (!!busy && busy !== 'Z')}
                style={styles.action}
              />
            </View>
            {zProblem ? <Banner kind="info" title="Z-reading not available" message={zProblem} style={styles.topGap} /> : null}
            <Text style={styles.caption}>
              An X-reading changes nothing. Each business day with sales is closed automatically by a Z-reading after midnight.
              Print Z-reading closes today early (manager or owner approval): selling stops for the rest of the day and resumes at midnight.
            </Text>
          </Card>

          <Card title="Sending to the server" style={styles.gap}>
            <Text style={styles.body}>{readingQueueSummary(queue)}</Text>
            {queue.lastError ? <Text style={styles.errorText}>Last error: {queue.lastError}</Text> : null}
            {resendSummaryText(resend) && resend ? (
              <Text style={styles.caption}>
                {resendSummaryText(resend)} ({formatDateTime(resend.at)})
              </Text>
            ) : null}
            <Text style={styles.caption}>Readings and reprints are kept on this tablet and sent in the background; they never stop selling.</Text>
          </Card>

          <Card title="Device journal" style={styles.gap}>
            <Text style={styles.body}>{journal ? `${journal.count} entr${journal.count === 1 ? 'y' : 'ies'} on this tablet.` : '…'}</Text>
            <Button title="Verify journal" variant="secondary" onPress={() => void runVerify()} loading={busy === 'verify'} disabled={!!busy && busy !== 'verify'} style={styles.verify} />
            {verify ? (
              verify.ok ? (
                <Banner
                  kind="success"
                  title="Journal intact"
                  message={`${verify.checked} entr${verify.checked === 1 ? 'y' : 'ies'} checked${verify.head ? ` · last #${verify.head.seq} · ${verify.head.hash.slice(0, 16)}…` : ''}.`}
                  style={styles.topGap}
                />
              ) : (
                <Banner
                  kind="danger"
                  title="Journal check failed"
                  message={`${verify.problem ? `Entry #${verify.problem.seq}: ${verify.problem.problem}` : 'Unknown problem'} (${verify.checked} checked before it). Report this to a manager.`}
                  style={styles.topGap}
                />
              )
            ) : null}
          </Card>
        </View>

        <View style={styles.column}>
          <Card
            title={paneTitle}
            right={
              shown ? (
                <Button title="Back to preview" variant="ghost" compact onPress={() => setShown(null)} />
              ) : (
                <Segmented
                  options={[
                    { value: 'X', label: 'X' },
                    { value: 'Z', label: 'Z' },
                  ]}
                  value={mode}
                  onChange={setMode}
                />
              )
            }
            style={styles.gap}
          >
            {!shown && preview && preview.warnings.length > 0 ? (
              <Banner kind="warning" message={preview.warnings.join('\n')} style={styles.gap} />
            ) : null}
            {!shown && preview && preview.lateEntries.length > 0 ? (
              <Text style={styles.caption}>
                {preview.lateEntries.length} late document{preview.lateEntries.length === 1 ? '' : 's'} (from a day already closed) counted on this reading.
              </Text>
            ) : null}
            <ScrollView horizontal style={styles.paper} contentContainerStyle={styles.paperContent}>
              <Text style={styles.mono} selectable>
                {paneLines.length > 0 ? paneLines.join('\n') : 'Nothing to show yet.'}
              </Text>
            </ScrollView>
          </Card>
        </View>
      </View>

      <Card title="Past readings and reprints" style={styles.gap}>
        {history.length === 0 ? (
          <Text style={styles.empty}>No reading has been printed on this tablet yet.</Text>
        ) : (
          history.map((r) => {
            const badge = readingRowBadge(r, queue.serverNotReady);
            const flags = r.result?.exceptions ?? [];
            return (
              <View key={r.client_uuid} style={styles.row}>
                <View style={styles.rowMain}>
                  <Text style={styles.rowTitle}>{rowTitle(r)}</Text>
                  <Text style={styles.caption}>{formatDateTime(r.created_at)}</Text>
                  {flags.map((x, i) => (
                    <Text key={i} style={styles.caption}>
                      {x.kind}: {x.message}
                    </Text>
                  ))}
                  {r.status === 'REJECTED' && (r.result?.error || r.last_error) ? <Text style={styles.errorText}>{r.result?.error ?? r.last_error}</Text> : null}
                </View>
                <StatusBadge label={badge.label} tone={badge.tone} />
                <View style={styles.rowActions}>
                  <Button title="View" variant="ghost" compact onPress={() => setShown({ title: rowTitle(r), lines: r.printed_text.split('\n') })} />
                  {r.type !== 'REPRINT' ? (
                    <Button
                      title="Reprint"
                      variant="secondary"
                      compact
                      onPress={() => void reprint(r)}
                      loading={busy === r.client_uuid}
                      disabled={!!busy && busy !== r.client_uuid}
                    />
                  ) : null}
                </View>
              </View>
            );
          })
        )}
      </Card>

      {selectedDate && zDialog ? (
        <ManualZDialog
          visible
          day={selectedDate}
          onCancel={() => setZDialog(false)}
          onApproved={(approver) => {
            setZDialog(false);
            void record('Z', approver);
          }}
        />
      ) : null}
    </Screen>
  );
}

const useStyles = makeStyles((c, t) => ({
  gap: { marginBottom: spacing.lg },
  topGap: { marginTop: spacing.md },
  columns: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.lg },
  column: { flexGrow: 1, flexBasis: 380, minWidth: 0 },
  body: { ...t.body, color: c.text, marginBottom: spacing.sm },
  caption: { ...t.caption, marginTop: spacing.xs },
  errorText: { ...t.caption, color: c.danger, marginTop: spacing.xs },
  empty: { ...t.body, color: c.muted, paddingVertical: spacing.md },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginVertical: spacing.md },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  action: { flexGrow: 1, flexBasis: 180, minHeight: 52 },
  verify: { alignSelf: 'flex-start', minWidth: 200 },
  paper: {
    backgroundColor: c.surfaceMuted,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
  },
  paperContent: { padding: spacing.lg },
  // The reading as printed: fixed-width columns (Android's monospace face, as ReceiptView uses).
  mono: { fontFamily: 'monospace', fontSize: 13, lineHeight: 18, color: c.text },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  rowMain: { flex: 1, minWidth: 200 },
  rowTitle: { ...t.bodyStrong },
  rowActions: { flexDirection: 'row', gap: spacing.sm },
  ready: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  readyText: { ...t.bodyStrong, color: c.text, flex: 1, minWidth: 220 },
}));
