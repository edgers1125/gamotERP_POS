// The device eJournal (docs/plans/pos-offline-unlimited.md §B 1/3; docs/claude/bir-readings.md) — the PURE part: entry
// shape, the hash chain and its verification. No React Native / Expo imports (scripts/readings-selftest.ts runs it).
//
// Every document the till issues (sale, void, refund, drawer op, X / Z reading, reprint) and every clock change is one
// APPEND-ONLY row of the `journal` table (src/db/schema.ts v6), written by src/db/localStore.ts in the SAME transaction as
// the record itself. Journal ≠ outbox: syncing never touches an entry. There is no update or delete path (SQL triggers
// refuse both). Each entry carries prev_hash = the previous entry's hash; hash = sha256 (hex) over canonicalJson of the
// entry WITHOUT its hash — so a removed, inserted or altered entry breaks the chain (`verifyJournalChain`).
// The chain of an install that predates the journal starts EMPTY at that upgrade (genesis prev_hash = 64 zeros).
import { canonicalJson } from '@pos-api/contract';

import { sha256, utf8 } from '../auth/pbkdf2';

export const JOURNAL_KINDS = [
  'SALE',
  'VOID',
  'REFUND',
  'DRAWER_OPEN',
  'DRAWER_MOVEMENT',
  'DRAWER_CLOSE',
  'X_READING',
  'Z_READING',
  'REPRINT',
  'CLOCK_CHANGE',
  // B7 (schema v7): a completed "Export journal" — period, entry range, first / last hash, file sha256 (never the passphrase).
  'EXPORT',
] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

/** prev_hash of the first entry. */
export const GENESIS_HASH = '0'.repeat(64);

/** One journal entry as hashed (everything but `hash`). `body` is the structured record (JSON object). */
export interface JournalEntryCore {
  seq: number;
  kind: JournalKind;
  created_at: string;
  ref_client_uuid: string | null;
  body: unknown;
  printed_text: string | null;
  prev_hash: string;
}
export interface JournalEntry extends JournalEntryCore {
  hash: string;
}

const HEX = '0123456789abcdef';
export function sha256Hex(text: string): string {
  const bytes = sha256(utf8(text));
  let out = '';
  for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 15]!;
  return out;
}

/** The text that is hashed: canonicalJson of the entry without `hash` (keys sorted, no whitespace). */
export function journalCanonical(e: JournalEntryCore): string {
  return canonicalJson({
    seq: e.seq,
    kind: e.kind,
    created_at: e.created_at,
    ref_client_uuid: e.ref_client_uuid,
    body: e.body,
    printed_text: e.printed_text,
    prev_hash: e.prev_hash,
  });
}

export function journalEntryHash(e: JournalEntryCore): string {
  return sha256Hex(journalCanonical(e));
}

/** The next entry after `head` (null = empty journal): its seq, prev_hash and hash. */
export function nextJournalEntry(
  head: { seq: number; hash: string } | null,
  e: Omit<JournalEntryCore, 'seq' | 'prev_hash'>,
): JournalEntry {
  const core: JournalEntryCore = { ...e, seq: head ? head.seq + 1 : 1, prev_hash: head ? head.hash : GENESIS_HASH };
  return { ...core, hash: journalEntryHash(core) };
}

export interface JournalVerifyState {
  /** The last verified entry (null before the first). */
  head: { seq: number; hash: string } | null;
  checked: number;
}

export interface JournalProblem {
  seq: number;
  problem: string;
}

/**
 * Verifies a run of entries (ascending seq) continuing from `state` — call it page by page; returns the new state or
 * the first problem. Checks: gapless seq from 1, prev_hash = the previous entry's hash, hash = recomputed hash.
 */
export function verifyJournalRun(state: JournalVerifyState, entries: JournalEntry[]): { state: JournalVerifyState } | { problem: JournalProblem } {
  let head = state.head;
  let checked = state.checked;
  for (const e of entries) {
    const expectedSeq = head ? head.seq + 1 : 1;
    if (e.seq !== expectedSeq) {
      return { problem: { seq: e.seq, problem: `Entry #${expectedSeq} is missing (next entry found is #${e.seq}).` } };
    }
    const expectedPrev = head ? head.hash : GENESIS_HASH;
    if (e.prev_hash !== expectedPrev) {
      return { problem: { seq: e.seq, problem: `Entry #${e.seq} does not follow entry #${expectedSeq - 1} (previous hash differs).` } };
    }
    if (journalEntryHash(e) !== e.hash) {
      return { problem: { seq: e.seq, problem: `Entry #${e.seq} was changed after it was written (its hash does not match).` } };
    }
    head = { seq: e.seq, hash: e.hash };
    checked++;
  }
  return { state: { head, checked } };
}

/** Whole-chain convenience (tests, small journals). */
export function verifyJournalChain(entries: JournalEntry[]): { ok: true; checked: number; head: JournalVerifyState['head'] } | { ok: false; checked: number; problem: JournalProblem } {
  const r = verifyJournalRun({ head: null, checked: 0 }, entries);
  if ('problem' in r) return { ok: false, checked: r.problem.seq - 1, problem: r.problem };
  return { ok: true, checked: r.state.checked, head: r.state.head };
}
