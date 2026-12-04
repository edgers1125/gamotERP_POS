// Self-test of B7 "Export journal" (docs/claude/bir-readings.md "Journal export") — no device, DB or server:
//   * src/bir/journalExport.ts — period / passphrase rules, quick periods, Manila day bounds, the manifest, the document
//     streamed in chunks (parses back to the same data), the EXPORT entry body (no passphrase), the 30-day reminder,
//     verifyExportDocument (a period run continuing mid-chain; tamper / gap / manifest mismatch detected);
//   * scripts/journalExportFormat.ts — the GERPJX1 byte layout (the spec the Kotlin writer must match): header offsets,
//     PBKDF2 (RFC vectors + the Kotlin loop re-done with HMAC), multi-chunk round trip with multi-byte UTF-8, wrong
//     passphrase / changed manifest / flipped byte / truncation / dropped final chunk / extra bytes all refused.
//
// Run from the app root:
//   ../GamotERP/apps/pharma/backend/node_modules/.bin/tsx --tsconfig ./tsconfig.json scripts/journal-export-selftest.ts
// Exit code 0 = all passed, 1 = a check failed.
import { nextJournalEntry, type JournalEntry } from '../src/bir/journal';
import {
  buildExportManifest,
  EXPORT_KDF_ITERATIONS,
  exportDocumentChunks,
  exportFileName,
  exportJournalBody,
  exportPeriodProblem,
  exportReminder,
  manilaDayEndIso,
  manilaDayStartIso,
  passphraseProblem,
  quickPeriods,
  verifyExportDocument,
  type ExportManifest,
} from '../src/bir/journalExport';
import { decryptExport, encryptExport, NodeBuffer as Buffer, nodeCrypto, parseHeader } from './journalExportFormat';

