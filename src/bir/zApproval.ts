// The manager / owner approval of a MANUAL Z-reading (owner decision 2026-12-05, docs/claude/bir-readings.md "Rules"):
// the same gate as the journal export — a person with an offline PIN on THIS tablet who may approve voids
// (`materialissuance.void` in their sign-in permission snapshot, or in the cached VOID approver list), confirmed with
// their offline PIN (`cashierSession.verifyPin`: same verifier + 5-try lockout as unlock; doesn't change who is signed
// in). Works offline.
import { cashierSession } from '../auth/cashierSession';
import { exportApprovers, type ExportApprover } from './journalExportService';

export type ZApprover = ExportApprover;

/** People who may approve a manual Z on this tablet. */
export function zApprovers(): Promise<ZApprover[]> {
  return exportApprovers();
}

/** Checks the approver's offline PIN. Throws a message to show (wrong PIN / locked / not allowed). */
export async function verifyZApprover(userId: number, pin: string): Promise<ZApprover> {
  const eligible = (await zApprovers()).find((a) => a.userId === userId);
  if (!eligible) throw new Error('This person may not approve a Z-reading on this tablet.');
  const ok = await cashierSession.verifyPin(userId, pin); // throws PinLockedError after 5 wrong PINs
  if (!ok) {
    const s = await cashierSession.pinStatus(userId);
    throw new Error(`Wrong PIN — ${s.attemptsLeft} attempt${s.attemptsLeft === 1 ? '' : 's'} left.`);
  }
  return { userId: ok.userId, name: ok.name };
}
