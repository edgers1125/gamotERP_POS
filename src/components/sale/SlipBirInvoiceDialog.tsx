// Order slips (src/sale/orderSlip.ts; docs/claude/order-slips.md): "BIR invoice no." — records the number of the BIR
// invoice the company issued separately for an order slip (PUT /pos/sales/:batch_id/bir-invoice-number). Online and
// with a password sign-in only (cashier session). Blank clears it. Saved on the slip's receipt snapshot so reprints
// show it.
import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Text, View } from 'react-native';

import { api } from '../../api/client';
import { cashierSession } from '../../auth/cashierSession';
import { birInvoiceNumberInput } from '../../sale/orderSlip';
import { rememberSlipBirInvoiceNumber } from '../../sale/receipt';
import { useSyncStatus } from '../../sync/syncEngine';
import { Banner, Button, TextField } from '../../ui/components';
import { makeStyles } from '../../ui/brandTheme';
import { radius, shadow, spacing } from '../../ui/theme';
import { errorMessage } from '../shell/format';
import { tillTouch } from './ui';

export interface SlipBirInvoiceTarget {
  clientUuid: string;
  batchId: number;
  slipNumber: string;
  current: string | null;
}

export function SlipBirInvoiceDialog({ target, onClose, onSaved }: { target: SlipBirInvoiceTarget | null; onClose: () => void; onSaved: () => void }) {
  const styles = useStyles();
  const online = useSyncStatus((s) => s.online);
  // Mounted per target (the caller keys it), so the field starts from the current number.
  const [value, setValue] = useState(target?.current ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!target) return;
    const parsed = birInvoiceNumberInput(value);
    if ('error' in parsed) return setError(parsed.error);
    if (!online) return setError('Needs a connection.');
    if (!cashierSession.isOnlineSession()) return setError('Sign in with your password (not the PIN) to record it.');
    setSaving(true);
    setError(null);
    try {
      const res = await api.setSlipBirInvoiceNumber(target.batchId, parsed.value);
      await rememberSlipBirInvoiceNumber(target.clientUuid, res.bir_invoice_issued_number ?? null);
      onSaved();
      onClose();
    } catch (e) {
      setError(errorMessage(e, 'The BIR invoice number could not be saved.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={!!target} transparent animationType="fade" onRequestClose={saving ? () => undefined : onClose}>
      <KeyboardAvoidingView behavior="height" style={styles.backdrop} onStartShouldSetResponderCapture={tillTouch}>
        <View style={styles.dialog}>
          <Text style={styles.title}>BIR invoice no.</Text>
          <Text style={styles.subtitle}>
            Order slip {target?.slipNumber ?? ''}: the number of the BIR invoice issued for it separately. Leave blank to clear.
          </Text>
          <TextField label="BIR invoice no." value={value} onChangeText={setValue} autoCapitalize="characters" maxLength={40} />
          {error ? <Banner kind="danger" message={error} style={styles.gap} /> : null}
          <View style={styles.buttons}>
            <Button title="Cancel" variant="secondary" onPress={onClose} disabled={saving} style={styles.flex} />
            <Button title="Save" onPress={() => void save()} loading={saving} style={styles.flex} />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const useStyles = makeStyles((c, t) => ({
  backdrop: { flex: 1, backgroundColor: c.backdrop, alignItems: 'center', justifyContent: 'center', padding: spacing.lg },
  dialog: { width: '100%', maxWidth: 480, backgroundColor: c.surface, borderRadius: radius.lg, padding: spacing.xl, ...shadow.sheet },
  title: { ...t.title, marginBottom: spacing.xs },
  subtitle: { ...t.body, color: c.muted, marginBottom: spacing.lg },
  gap: { marginTop: spacing.md },
  buttons: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.lg },
  flex: { flex: 1 },
}));
