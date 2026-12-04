// Settings → "Journal export" (B7; docs/claude/bir-readings.md "Journal export"): period (quick chips or YYYY-MM-DD),
// the approving manager + their offline PIN, the passphrase twice, Export (system "save as" → USB / SD / Downloads /
// Drive), and the last export. Not shown on attendance-only tablets. Never selling-gated — works on a revoked tablet.
// The passphrase and PIN live only in this component's state and are cleared after every attempt.
import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useMemo, useState } from 'react';
import { Text, View } from 'react-native';

import { businessDate } from '@shared/business-day';

import { EXPORT_PASSPHRASE_MIN, exportPeriodProblem, passphraseProblem, quickPeriods } from '../../bir/journalExport';
import {
  exportApprovers,
  journalExportAvailable,
  runJournalExport,
  verifyExportApprover,
  type ExportApprover,
} from '../../bir/journalExportService';
import { storageSummaryText } from '../../bir/storageCheck';
import { refreshStorageCheck, useStorageStatus } from '../../bir/storageStatus';
import type { JournalExportStatus } from '../../contracts';
import { localStore } from '../../db/localStore';
import { makeStyles } from '../../ui/brandTheme';
import { Banner, Button, TextField } from '../../ui/components';
import { spacing } from '../../ui/theme';
import { errorMessage, formatDateTime } from '../shell/format';
import { Group, Line } from './SettingsGroup';

export function JournalExportSettings() {
  const styles = useStyles();
  const today = businessDate(new Date());
  const quick = useMemo(() => quickPeriods(today), [today]);
  const [from, setFrom] = useState(quick[1]!.from);
  const [to, setTo] = useState(quick[1]!.to);
  const [approvers, setApprovers] = useState<ExportApprover[]>([]);
  const [approverId, setApproverId] = useState<number | null>(null);
  const [pin, setPin] = useState('');
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [status, setStatus] = useState<JournalExportStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'success' | 'danger' | 'info'; text: string } | null>(null);
  const available = journalExportAvailable();
  const storage = useStorageStatus((s) => s.check);

  const load = useCallback(() => {
    localStore.journalExportStatus().then(setStatus, () => setStatus(null));
    void refreshStorageCheck(); // B6: the "Storage" line is current whenever Settings opens
    exportApprovers().then(
      (list) => {
        setApprovers(list);
        setApproverId((cur) => (cur !== null && list.some((a) => a.userId === cur) ? cur : list.length === 1 ? list[0]!.userId : null));
      },
      () => setApprovers([]),
    );
  }, []);
  useFocusEffect(load);

  const periodProblem = exportPeriodProblem(from.trim(), to.trim(), today);
  const passProblem = pass || pass2 ? passphraseProblem(pass, pass2) : null;
  const ready = available && !busy && approverId !== null && /^\d{4,6}$/.test(pin) && !periodProblem && pass.length > 0 && !passphraseProblem(pass, pass2);

  const doExport = async () => {
    if (approverId === null) return;
    setBusy(true);
    setMessage(null);
    try {
      const approver = await verifyExportApprover(approverId, pin);
      const r = await runJournalExport({
        period: { from: from.trim(), to: to.trim() },
        passphrase: pass,
        passphraseAgain: pass2,
        approver,
        onProgress: setProgress,
      });
      if (r.kind === 'CANCELLED') {
        setMessage({ kind: 'info', text: 'Export cancelled — no file was saved.' });
      } else {
        setMessage({
          kind: 'success',
          text:
            `Saved ${r.fileName} (${Math.max(1, Math.round(r.bytes / 1024))} KB): ${r.entryCount} journal entries, ${r.readings} readings, ` +
            `${r.unsynced} unsynced op(s). File fingerprint ${r.sha256.slice(0, 16)}… (journal entry #${r.journalSeq}). ` +
            'Keep the passphrase with the company’s records — the file can’t be opened without it.',
        });
      }
    } catch (e) {
      setMessage({ kind: 'danger', text: errorMessage(e, 'The export failed.') });
    } finally {
      // Never keep secrets around longer than one attempt.
      setPin('');
      setPass('');
      setPass2('');
      setProgress(null);
      setBusy(false);
      load();
    }
  };

  return (
    <Group title="Journal export">
      <Line
        label="Last export"
        value={status?.lastExportAt ? `${formatDateTime(status.lastExportAt)} · ${status.lastPeriod?.from ?? '?'} to ${status.lastPeriod?.to ?? '?'}` : 'Never'}
      />
      <Line label="Storage" value={storage ? storageSummaryText(storage) : 'Checking…'} />
      {message ? <Banner kind={message.kind} message={message.text} style={styles.banner} /> : null}
      {!available ? (
        <Text style={styles.note}>Journal export needs the POS app build (not available in this preview).</Text>
      ) : null}
      <View style={styles.block}>
        <Text style={styles.label}>Period (business days, Manila)</Text>
        <View style={styles.choices}>
          {quick.map((p) => (
            <Button
              key={p.label}
              title={p.label}
              compact
              variant={from === p.from && to === p.to ? 'primary' : 'secondary'}
              disabled={busy}
              onPress={() => {
                setFrom(p.from);
                setTo(p.to);
              }}
            />
          ))}
        </View>
        <View style={styles.row}>
          <TextField label="From" value={from} onChangeText={setFrom} placeholder="YYYY-MM-DD" autoCapitalize="none" editable={!busy} containerStyle={styles.grow} />
          <TextField label="To" value={to} onChangeText={setTo} placeholder="YYYY-MM-DD" autoCapitalize="none" editable={!busy} containerStyle={styles.grow} />
        </View>
        {periodProblem ? <Text style={styles.error}>{periodProblem}</Text> : null}
      </View>
      <View style={styles.block}>
        <Text style={styles.label}>Approved by (manager’s offline PIN)</Text>
        {approvers.length ? (
          <View style={styles.choices}>
            {approvers.map((a) => (
              <Button
                key={a.userId}
                title={a.name}
                compact
                variant={approverId === a.userId ? 'primary' : 'secondary'}
                disabled={busy}
                onPress={() => setApproverId(a.userId)}
              />
            ))}
          </View>
        ) : (
          <Text style={styles.caption}>
            No one on this tablet may approve an export yet: a manager who may approve voids signs in here once with their
            password and sets an offline PIN.
          </Text>
        )}
        <TextField
          label="PIN"
          value={pin}
          onChangeText={(v) => setPin(v.replace(/\D/g, '').slice(0, 6))}
          keyboardType="number-pad"
          secureTextEntry
          maxLength={6}
          editable={!busy && approverId !== null}
        />
      </View>
      <View style={styles.block}>
        <TextField
          label="Passphrase"
          value={pass}
          onChangeText={setPass}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
          hint={`At least ${EXPORT_PASSPHRASE_MIN} characters. Not saved anywhere — without it the file can’t be opened.`}
        />
        <TextField
          label="Passphrase again"
          value={pass2}
          onChangeText={setPass2}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
          error={pass2 ? passProblem : null}
        />
      </View>
      <View style={styles.buttons}>
        <Button title={progress ?? 'Export journal'} onPress={() => void doExport()} loading={busy} disabled={!ready} style={styles.flex} />
      </View>
      <Text style={styles.note}>
        Writes the period’s journal, readings, hash chain and signed Z checkpoints, plus every op not yet sent, encrypted.
        You pick where it goes (USB, SD card, Downloads, Drive). Export at least monthly and before replacing this tablet.
      </Text>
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
  caption: { ...t.caption },
  error: { ...t.caption, color: c.danger },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  grow: { flex: 1 },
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