declare const process: { exitCode?: number };
const { createHmac, pbkdf2Sync } = nodeCrypto;

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++;
  if (!ok) {
    failures++;
    console.log(`FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  }
}
function throws(name: string, fn: () => unknown, match?: RegExp): void {
  try {
    fn();
    check(name, false, 'did not throw');
  } catch (e) {
    check(name, !match || match.test(e instanceof Error ? e.message : String(e)), e instanceof Error ? e.message : String(e));
  }
}
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function main(): Promise<void> {
  // ---- rules -------------------------------------------------------------------------------------------------------
  check('period ok', exportPeriodProblem('2026-11-01', '2026-11-30', '2026-12-05') === null);
  check('period bad format', exportPeriodProblem('2026-11-1', '2026-11-30', '2026-12-05') !== null);
  check('period bad date', exportPeriodProblem('2026-02-30', '2026-03-01', '2026-12-05') !== null);
  check('period reversed', exportPeriodProblem('2026-11-30', '2026-11-01', '2026-12-05') !== null);
  check('period future', exportPeriodProblem('2026-12-06', '2026-12-07', '2026-12-05') !== null);
  check('passphrase short', passphraseProblem('123456789', '123456789') !== null);
  check('passphrase mismatch', passphraseProblem('correct horse', 'correct house') !== null);
  check('passphrase spaces', passphraseProblem(' correct horse', ' correct horse') !== null);
  check('passphrase ok', passphraseProblem('correct horse', 'correct horse') === null);
  const q = quickPeriods('2026-01-15');
  check('quick this month', q[0]!.from === '2026-01-01' && q[0]!.to === '2026-01-15', q[0]);
  check('quick last month (year wrap)', q[1]!.from === '2025-12-01' && q[1]!.to === '2025-12-31', q[1]);
  check('quick last 30 days', q[2]!.from === '2025-12-17' && q[2]!.to === '2026-01-15', q[2]);
  check('quick last month (march)', quickPeriods('2028-03-02')[1]!.to === '2028-02-29');
  check('manila start', manilaDayStartIso('2026-11-01') === '2026-10-31T16:00:00.000Z');
  check('manila end', manilaDayEndIso('2026-11-30') === '2026-11-30T16:00:00.000Z');
  const now = Date.parse('2026-12-05T00:00:00Z');
  check('reminder none (recent export)', exportReminder('2026-11-20T00:00:00Z', '2026-01-01T00:00:00Z', now) === null);
  check('reminder after 30 days', /35 days/.test(exportReminder('2026-10-31T00:00:00Z', '2026-01-01T00:00:00Z', now) ?? ''));
  check('reminder never exported, old journal', /never/.test(exportReminder(null, '2026-10-01T00:00:00Z', now) ?? ''));
  check('reminder never exported, new journal', exportReminder(null, '2026-11-20T00:00:00Z', now) === null);
  check('reminder empty journal', exportReminder(null, null, now) === null);

  // ---- a journal: 20 entries; the period selects #5 … #15 (a run continuing mid-chain) -------------------------------
  const all: JournalEntry[] = [];
  for (let i = 0; i < 20; i++) {
    const head = all.length ? { seq: all[all.length - 1]!.seq, hash: all[all.length - 1]!.hash } : null;
    all.push(
      nextJournalEntry(head, {
        kind: i % 5 === 4 ? 'Z_READING' : 'SALE',
        created_at: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 3_600_000).toISOString(),
        ref_client_uuid: `uuid-${i}`,
        body: { n: i, amount: `${i}.50`, note: 'Ñiño ₱ ✓', nested: { a: [1, 2, { b: null }] } },
        printed_text: i % 5 === 4 ? `Z-READING #${i}\nGROSS ₱${i}00.00` : null,
      }),
    );
  }
  const run = all.slice(4, 15);
  const manifest: ExportManifest = buildExportManifest({
    exportedAt: '2026-12-05T01:02:03.000Z',
    appVersion: '1.7.0',
    exportedBy: { userId: 7, name: 'Maria Manager' },
    terminal: { id: 3, code: 'POS-01', name: 'Front till', invoice_prefix: 'MNL1', company: { id: 1, name: 'MedSource' }, branch: { id: 2, name: 'Manila' } },
    deviceId: 11,
    bir: { min: 'MIN123', serial_number: 'SN9', ptu_number: 'PTU-1', ptu_issued_at: '2026-01-02', tin: '123-456-789-000' },
    period: { from: '2026-11-01', to: '2026-11-30' },
    run: { count: run.length, first: { seq: run[0]!.seq, prev_hash: run[0]!.prev_hash, hash: run[0]!.hash }, last: { seq: run[run.length - 1]!.seq, hash: run[run.length - 1]!.hash } },
    head: { seq: 20, hash: all[19]!.hash },
    readings: { count: 2, zCount: 1 },
    unsynced: { outbox: 1, readings: 1 },
  });
  check('file name', exportFileName(manifest) === 'gamoterp-journal-POS-01-2026-11-01_2026-11-30.gerpjx', exportFileName(manifest));
  const readings = [
    { client_uuid: 'z1', type: 'Z_READING' as const, business_date: '2026-11-01', z_counter: 4, created_at: run[0]!.created_at, journal_seq: 5, status: 'DONE' as const, payload: { z_counter: 4 }, signature: 'eyJ.a.b', result: null },
    { client_uuid: 'x1', type: 'X_READING' as const, business_date: '2026-11-01', z_counter: null, created_at: run[1]!.created_at, journal_seq: 6, status: 'PENDING' as const, payload: { x: 1 }, signature: 'eyJ.c.d', result: null },
  ];
  const outbox = [{ client_uuid: 's1', type: 'SALE', created_at: run[2]!.created_at, status: 'PENDING' as const, payload: { total: '1.00' }, signature: 'eyJ.e.f', last_error: null }];
  const readingOps = [{ client_uuid: 'x1', type: 'X_READING', created_at: run[1]!.created_at, status: 'PENDING' as const, payload: { x: 1 }, signature: 'eyJ.c.d', last_error: 'HTTP 404' }];

  // Pages of 3 (async) — as the store streams them.
  async function* pages<T>(list: T[], size: number): AsyncGenerator<T[]> {
    for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
  }
  let text = '';
  let chunkCount = 0;
  for await (const c of exportDocumentChunks(manifest, { journal: pages(run, 3), readings: pages(readings, 1), outbox: [outbox], readingOps: [[], readingOps] })) {
    text += c;
    chunkCount++;
  }
  const doc = JSON.parse(text) as { manifest: ExportManifest; journal: JournalEntry[]; readings: unknown[]; unsynced: { outbox: unknown[]; readings: unknown[] } };
  check('doc chunks streamed', chunkCount > 8, chunkCount);
  check('doc manifest', JSON.stringify(doc.manifest) === JSON.stringify(manifest));
  check('doc journal', JSON.stringify(doc.journal) === JSON.stringify(run));
  check('doc readings', JSON.stringify(doc.readings) === JSON.stringify(readings));
  check('doc unsynced', JSON.stringify(doc.unsynced) === JSON.stringify({ outbox, readings: readingOps }));
  const v = verifyExportDocument(doc);
  check('verify ok mid-chain', v.ok && v.checked === 11, v);
  check('verify from #1', verifyExportDocument({ manifest: { ...manifest, journal: { ...manifest.journal, entry_count: 20, first_seq: 1, last_seq: 20, first_prev_hash: all[0]!.prev_hash, first_hash: all[0]!.hash, last_hash: all[19]!.hash } }, journal: all }).ok);
  const tampered = run.map((e) => (e.seq === 9 ? { ...e, body: { ...(e.body as object), amount: '999.00' } } : e));
  check('verify tamper', !verifyExportDocument({ manifest, journal: tampered }).ok);
  const gap = run.filter((e) => e.seq !== 10);
  check('verify gap', !verifyExportDocument({ manifest: { ...manifest, journal: { ...manifest.journal, entry_count: gap.length } }, journal: gap }).ok);
  check('verify count mismatch', !verifyExportDocument({ manifest: { ...manifest, journal: { ...manifest.journal, entry_count: 12 } }, journal: run }).ok);
  check('verify wrong first hash', !verifyExportDocument({ manifest: { ...manifest, journal: { ...manifest.journal, first_prev_hash: '0'.repeat(64) } }, journal: run }).ok);
  check('empty period verifies', verifyExportDocument({ manifest: { ...manifest, journal: { ...manifest.journal, entry_count: 0 } }, journal: [] }).ok);

  const body = exportJournalBody(manifest, { bytes: 1234, sha256: 'ab'.repeat(32) });
  check('EXPORT body fields', body.first_hash === run[0]!.hash && body.last_hash === run[10]!.hash && body.entry_count === 11 && body.file_sha256 === 'ab'.repeat(32));
  check('EXPORT body has no passphrase', !/pass/i.test(JSON.stringify(body)));

  // ---- PBKDF2: RFC 7914 §11 / common vectors + the Kotlin loop (U1 … Uc XOR) re-done with HMAC ------------------------
  check('pbkdf2 c=1', pbkdf2Sync('password', 'salt', 1, 32, 'sha256').toString('hex') === '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b');
  check('pbkdf2 c=2', pbkdf2Sync('password', 'salt', 2, 32, 'sha256').toString('hex') === 'ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43');
  const kotlinLoop = (pw: string, salt: Uint8Array, iterations: number): string => {
    const key = Buffer.from(pw, 'utf8');
    let u = createHmac('sha256', key).update(salt).update(Uint8Array.of(0, 0, 0, 1)).digest();
    const t = Buffer.from(u);
    for (let i = 1; i < iterations; i++) {
      u = createHmac('sha256', key).update(u).digest();
      for (let k = 0; k < t.length; k++) t[k] = t[k]! ^ u[k]!;
    }
    return t.toString('hex');
  };
  const salt = Uint8Array.from({ length: 16 }, (_, i) => i);
  check('Kotlin PBKDF2 loop = node pbkdf2 (UTF-8 passphrase)', kotlinLoop('Pässwörd ₱ 2026', salt, 1000) === pbkdf2Sync(Buffer.from('Pässwörd ₱ 2026', 'utf8'), salt, 1000, 32, 'sha256').toString('hex'));

  // ---- the file -----------------------------------------------------------------------------------------------------
  const pass = 'correct horse battery';
  const manifestJson = JSON.stringify(manifest);
  const iv = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);
  const file = encryptExport(pass, manifestJson, text, { iterations: EXPORT_KDF_ITERATIONS, chunkSize: 1024, salt, iv });
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  check('magic', Buffer.from(file.subarray(0, 7)).toString('ascii') === 'GERPJX1');
  check('version byte', file[7] === 1);
  check('iterations @8', dv.getUint32(8, false) === 210_000);
  check('salt @12', hex(file.subarray(12, 28)) === hex(salt));
  check('iv @28', hex(file.subarray(28, 40)) === hex(iv));
  check('chunk size @40', dv.getUint32(40, false) === 1024);
  const mlen = dv.getUint32(44, false);
  check('manifest @48 plaintext', Buffer.from(file.subarray(48, 48 + mlen)).toString('utf8') === manifestJson);
  const h = parseHeader(file);
  check('parseHeader manifest', JSON.parse(h.manifestJson).terminal.code === 'POS-01');
  const textBytes = Buffer.byteLength(text, 'utf8');
  const expectedChunks = Math.max(1, Math.ceil(textBytes / 1024));
  check('file size = header + chunks', file.length === 48 + mlen + textBytes + expectedChunks * (4 + 16), { len: file.length, textBytes, expectedChunks });
  const dec = decryptExport(file, pass);
  check('round trip', dec.plaintext === text);
  check('round trip verify', verifyExportDocument(JSON.parse(dec.plaintext)).ok);
  throws('wrong passphrase', () => decryptExport(file, 'correct horse batterY'), /passphrase/);
  const badManifest = Uint8Array.from(file);
  badManifest[60] = badManifest[60]! ^ 1; // inside the plaintext manifest → AAD differs
  throws('changed manifest refused', () => decryptExport(badManifest, pass));
  const flipped = Uint8Array.from(file);
  flipped[file.length - 30] = flipped[file.length - 30]! ^ 0x40;
  throws('flipped ciphertext byte refused', () => decryptExport(flipped, pass));
  throws('truncated mid-chunk refused', () => decryptExport(file.subarray(0, file.length - 5), pass));
  // Drop the final chunk exactly: the (non-final) previous chunk then sits last → refused.
  const finalLen = (textBytes % 1024 || 1024) + 16;
  throws('dropped final chunk refused', () => decryptExport(file.subarray(0, file.length - 4 - finalLen), pass));
  throws('extra bytes refused', () => decryptExport(Uint8Array.from([...file, 0, 0, 0, 16, ...new Uint8Array(16)]), pass));
  throws('not an export', () => parseHeader(new Uint8Array(100)), /magic/);
  // Exact multiple of the chunk size and an empty body.
  const exact = 'a'.repeat(2048);
  check('exact-multiple body', decryptExport(encryptExport(pass, '{}', exact, { iterations: 1000, chunkSize: 1024 }), pass).plaintext === exact);
  check('empty body', decryptExport(encryptExport(pass, '{}', '', { iterations: 1000, chunkSize: 1024 }), pass).plaintext === '');
  // Random salt / iv → two files of the same data differ.
  check('random salt/iv', hex(encryptExport(pass, '{}', 'x', { iterations: 1000, chunkSize: 1024 })) !== hex(encryptExport(pass, '{}', 'x', { iterations: 1000, chunkSize: 1024 })));
}

main().then(
  () => {
    console.log(`${checks - failures}/${checks} checks passed`);
    process.exitCode = failures ? 1 : 0;
  },
  (e: unknown) => {
    console.log(`ERROR ${e instanceof Error ? e.stack : String(e)}`);
    process.exitCode = 1;
  },
);
