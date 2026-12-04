// B6 storage capacity warning (Sell screen + Settings; docs/claude/bir-readings.md "Storage check"). Informational
// only — never blocks selling. Shows nothing while storage is OK or can't be read.
import type { StyleProp, ViewStyle } from 'react-native';

import { storageBanner } from '../../bir/storageCheck';
import { useStorageStatus } from '../../bir/storageStatus';
import { Banner } from '../../ui/components';

export function StorageBanner({ hidden, style }: { hidden?: boolean; style?: StyleProp<ViewStyle> }) {
  const check = useStorageStatus((s) => s.check);
  const b = check ? storageBanner(check) : null;
  if (hidden || !b) return null;
  return <Banner kind={b.kind} title={b.title} message={b.message} style={style} />;
}
