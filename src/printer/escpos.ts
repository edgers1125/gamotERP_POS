// ESC/POS encoding — pure (no React Native / native imports; tested by scripts/printer-selftest.ts).
// Generic ESC/POS only: initialise, select code page PC437, plain text in printable ASCII, feed, optional cut. No model-
// specific commands, so any ESC/POS printer (58 or 80 mm) prints it. The layout (columns, wrapping) is done before this,
// by receiptTextLines (src/sale/receipt.ts) for the printer's width.

const ESC = 0x1b;
const GS = 0x1d;

/** ESC @ — initialise (resets fonts / alignment left over from another app). */
export const ESC_INIT = [ESC, 0x40] as const;
/** ESC t 0 — character code table PC437. Only 0x20–0x7e is ever sent, which is identical in every table. */
export const ESC_CODEPAGE_PC437 = [ESC, 0x74, 0x00] as const;
/** GS V 66 0 — feed to the cutter and partial cut (printers without a cutter ignore it). */
export const GS_CUT_PARTIAL = [GS, 0x56, 0x42, 0x00] as const;
/** Blank lines fed after the text so the last line clears the tear bar / cutter. */
export const FEED_LINES = 4;

// Characters a receipt can contain → printable ASCII. Receipt printers' code pages rarely have ₱, and which accented
// letters they have depends on the model, so everything is folded to plain ASCII (ñ → n, é → e…).
const FOLD: Record<string, string> = {
  '₱': 'P',
  '—': '-',
  '–': '-',
  '‐': '-',
  '−': '-',
  '·': '-',
  '•': '*',
  '…': '...',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '×': 'x',
  '÷': '/',
  '°': 'o',
  '±': '+/-',
  '©': '(c)',
  '®': '(R)',
  '™': 'TM',
  ' ': ' ',
  '\t': ' ',
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  ø: 'o',
  Ø: 'O',
};
const ACCENTS: [string, string][] = [
  ['àáâãäåā', 'a'],
  ['ÀÁÂÃÄÅĀ', 'A'],
  ['èéêëē', 'e'],
  ['ÈÉÊËĒ', 'E'],
  ['ìíîïī', 'i'],
  ['ÌÍÎÏĪ', 'I'],
  ['òóôõöō', 'o'],
  ['ÒÓÔÕÖŌ', 'O'],
  ['ùúûüū', 'u'],
  ['ÙÚÛÜŪ', 'U'],
  ['ñ', 'n'],
  ['Ñ', 'N'],
  ['çć', 'c'],
  ['ÇĆ', 'C'],
  ['ýÿ', 'y'],
  ['Ý', 'Y'],
];
for (const [chars, to] of ACCENTS) for (const ch of chars) FOLD[ch] = to;

/** One line → printable ASCII (0x20–0x7e): known characters folded, anything else (emoji, CJK…) → "?". */
export function toPrinterText(line: string): string {
  let out = '';
  for (const ch of line) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x20 && code <= 0x7e) out += ch;
    else if (FOLD[ch] !== undefined) out += FOLD[ch];
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0)) continue; // control characters
    else out += '?';
  }
  return out;
}

export interface EscPosOptions {
  /** Send the cut command after the feed (default true). */
  cut?: boolean;
}

/** Plain-text receipt lines → ESC/POS bytes: init, PC437, text (codepage-safe), feed, optional partial cut. */
export function escPosFromLines(lines: string[], options: EscPosOptions = {}): Uint8Array {
  const cut = options.cut ?? true;
  const bytes: number[] = [...ESC_INIT, ...ESC_CODEPAGE_PC437];
  // A line may itself hold "\n" (callers pass ready lines, but be safe): every piece becomes its own line.
  for (const line of lines.flatMap((l) => l.split(/\r?\n/))) {
    const text = toPrinterText(line);
    for (let i = 0; i < text.length; i++) bytes.push(text.charCodeAt(i));
    bytes.push(0x0a);
  }
  for (let i = 0; i < FEED_LINES; i++) bytes.push(0x0a);
  if (cut) bytes.push(...GS_CUT_PARTIAL);
  return Uint8Array.from(bytes);
}
