// B7 "Export journal" — the app side (docs/claude/bir-readings.md "Journal export"): who may export (the manager gate),
// and the export run: plan → SAF "save as" → GERPJX1 writer (modules/pos-export) fed page by page → EXPORT journal entry.
// Never selling-gated (rule 6): works on a revoked / paused / locked / update-required tablet, online or offline.
import { businessDate } from '@shared/business-day';

import PosExport from '../../modules/pos-export';
import { cashierSession } from '../auth/cashierSession';
import { appVersionName, isExpoGo } from '../config/runtime';
import { localStore } from '../db/localStore';
import { stampClock } from '../device/clockStamp';
import {
  buildExportManifest,
  EXPORT_CHUNK_SIZE,
  EXPORT_KDF_ITERATIONS,
  exportDocumentChunks,
  exportFileName,
  exportJournalBody,
  exportPeriodProblem,
  exportReminder,
  passphraseProblem,
} from './journalExport';

/**
 * The manager gate: a person with an offline PIN on THIS tablet (local PBKDF2 verifier + 5-try lockout — works offline)
 * who may approve voids — `materialissuance.void` in their sign-in permission snapshot, or listed in the cached VOID
 * approver list (the server's eligible co-signers). No new permission code (decision to confirm with the owner).
 */
export const EXPORT_PERMISSION = 'materialissuance.void';

export interface ExportApprover {
  userId: number;
  name: string;
}

/** The native writer is in this build (not Expo Go / not a build without modules/pos-export). */
export function journalExportAvailable(): boolean {
  return !isExpoGo && PosExport !== null;
}

/** People who may approve an export on this tablet (have a PIN here + the void permission / VOID approver). */
export async function exportApprovers(): Promise<ExportApprover[]> {
  const [users, voidApprovers] = await Promise.all([localStore.listPinUsers(), localStore.getApprovers('VOID').catch(() => [])]);
  const approverIds = new Set(voidApprovers.map((a) => a.id));
  const out: ExportApprover[] = [];
  for (const u of users) {
    if (approverIds.has(u.userId)) {
      out.push(u);
      continue;
    }
    const v = await localStore.getPinVerifier(u.userId).catch(() => null);
    if (v?.permissions.includes(EXPORT_PERMISSION)) out.push(u);
  }
  return out;
}

/** Checks the approver's offline PIN (doesn't change who is signed in). Throws a message to show. */
export async function verifyExportApprover(userId: number, pin: string): Promise<ExportApprover> {
  const eligible = (await exportApprovers()).find((a) => a.userId === userId);
  if (!eligible) throw new Error('This person may not approve a journal export on this tablet.');
  const ok = await cashierSession.verifyPin(userId, pin); // throws PinLockedError after 5 wrong PINs
  if (!ok) {
    const s = await cashierSession.pinStatus(userId);
    throw new Error(`Wrong PIN — ${s.attemptsLeft} attempt${s.attemptsLeft === 1 ? '' : 's'} left.`);
  }
  return { userId: ok.userId, name: ok.name };
}

export type JournalExportOutcome =
  | { kind: 'CANCELLED' }
  | { kind: 'DONE'; fileName: string; bytes: number; sha256: string; entryCount: number; readings: number; unsynced: number; journalSeq: number };

/**
 * Writes the export. `approver` must come from verifyExportApprover just before. The passphrase only goes to the native
 * writer (key derivation) — never stored, never logged. A failure after the file was opened deletes the partial file.
 */
export async function runJournalExport(input: {
  period: { from: string; to: string };
  passphrase: string;
  passphraseAgain: string;
  approver: ExportApprover;
  onProgress?: (text: string) => void;
}): Promise<JournalExportOutcome> {
  const native = PosExport;
  if (isExpoGo || !native) throw new Error('Journal export needs the POS app build (not available in this preview).');
  const stamp = await stampClock();
  const exportedAt = stamp.at.toISOString();
  const periodProblem = exportPeriodProblem(input.period.from, input.period.to, businessDate(stamp.at));
  if (periodProblem) throw new Error(periodProblem);
  const passProblem = passphraseProblem(input.passphrase, input.passphraseAgain);
  if (passProblem) throw new Error(passProblem);

  input.onProgress?.('Collecting the journal…');
  const plan = await localStore.journalExportPlan(input.period);
  const manifest = buildExportManifest({
    exportedAt,
    appVersion: appVersionName(),
    exportedBy: input.approver,
    terminal: plan.terminal,
    deviceId: plan.deviceId,
    bir: plan.bir,
    period: plan.period,
    run: plan.run,
    head: plan.head,
    readings: { count: plan.readingUuids.length, zCount: plan.zCount },
    unsynced: { outbox: plan.outbox.length, readings: plan.readingOps.length },
  });
  const fileName = exportFileName(manifest);
  const uri = await native.createDocument(fileName, 'application/octet-stream');
  if (!uri) return { kind: 'CANCELLED' };

  input.onProgress?.('Encrypting…');
  const handle = await native.beginEncryptedFile(uri, input.passphrase, JSON.stringify(manifest), EXPORT_KDF_ITERATIONS, EXPORT_CHUNK_SIZE);
  let finished: { bytes: number; sha256: string };
  try {
    let written = 0;
    for await (const chunk of exportDocumentChunks(manifest, {
      journal: localStore.exportJournalPages(plan),
      readings: localStore.exportReadingPages(plan),
      outbox: localStore.exportOutboxPages(plan),
      readingOps: localStore.exportReadingOpPages(plan),
    })) {
      await native.writeText(handle, chunk);
      written += chunk.length;
      input.onProgress?.(`Writing… ${Math.round(written / 1024)} KB`);
    }
    finished = await native.finish(handle);
  } catch (e) {
    await native.abort(handle).catch(() => undefined);
    throw e;
  }
  // Recorded only once the file is complete (a cancelled / failed export leaves no EXPORT entry).
  const entry = await localStore.recordJournalExport(exportJournalBody(manifest, finished), exportedAt, plan.period);
  return {
    kind: 'DONE',
    fileName,
    bytes: finished.bytes,
    sha256: finished.sha256,
    entryCount: manifest.journal.entry_count,
    readings: manifest.readings.count,
    unsynced: manifest.unsynced.outbox + manifest.unsynced.readings,
    journalSeq: entry.seq,
  };
}

/** The 30-day reminder text (null = none) — Settings + Check-in banners; never blocks anything. */
export async function journalExportReminderText(): Promise<string | null> {
  const s = await localStore.journalExportStatus();
  return exportReminder(s.lastExportAt, s.firstEntryAt, (await stampClock()).at.getTime());
}
