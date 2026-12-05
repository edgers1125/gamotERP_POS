// W1b self-healing reconciliation — the PURE part (docs/claude/bir-readings.md "W1b resend"; server contract.ts "W1b",
// GamotERP plan bir-pos-accreditation.md "W1b"). Owner rule 2026-12-05: the tablet's journal is the legal source of truth
// for its own invoices. No React Native / Expo imports (scripts/readings-selftest.ts runs it).
//
// The server diffs each tablet Z against its own copy and asks (PosResendRequest — on POST /pos/readings results and
// response, POST /pos/sync response, bootstrap terminal.bir.resend) for:
//   * client_uuids / invoice_numbers → the op that created each, re-sent through POST /pos/sync EXACTLY as stored (same
//     client_uuid, payload, signature — never rebuilt, never re-signed; the server answers DUPLICATE when it has it);
//   * journal_client_uuids → those SALE journal entries exactly as stored, in ONE RESEND_REPLY reading op;
//   * anything asked for that the device doesn't have → RESEND_REPLY not_on_device (a device gap — flagged at once).
import { canonicalJson } from '@pos-api/contract';

import type { JournalEntry } from './journal';
import { sha256Hex } from './journal';
import type { PosResendReplyPayload, PosResendRequest } from './readingContract';

export const RESEND_MAX_IDS = 500;
export const RESEND_MAX_JOURNAL = 100;
/** The same op is re-sent through /pos/sync at most once per this window (the server repeats an open request). */
export const RESEND_REPEAT_MS = 60 * 60_000;

function idList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const t = v.trim();
    if (!t || t.length > 100 || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** Reads a PosResendRequest leniently (an older server: absent). Empty lists everywhere → null (nothing asked). */
export function resendRequestOf(raw: unknown): PosResendRequest | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const req: PosResendRequest = {
    client_uuids: idList(r.client_uuids, RESEND_MAX_IDS),
    invoice_numbers: idList(r.invoice_numbers, RESEND_MAX_IDS),
    journal_client_uuids: idList(r.journal_client_uuids, RESEND_MAX_JOURNAL),
  };
  return isEmptyResend(req) ? null : req;
}

export function isEmptyResend(req: PosResendRequest | null | undefined): boolean {
  return !req || (!req.client_uuids.length && !req.invoice_numbers.length && !(req.journal_client_uuids ?? []).length);
}

/** Union of several requests (one handling per sync cycle), order kept, capped like the contract. */
export function mergeResendRequests(list: (PosResendRequest | null | undefined)[]): PosResendRequest | null {
  return resendRequestOf({
    client_uuids: list.flatMap((r) => r?.client_uuids ?? []),
    invoice_numbers: list.flatMap((r) => r?.invoice_numbers ?? []),
    journal_client_uuids: list.flatMap((r) => r?.journal_client_uuids ?? []),
  });
}

/** A stable key of a request (same lists, any order → same key). */
export function resendRequestKey(req: PosResendRequest): string {
  const sorted = (a: string[] | undefined) => [...(a ?? [])].sort();
  return sha256Hex(
    canonicalJson({ c: sorted(req.client_uuids), i: sorted(req.invoice_numbers), j: sorted(req.journal_client_uuids) }),
  );
}

/** What the device has for a request (read by localStore.resendFacts). */
export interface ResendDeviceFacts {
  /** Signed ops by client_uuid: `order` = outbox id (creation order); `pending` = still in the normal queue. */
  ops: Map<string, { order: number; pending: boolean }>;
  /** Invoice number → the SALE op's client_uuid. */
  saleByNumber: Map<string, string>;
  /** Return numbers this device issued (refunds are online-only: the server has them — nothing to re-send). */
  returnNumbers: Set<string>;
  /** SALE journal entries by the sale's client_uuid. */
  saleEntries: Map<string, JournalEntry>;
  /** Items already answered in an earlier RESEND_REPLY, whatever its status (never answered twice — the server: "nothing
   * to retry"; a REJECTED reply is shown on its row, not re-made every cycle). */
  replied: { journal: Set<string>; clientUuids: Set<string>; invoiceNumbers: Set<string> };
}

