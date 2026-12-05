// Self-test of the W1b resend core (src/bir/resend.ts; docs/claude/bir-readings.md "W1b resend") — pure code, no device,
// DB or server: lenient request parsing, merging + caps, the plan (re-send exactly-as-stored ops in creation order, skip
// still-queued ops, return numbers issued online, device gaps → not_on_device, journal entries for journal_client_uuids,
// never answering an item twice), the RESEND_REPLY payload (entries byte-identical, hashes still verify), the hourly
// re-send window and the Readings-screen wording.
//
// Run from the app root:
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/resend-selftest.ts
import { canonicalJson } from '@pos-api/contract';

import { journalEntryHash, nextJournalEntry, verifyJournalChain, type JournalEntry } from '../src/bir/journal';
import {
  RESEND_MAX_IDS,
  RESEND_MAX_JOURNAL,
  RESEND_REPEAT_MS,
  dueForResend,
  isEmptyResend,
  mergeResendRequests,
  planResend,
  resendReplyPayload,
  resendRequestKey,
  resendRequestOf,
  resendSummaryText,
  type ResendDeviceFacts,
} from '../src/bir/resend';

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++;
  if (!ok) {
    failures++;
    console.error(`FAIL ${name}`, detail ?? '');
  }
}
function eq(name: string, got: unknown, want: unknown): void {
  check(name, canonicalJson(got) === canonicalJson(want), { got, want });
}

// ---- parsing ----------------------------------------------------------------------------------------------------------
{
  check('parse: absent → null', resendRequestOf(undefined) === null && resendRequestOf(null) === null && resendRequestOf('x') === null);
  check('parse: all empty → null', resendRequestOf({ client_uuids: [], invoice_numbers: [], journal_client_uuids: [] }) === null);
  eq('parse: older server shape (no journal list)', resendRequestOf({ client_uuids: ['a'], invoice_numbers: [] }), {
    client_uuids: ['a'],
    invoice_numbers: [],
    journal_client_uuids: [],
  });
  eq('parse: junk entries dropped, trimmed, deduped', resendRequestOf({ client_uuids: [' a ', 'a', 3, null, '', 'b'], invoice_numbers: 'x' }), {
    client_uuids: ['a', 'b'],
    invoice_numbers: [],
    journal_client_uuids: [],
  });
  const many = Array.from({ length: 700 }, (_, i) => `u${i}`);
  const capped = resendRequestOf({ client_uuids: many, invoice_numbers: many, journal_client_uuids: many })!;
  check('parse: caps (500 / 500 / 100)', capped.client_uuids.length === RESEND_MAX_IDS && capped.invoice_numbers.length === RESEND_MAX_IDS && capped.journal_client_uuids!.length === RESEND_MAX_JOURNAL);
  check('empty: null / empty lists', isEmptyResend(null) && isEmptyResend({ client_uuids: [], invoice_numbers: [] }));
  eq(
    'merge: union, order kept, nulls ignored',
    mergeResendRequests([{ client_uuids: ['a'], invoice_numbers: ['N1'] }, null, { client_uuids: ['b', 'a'], invoice_numbers: [], journal_client_uuids: ['j'] }]),
    { client_uuids: ['a', 'b'], invoice_numbers: ['N1'], journal_client_uuids: ['j'] },
  );
  check('merge: nothing → null', mergeResendRequests([]) === null && mergeResendRequests([null, undefined]) === null);
  check(
    'key: order-independent, content-sensitive',
    resendRequestKey({ client_uuids: ['a', 'b'], invoice_numbers: [] }) === resendRequestKey({ client_uuids: ['b', 'a'], invoice_numbers: [], journal_client_uuids: [] }) &&
      resendRequestKey({ client_uuids: ['a'], invoice_numbers: [] }) !== resendRequestKey({ client_uuids: [], invoice_numbers: ['a'] }),
  );
}

// ---- a device journal: three sales, a void, a drawer op ---------------------------------------------------------------
const journal: JournalEntry[] = [];
function append(kind: JournalEntry['kind'], ref: string | null, body: unknown): JournalEntry {
  const head = journal.length ? journal[journal.length - 1]! : null;
  const e = nextJournalEntry(head ? { seq: head.seq, hash: head.hash } : null, {
    kind,
    created_at: `2026-12-04T0${journal.length}:00:00.000Z`,
    ref_client_uuid: ref,
    body: JSON.parse(canonicalJson(body)) as unknown,
    printed_text: null,
  });
  journal.push(e);
  return e;
}
const saleBody = (uuid: string, no: string, total: string) => ({ client_uuid: uuid, invoice_number: no, payload: { invoice_seq: Number(no.slice(-3)), total }, signature: `sig-${uuid}` });
const s1 = append('SALE', 's1', saleBody('s1', 'POS1-000101', '100.00'));
append('DRAWER_OPEN', 'd1', { opening_float: '500.00' });
const s2 = append('SALE', 's2', saleBody('s2', 'POS1-000102', '250.50'));
append('VOID', 'v1', { sale_client_uuid: 's1' });
const s3 = append('SALE', 's3', saleBody('s3', 'POS1-000103', '75.25'));

function facts(over: Partial<ResendDeviceFacts> = {}): ResendDeviceFacts {
  return {
    ops: new Map([
      ['s1', { order: 1, pending: false }],
      ['d1', { order: 2, pending: false }],
      ['s2', { order: 3, pending: false }],
      ['v1', { order: 4, pending: false }],
      ['s3', { order: 5, pending: true }],
    ]),
    saleByNumber: new Map([
      ['POS1-000101', 's1'],
      ['POS1-000102', 's2'],
      ['POS1-000103', 's3'],
    ]),
    returnNumbers: new Set(['POS1-RT-000007']),
    saleEntries: new Map([
      ['s1', s1],
      ['s2', s2],
      ['s3', s3],
    ]),
    replied: { journal: new Set(), clientUuids: new Set(), invoiceNumbers: new Set() },
    ...over,
  };
}

