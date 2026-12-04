// B7 "Export journal" 30-day reminder banner (Settings + Check-in; docs/claude/bir-readings.md "Journal export").
// Informational only — never blocks anything. Re-read on focus and whenever the local store changes (an export done).
import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useState } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';

import { journalExportReminderText } from '../../bir/journalExportService';
import { onLocalStoreEvent } from '../../db/events';
import { Banner } from '../../ui/components';

export function JournalExportReminder({ hidden, style }: { hidden?: boolean; style?: StyleProp<ViewStyle> }) {
  const [text, setText] = useState<string | null>(null);
  const load = useCallback(() => {
    journalExportReminderText().then(setText, () => setText(null));
  }, []);
  useFocusEffect(load);
  useEffect(() => onLocalStoreEvent(load), [load]);
  if (hidden || !text) return null;
  return <Banner kind="warning" title="Export the journal" message={text} style={style} />;
}
