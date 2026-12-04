import { requireOptionalNativeModule } from 'expo';

import type { PosPrinterNativeModule } from './PosPrinter.types';

// Optional: null in Expo Go / web / iOS / an older dev build — src/printer/ then reports "no printer" and the
// on-screen receipt is the receipt.
const PosPrinter = requireOptionalNativeModule<PosPrinterNativeModule>('PosPrinter');

export default PosPrinter;