export interface ResendPlan {
  /** Ops to re-send through POST /pos/sync, creation order. */
  resend: string[];
  /** Asked for but still PENDING in the normal outbox (it goes out anyway). */
  queued: string[];
  /** Return numbers asked for: issued online, nothing to re-send (logged only). */
  returnsOnline: string[];
  journalEntries: JournalEntry[];
  notOnDevice: { client_uuids: string[]; invoice_numbers: string[] };
  /** A RESEND_REPLY is due (journal entries or something not on the device, not answered before). */
  reply: boolean;
}

export function planResend(req: PosResendRequest, facts: ResendDeviceFacts): ResendPlan {
  const resend = new Set<string>();
  const queued = new Set<string>();
  const returnsOnline: string[] = [];
  const missingUuids: string[] = [];
  const missingNumbers: string[] = [];
  const take = (uuid: string): boolean => {
    const op = facts.ops.get(uuid);
    if (!op) return false;
    (op.pending ? queued : resend).add(uuid);
    return true;
  };
  for (const uuid of req.client_uuids) {
    if (!take(uuid)) missingUuids.push(uuid);
  }
  for (const no of req.invoice_numbers) {
    const uuid = facts.saleByNumber.get(no);
    if (uuid && take(uuid)) continue;
    if (facts.returnNumbers.has(no)) {
      returnsOnline.push(no);
      continue;
    }
    missingNumbers.push(no);
  }
  const journalEntries: JournalEntry[] = [];
  for (const uuid of req.journal_client_uuids ?? []) {
    if (facts.replied.journal.has(uuid)) continue;
    const e = facts.saleEntries.get(uuid);
    if (e) {
      if (journalEntries.length < RESEND_MAX_JOURNAL) journalEntries.push(e);
    } else if (!missingUuids.includes(uuid)) {
      missingUuids.push(uuid);
    }
  }
  const notOnDevice = {
    client_uuids: missingUuids.filter((u) => !facts.replied.clientUuids.has(u)),
    invoice_numbers: missingNumbers.filter((n) => !facts.replied.invoiceNumbers.has(n)),
  };
  const order = (u: string) => facts.ops.get(u)?.order ?? 0;
  return {
    resend: [...resend].sort((a, b) => order(a) - order(b)),
    queued: [...queued],
    returnsOnline,
    journalEntries: journalEntries.sort((a, b) => a.seq - b.seq),
    notOnDevice,
    reply: journalEntries.length > 0 || notOnDevice.client_uuids.length > 0 || notOnDevice.invoice_numbers.length > 0,
  };
}

/** The RESEND_REPLY payload (signed by the caller). Entries go out EXACTLY as stored — every field, nothing rebuilt. */
export function resendReplyPayload(terminalId: number, repliedAt: string, plan: ResendPlan): PosResendReplyPayload {
  return {
    terminal_id: terminalId,
    replied_at: repliedAt,
    journal_entries: plan.journalEntries.map((e) => ({
      seq: e.seq,
      kind: e.kind,
      created_at: e.created_at,
      ref_client_uuid: e.ref_client_uuid,
      body: e.body,
      printed_text: e.printed_text,
      prev_hash: e.prev_hash,
      hash: e.hash,
    })),
    not_on_device: { client_uuids: [...plan.notOnDevice.client_uuids], invoice_numbers: [...plan.notOnDevice.invoice_numbers] },
  };
}

/** Which ops are due for a /pos/sync re-send now (at most once per RESEND_REPEAT_MS each). */
export function dueForResend(uuids: string[], lastSent: Map<string, number>, nowMs: number): string[] {
  return uuids.filter((u) => {
    const t = lastSent.get(u);
    return t === undefined || nowMs - t >= RESEND_REPEAT_MS;
  });
}

/** Last handling, for the quiet line on the Readings screen. */
export interface ResendSummary {
  at: string;
  resent: number;
  notOnDevice: number;
  journalSent: number;
}

export function resendSummaryText(s: ResendSummary | null): string | null {
  if (!s || (s.resent === 0 && s.notOnDevice === 0 && s.journalSent === 0)) return null;
  const parts: string[] = [];
  if (s.resent) parts.push(`re-sent ${s.resent} document${s.resent === 1 ? '' : 's'}`);
  if (s.journalSent) parts.push(`sent ${s.journalSent} journal entr${s.journalSent === 1 ? 'y' : 'ies'}`);
  if (s.notOnDevice) parts.push(`${s.notOnDevice} asked for ${s.notOnDevice === 1 ? 'is' : 'are'} not on this tablet`);
  const text = parts.join(', ');
  return `Server check: ${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}
