// The Settings screen's building blocks (SettingsScreen, ReceiptPrinterSettings): a white card with an overline title
// (Group) and label/value rows separated by 1px dividers (Line).
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';

import { makeStyles } from '../../ui/brandTheme';
import { radius, shadow, spacing } from '../../ui/theme';

/** A settings-style group: white card, overline section title, rows separated by 1px dividers. */
export function Group({ title, children }: { title: string; children?: ReactNode }) {
  const styles = useStyles();
  return (
    <View style={styles.group}>
      <Text style={styles.groupTitle}>{title}</Text>
      {children}
    </View>
  );
}

export function Line({ label, value, color }: { label: string; value: string; color?: string }) {
  const styles = useStyles();
  return (
    <View style={styles.line}>
      <Text style={styles.lineLabel}>{label}</Text>
      <Text style={[styles.lineValue, color ? { color } : null]} selectable>
        {value}
      </Text>
    </View>
  );
}

const useStyles = makeStyles((c, t) => ({
  group: {
    backgroundColor: c.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    overflow: 'hidden',
    marginBottom: spacing.lg,
    ...shadow.card,
  },
  groupTitle: { ...t.overline, paddingTop: spacing.lg, paddingBottom: spacing.sm, paddingHorizontal: spacing.lg },
  line: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    borderTopWidth: 1,
    borderTopColor: c.border,
  },
  lineLabel: { ...t.label, width: 150 },
  lineValue: { ...t.body, flex: 1, textAlign: 'right' },
}));
