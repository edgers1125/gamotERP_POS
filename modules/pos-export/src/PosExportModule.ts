import { requireOptionalNativeModule } from 'expo';

import type { PosExportNativeModule } from './PosExport.types';

// Optional so that importing this file never crashes where the native code isn't built in (Expo Go, web, iOS, tests);
// callers get `null` and say "export needs the POS app build" (src/bir/journalExportService.ts).
const PosExport = requireOptionalNativeModule<PosExportNativeModule>('PosExport');

export default PosExport;
