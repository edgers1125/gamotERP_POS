// "Card holder's TIN (optional)" — on every statutory card (BIR plan §9 item 4). Shared by ClientDialog (card 0) and
// ExtraCardDialog (further cards). An unreadable TIN shows TIN_FORMAT_MESSAGE under the field but NEVER blocks the card
// or the sale: the payload simply leaves it out (statutory.ts `statutoryPayload`). Controlled — the parent owns the draft.
import type { StyleProp, ViewStyle } from 'react-native';
import { TextField } from '../../ui/components';
import { statutoryTinWarning } from '../../sale/statutory';

export function CardTinField({ value, onChange, style }: { value: string; onChange: (v: string) => void; style?: StyleProp<ViewStyle> }) {
  const warning = statutoryTinWarning({ tin: value });
  return (
    <TextField
      label="Card holder's TIN (optional)"
      value={value}
      onChangeText={(t) => onChange(t.slice(0, 20))}
      placeholder="123-456-789"
      keyboardType="numbers-and-punctuation"
      autoCorrect={false}
      maxLength={20}
      containerStyle={style}
      error={warning ? `${warning} — it will be left off the invoice.` : null}
    />
  );
}
