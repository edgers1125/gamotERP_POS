// Print Z by hand (owner decision 2026-12-05): the confirm text + the manager / owner approval with their offline PIN
// (src/bir/zApproval.ts — the journal export's gate). Only after approval does the Readings screen record the MANUAL Z.
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { manualZConfirmText } from '../../bir/readings';
import { verifyZApprover, zApprovers, type ZApprover } from '../../bir/zApproval';
import { makeStyles } from '../../ui/brandTheme';
import { Banner, Button, TextField } from '../../ui/components';
import { spacing } from '../../ui/theme';
import { Sheet } from '../sale/ui';
import { errorMessage } from '../shell/format';

export function ManualZDialog({
  visible,
  day,
  onCancel,
  onApproved,
}: {
  visible: boolean;
  day: string;
  onCancel: () => void;
  onApproved: (approver: ZApprover) => void;
}) {
  const styles = useStyles();
  const [approvers, setApprovers] = useState<ZApprover[] | null>(null);
  const [approverId, setApproverId] = useState<number | null>(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Mounted only while open (the screen renders it conditionally), so every opening starts empty.
  useEffect(() => {
    zApprovers()
      .then((list) => {
        setApprovers(list);
        if (list.length === 1) setApproverId(list[0]!.userId);
      })
      .catch(() => setApprovers([]));
  }, []);

  const submit = async () => {
    if (approverId === null) return;
    setBusy(true);
    setError(null);
    try {
      const a = await verifyZApprover(approverId, pin);
      onApproved(a);
    } catch (e) {
      setError(errorMessage(e, 'The PIN could not be checked.'));
    } finally {
      setPin('');
      setBusy(false);
    }
  };

  return (
    <Sheet
      visible={visible}
      title={`Print the Z-reading for ${day}?`}
      onClose={onCancel}
      footer={
        <View style={styles.footer}>
          <Button title="Cancel" variant="secondary" onPress={onCancel} disabled={busy} style={styles.footerButton} />
          <Button
            title="Approve and print Z"
            onPress={() => void submit()}
            loading={busy}
            disabled={approverId === null || !/^\d{4,6}$/.test(pin)}
            style={styles.footerButton}
          />
        </View>
      }
    >
      <Text style={styles.lead}>{manualZConfirmText(day)}</Text>
      <Text style={styles.caption}>{"A Z-reading can't be undone. A manager or the owner approves it with their PIN."}</Text>
      {approvers && approvers.length > 0 ? (
        <View style={styles.chips}>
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
      ) : approvers ? (
        <Text style={styles.caption}>
          No one on this tablet may approve a Z-reading yet: a manager who may approve voids signs in here once with their
          password and sets an offline PIN.
        </Text>
      ) : null}
      <TextField
        label="PIN"
        value={pin}
        onChangeText={(v) => setPin(v.replace(/\D/g, '').slice(0, 6))}
        keyboardType="number-pad"
        secureTextEntry
        maxLength={6}
        editable={!busy && approverId !== null}
      />
      {error ? <Banner kind="danger" message={error} style={styles.topGap} /> : null}
    </Sheet>
  );
}

const useStyles = makeStyles((c, t) => ({
  lead: { ...t.bodyStrong, color: c.text, marginBottom: spacing.sm },
  caption: { ...t.caption, marginBottom: spacing.md },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginBottom: spacing.md },
  topGap: { marginTop: spacing.md },
  footer: { flexDirection: 'row', gap: spacing.md, justifyContent: 'flex-end' },
  footerButton: { minWidth: 160 },
}));