// ---- the plan ---------------------------------------------------------------------------------------------------------
{
  const plan = planResend({ client_uuids: ['v1', 's1', 'gone'], invoice_numbers: ['POS1-000102', 'POS1-000103', 'POS1-RT-000007', 'POS1-000999'] }, facts());
  eq('plan: re-send in creation (outbox) order, uuid + number, no duplicates', plan.resend, ['s1', 's2', 'v1']);
  eq('plan: still-PENDING op is left to the normal queue', plan.queued, ['s3']);
  eq('plan: return number issued online → nothing to re-send', plan.returnsOnline, ['POS1-RT-000007']);
  eq('plan: device gaps → not_on_device', plan.notOnDevice, { client_uuids: ['gone'], invoice_numbers: ['POS1-000999'] });
  check('plan: a gap needs a RESEND_REPLY', plan.reply);
  const clean = planResend({ client_uuids: ['s1'], invoice_numbers: [] }, facts());
  check('plan: everything found, no journal list → no RESEND_REPLY', !clean.reply && clean.journalEntries.length === 0);
}
{
  const plan = planResend({ client_uuids: [], invoice_numbers: [], journal_client_uuids: ['s2', 's1', 'nojournal'] }, facts());
  eq('journal: SALE entries in journal order', plan.journalEntries.map((e) => e.seq), [s1.seq, s2.seq]);
  eq('journal: a uuid with no SALE entry → not_on_device', plan.notOnDevice.client_uuids, ['nojournal']);
  check('journal: needs a RESEND_REPLY', plan.reply);
  const payload = resendReplyPayload(7, '2026-12-05T01:00:00.000Z', plan);
  check('reply: terminal + time', payload.terminal_id === 7 && payload.replied_at === '2026-12-05T01:00:00.000Z');
  eq('reply: entries EXACTLY as stored (every field)', payload.journal_entries, [s1, s2]);
  check(
    'reply: each entry still hashes to its stored hash (server recompute)',
    payload.journal_entries.every((e) => journalEntryHash(e as JournalEntry) === e.hash),
  );
  check(
    'reply: signed body untouched (payload + signature)',
    canonicalJson((payload.journal_entries[1]!.body as { payload: unknown }).payload) === canonicalJson({ invoice_seq: 102, total: '250.50' }) &&
      (payload.journal_entries[1]!.body as { signature: string }).signature === 'sig-s2',
  );
  check('reply: no hints sent (optional, unsigned)', !('hints' in payload));
  check('journal chain itself still verifies', verifyJournalChain(journal).ok);
  const tampered = { ...s2, body: { ...(s2.body as object), payload: { invoice_seq: 102, total: '999.99' } } };
  check('reply: a changed entry would fail the server hash check', journalEntryHash(tampered) !== s2.hash);
}
{
  const replied = { journal: new Set(['s1']), clientUuids: new Set(['gone']), invoiceNumbers: new Set(['POS1-000999']) };
  const plan = planResend({ client_uuids: ['gone'], invoice_numbers: ['POS1-000999'], journal_client_uuids: ['s1'] }, facts({ replied }));
  check('never twice: already answered items → no RESEND_REPLY', !plan.reply && plan.journalEntries.length === 0);
  const more = planResend({ client_uuids: ['gone'], invoice_numbers: [], journal_client_uuids: ['s1', 's2'] }, facts({ replied }));
  eq('never twice: only the new item is answered', more.journalEntries.map((e) => e.ref_client_uuid), ['s2']);
  const big = planResend(
    { client_uuids: [], invoice_numbers: [], journal_client_uuids: Array.from({ length: 150 }, () => 's1') },
    facts(),
  );
  check('journal: ≤ 100 entries', big.journalEntries.length <= RESEND_MAX_JOURNAL);
}
{
  // A SALE kept only in the journal (not in the outbox) is still re-sendable — localStore puts it in `ops` after the
  // outbox ops (order 1e12 + seq).
  const ops = new Map(facts().ops);
  ops.set('j-only', { order: 1e12 + 9, pending: false });
  const plan = planResend({ client_uuids: ['j-only', 's2'], invoice_numbers: [] }, facts({ ops }));
  eq('journal-only SALE: re-sent after outbox ops', plan.resend, ['s2', 'j-only']);
}

// ---- re-send window + wording -----------------------------------------------------------------------------------------
{
  const last = new Map([['a', 1_000_000]]);
  eq('window: new + expired due, recent not', dueForResend(['a', 'b'], last, 1_000_000 + RESEND_REPEAT_MS - 1), ['b']);
  eq('window: after an hour again', dueForResend(['a'], last, 1_000_000 + RESEND_REPEAT_MS), ['a']);
  check('summary: nothing → no line', resendSummaryText(null) === null && resendSummaryText({ at: 'x', resent: 0, notOnDevice: 0, journalSent: 0 }) === null);
  eq('summary: wording', resendSummaryText({ at: 'x', resent: 3, notOnDevice: 1, journalSent: 1 }), 'Server check: Re-sent 3 documents, sent 1 journal entry, 1 asked for is not on this tablet.');
}

console.log(`${checks - failures}/${checks} passed`);
if (failures > 0) process.exitCode = 1;
