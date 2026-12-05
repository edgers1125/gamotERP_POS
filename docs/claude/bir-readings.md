# BIR readings on the tablet (Phase 6) — device journal, X / Z, reading sync contract

Plan: GamotERP `apps/pharma/docs/plans/bir-pos-accreditation.md` Phase 6 / G12 / D3 (the TABLET's Z is the BIR record),
`pos-offline-unlimited.md` §B (device journal) and §C (sync). Server rules being mirrored: `backend/src/lib/bir-readings.ts`
(`BirReading`, `BirReadingFigures`), table `bir_z_readings` (+ `bir_z_reading_entries`).

**App 1.7.0 (versionCode 7)** = this BIR tablet release (Phase 6 + §9 + printer driver); **1.7.1 (vc 8)** adds the W1b
resend (below) and invoice mode / order slips (`docs/claude/order-slips.md` — slips never reach the journal or a reading). **v1 scope (Production Session 2026-12-05):** device journal + X / Z computed and printed from local data (offline),
reprints journaled, and the reading ops below queued for the server. **C5 (the tablet correcting its own sale) is
DROPPED for v1** — the web's Correct invoice (C1) corrects tablet sales; the tablet only prints `correction_note` when a
receipt carries one.

## File map

| File | Owns |
|---|---|
| `src/bir/journal.ts` | PURE: journal kinds, `GENESIS_HASH`, `sha256Hex`, `nextJournalEntry`, `journalEntryHash`, `verifyJournalRun` / `verifyJournalChain` |
| `src/bir/readings.ts` | PURE: `saleFiguresOf` (one sale's figures from its payload via the shared pricing), `computeReading` (THE device reading — mirrors backend `lib/bir-readings.ts computeReading`), `readingBodyDraft` / `zBodyDraft` / `figuresPayload`, `zReadingProblem`, `openReadingDays`, `resolvePreviousZ` (+ stored server-reported floor, `maxDay`; server wins at an equal counter after SERVER_Z_EXISTS), `zClosedReason` / `zClosedThroughOf` (selling after a MANUAL Z; re-exported by `src/db/policy.ts`), `manualZConfirmText`, auto-Z rules `zActivityDays` / `autoZDays` / `autoZClockProblem` / `nextBusinessDay` (`ZTrigger`), drawer helpers |
| `src/bir/readingText.ts` | PURE: `readingTextLines` (the printed X / Z = the journaled `printed_text`; a Z prints "Made Automatic (day end)" / "Manual" + "Approved by"), `reprintTextLines` |
| `src/bir/autoZ.ts` | App side of the automatic Z: `runAutoZ` (throttled 1 / min, `force` from the midnight timer) → `localStore.runAutoZ` → first print of each Z made when a printer is set up (→ `markReadingPrinted`); `startAutoZSchedule` / `stopAutoZSchedule` (midnight timer, started by `syncEngine.start`) |
| `src/bir/zApproval.ts` | Manual-Z approval: `zApprovers` (= `exportApprovers`), `verifyZApprover` (offline PIN via `cashierSession.verifyPin`) |
| `src/components/bir/ManualZDialog.tsx` | Print Z dialog: owner confirm text + approver chips + PIN → `onApproved(approver)` |
| `src/bir/readingContract.ts` | The v1 contract types below (`PosReadingOp`, payloads, results) + `lastZOf` (lenient bootstrap `terminal.bir.last_z`) + the W1b types (`PosResendRequest`, `PosResendReplyPayload`, `RESEND_REPLY`, result `resend` / `journal`). Delete once W1 / W1b are in `@pos-api/contract` on the backend's main |
| `src/bir/resend.ts` | W1b PURE: `resendRequestOf` (lenient, caps 500 / 500 / 100), `mergeResendRequests`, `planResend` (re-send / still queued / returns issued online / not_on_device / journal entries; never answers an item twice), `resendReplyPayload` (entries exactly as stored), `dueForResend` (once an hour per op), `resendSummaryText` (Readings line). Self-test `scripts/resend-selftest.ts` |
| `src/bir/clockChange.ts` / `clockWatch.ts` | §B8: pure set-clock / time-zone detection (wall vs monotonic, 5 min) / the runtime check the sync engine calls each cycle |
| `src/db/schema.ts` v6 / v7 / v8 | v8: table `resend_replies` (W1b RESEND_REPLY ops — own queue, `items_json` = what each answered). v6: tables `journal` (append-only: UPDATE / DELETE triggers), `readings` (X / Z / reprints = their signed op queue), `z_reading_entries`; `local_refunds.return_number` / `device_id`. v7: `journal` rebuilt (rows copied verbatim, triggers re-created) so `kind` accepts `EXPORT` |
| `src/bir/journalExport.ts` | B7 PURE: period / passphrase rules, `quickPeriods`, Manila day bounds, `buildExportManifest`, `exportDocumentChunks` (the document streamed as JSON text), `exportJournalBody` (EXPORT entry), `exportReminder` (30 days), `verifyExportDocument` |
| `src/bir/journalExportService.ts` | B7 app side: the manager gate (`exportApprovers`, `verifyExportApprover`), `runJournalExport` (plan → SAF save-as → native writer page by page → EXPORT entry), `journalExportReminderText` |
| `modules/pos-export/` | Local Expo module (Kotlin, no deps): `createDocument` (SAF ACTION_CREATE_DOCUMENT via `OnActivityResult`), GERPJX1 writer `beginEncryptedFile` / `writeText` / `finish` (bytes + file sha256) / `abort` (deletes the partial file); B6 `freeBytes` / `totalBytes` (StatFs on `filesDir` — the DB's volume) |
| `src/components/settings/JournalExportSettings.tsx` | Settings → "Journal export" group (last export, B6 "Storage" line, period chips / From–To, approver chips + PIN, passphrase ×2, Export); hidden on attendance-only tablets |
| `src/bir/storageCheck.ts` | B6 PURE: thresholds, `journalBytesPerDay`, `evaluateStorage` (OK / WARN / CRITICAL / UNKNOWN), `storageSummaryText` (Settings line), `storageBanner`, `isStorageFullError` / `storageFullMessageOf` / `STORAGE_FULL_MESSAGE` |
| `src/bir/storageStatus.ts` | B6 app side: zustand `useStorageStatus`, `refreshStorageCheck` (native free bytes + `localStore.journalStats`), `noteSaleRecorded` (every 50th sale) |
| `src/components/bir/StorageBanner.tsx` | B6 warning banner on Sell + Settings (nothing while OK / unreadable; hidden on attendance-only Settings) |
| `scripts/storage-selftest.ts` | B6 self-test (thresholds, growth window, wording, storage-full error mapping) |
| `src/components/bir/JournalExportReminder.tsx` | The 30-day reminder banner on Settings + Check-in (hidden on attendance-only tablets) |
| `scripts/journalExportFormat.ts` / `journal-export-decrypt.ts` / `journal-export-selftest.ts` | The GERPJX1 format in Node (twin of the Kotlin writer) / the office decrypt + verify tool / the self-test (59 checks) |
| `src/db/localStore.ts` | `appendJournal` (inside the caller's transaction) + journaling in `recordSale` / `recordVoid` / drawer ops / `recordLocalRefund`; readings API (see "Screen API"); `readZState` (previous Z, closed-through day, server-reported floor from meta `bir_server_reported_through:<terminalId>`); `recordReading` (X / MANUAL Z) and `runAutoZ` (AUTO_MIDNIGHT Zs) build + store (`storeReading`) in ONE `withDb` scope under `counterLock`; `readActivityDays` (light candidates); unprinted Zs in meta `bir_z_unprinted` (`markReadingPrinted`); reading op queue (+ W1b RESEND_REPLY rows from `resend_replies`, after the readings); W1b `resendFacts` / `opsForResend` / `queueResendReply` / resend summary (meta `bir_resend_last`); `NOT_SLIP_SQL` keeps order slips out of every reading query; B6 `journalStats` (count, text bytes, first entry, entries since) |
| `src/sync/syncEngine.ts` | `pushReadings` (POST /pos/readings after the outbox; a SERVER_Z_EXISTS result → bootstrap re-read for `last_z`), W1b `noteResend` (from /pos/sync, /pos/readings results + response, bootstrap) + `handleResend` (after `pushReadings`, own error handling), `SyncStatus.readings`, `checkClockChange` + `runAutoZ` per cycle (offline too), midnight timer start / stop |
| `src/api/client.ts` | `api.readings(ops)` |
| `src/screens/BirReadingsScreen.tsx` | Top-bar section "Readings" (route `Readings`, App.tsx; not registered on attendance-only tablets; an ORDER_SLIP terminal: "Order slips" banner, Print X / Z disabled; "Sending to the server" card shows the quiet W1b line "Server check: Re-sent N documents…"): business-day chips (open days + today), X / Z preview (monospace, as printed; warnings, late documents), Print X / Print Z (Z: `ManualZDialog` confirm + manager / owner PIN; disabled with the preview's `problem` shown), record → print (no printer / print error: recorded + shown on screen), "Z of <date> ready to print" rows (first print → `markReadingPrinted`), "Automatic Z-reading waiting" banner (`autoZPostponed`), runs `runAutoZ` on focus, past readings / reprints (View, Reprint → `recordReprint`), Verify journal, queue status. Never selling-blocked |
| `src/components/bir/readingQueue.ts` | Pure wording: `readingQueueSummary(SyncStatus.readings)` (incl. "waiting for the server to accept readings"), `readingRowBadge` — used by the Readings and Check-in screens |
| `src/screens/ReceiptScreen.tsx` `doPrint` | Every reprint (any print after the first, or opened with `reprint`) → `recordReprint({ document: 'RECEIPT', printedText })` BEFORE printing the returned lines |
| `src/screens/SyncStatusScreen.tsx` | Check-in → "BIR readings" group: queue summary, unsent / waiting / rejected, last error, "Waiting for the server to accept readings" banner when `serverNotReady` (hidden on attendance-only tablets) |
| `scripts/readings-selftest.ts` | sha256 vs Node, chain + tamper, sale figures, roles / identities / late / open days, GROSS chain + gapless counter, first-Z opening, server last_z, server-reported floor (server Z → device Z → device Z), re-enrolled first Z refused, Z rules, text width, clock; auto-Z (midnight 23:59:59 / 00:00:00, missed days, no Z for an empty day, first Z = latest day, late-doc fold, clock trust / clock ahead), manual vs auto selling block, trigger payload + print, SERVER_Z_EXISTS continuation, refund payments (190 checks) |

## Rules

- **Journal ≠ outbox.** Every sale / void / drawer op / refund (when recorded locally) / X / Z / reprint / clock change
  is ONE `journal` row written in the SAME transaction as the record (a failed append fails the sale). Syncing never
  touches it; there is no update / delete path (SQL triggers refuse both). `prev_hash` → `hash` = sha256 hex over
  `canonicalJson` of the entry without `hash`. An install that predates v6 starts the chain EMPTY (genesis prev_hash
  64 zeros) — earlier sales are not back-filled. Sale / void / drawer entries carry `printed_text: null` (v1: the receipt
  is reproducible from payload + snapshot); X / Z / reprint entries carry the exact printed text.
- **Reading figures** come from the stored payloads through the shared pricing code (as the receipt) — never re-priced
  from the catalog. Sales the server REJECTED are left out; a REJECTED void leaves the sale unvoided. A refund of a sale
  rung up on another device has no figures on the tablet → counted, with a warning (the server will flag
  READING_MISMATCH).
- **Z:** one per business day per terminal (unique index), gapless counter, GROSS grand total never decreasing.
  Previous Z = the device's own latest, or bootstrap `terminal.bir.last_z` when its counter is higher (then every document
  of a day up to that Z's date counts as reported by the server). **Server-reported floor:** a device Z computed with
  such a server date saves it (meta `bir_server_reported_through:<terminalId>`, max-only, in the Z's transaction);
  every later reading uses max(that floor, the current server date) — `resolvePreviousZ(device, server, storedFloor)` —
  so server Z → device Z → device Z never counts the server's days again as late entries, and a later bootstrap
  last_z with a lower counter never lowers it (`openReadingDays` uses the same value). No previous Z anywhere → FIRST Z:
  everything before the day folds into the opening grand total (roles OPENING / OPENING_VOIDED stay on the device, never
  sent) — so the first Z's `previous_grand_total` is that opening gross (0.00 on a new device), exactly as the server's
  first Z. **First Z refused on a re-enrolled tablet:** while the local DB holds sales / refunds of another `device_id`
  (an earlier enrollment — never on this device's readings) a FIRST Z is refused (`zReadingProblem`: "check in online
  so the server's last Z-reading is loaded"); with bootstrap last_z it isn't a first Z, so it continues the server chain.
  **Server chain continuation (W1 SERVER_Z_EXISTS):** the server closed a day first while the tablet was offline → its
  last_z has the SAME counter (date ≥ the device's, different Z) → the server's Z is previous (`resolvePreviousZ`), so the
  next device Z = its counter + 1 on its grand total, and its date becomes the server-reported floor; the same Z echoed
  back stays the device's own. A SERVER_Z_EXISTS result makes the sync engine re-read bootstrap at once.
  Z of a day ≤ the last Z's day → refused; a day with unreported sales before it (`open_days_before`) → Z the older day
  first. A manual Z needs a signed-in cashier (an automatic Z: nobody).
- **Business day = 00:00:00–23:59:59 Asia/Manila. Automatic Z (owner decision 2026-12-05, trigger `AUTO_MIDNIGHT`):** the
  tablet closes each PAST business day with activity by itself — at midnight while the app runs (`autoZ.ts` timer), else
  at the first start / sync cycle / Readings-tab visit after it (offline too). business_date = the closed day,
  generated_at = the actual corrected time, generated_by / approved_by null. Days = `zActivityDays` (server
  `lib/bir-auto-z.ts` twin: an unreported sale / refund of the day, or an unreported void of an already-reported sale on
  the void's day; a late document dated ≤ the last Z counts for the next activity day, else the day after the last Z) →
  `autoZDays`: strictly before today, oldest first, ≤ 31 per run; no Z anywhere yet → ONE first Z for the latest day.
  No activity → no Z (never a zero Z). A refused Z (e.g. first Z on a re-enrolled tablet) stops the run and is shown as
  waiting. Recorded under `counterLock` like a sale, so it can't race one; a sale stamped before midnight but recorded
  after the Z is a late entry of the next Z. An automatic Z NEVER blocks selling.
- **Clock trust for the automatic Z:** "past midnight" = `businessDate(stampClock().at)` (the monotonic-anchor corrected
  time), never the wall clock — a device clock set ahead can't close a day early. Postponed (nothing made; the reason on
  the Readings tab) while Android Automatic date & time is OFF, or with no server anchor (after a reboot) and automatic
  time not known ON (`autoZClockProblem`).
- **Manual Z (trigger `MANUAL`):** Print Z → "This closes <date>. Selling stops for the rest of the day and resumes at
  midnight." + a manager / owner PIN (`zApproval.ts`: the journal-export gate — offline PIN + `materialissuance.void` or
  VOID approver) → `approved_by_user_id` + "Approved by" printed; `recordReading('Z')` refuses without
  `approvedByUserId` and a signed-in cashier. Midnight then makes no second Z for that day.
- **Printing a Z:** every Z is recorded (journal + op) BEFORE printing and listed in meta `bir_z_unprinted` until its
  first print succeeds (`markReadingPrinted`) — an automatic Z prints by itself when a printer is set up; otherwise / on
  a print error the Readings tab shows "Z of <date> ready to print". That first print is not a reprint (nothing
  journaled); a print or reprint never advances a counter.
- **Selling after a Z (owner decision 2026-12-05):** only a MANUAL device Z (absent trigger = MANUAL: Zs before v1.1) or a
  server Z (bootstrap last_z) of the day closes selling for the rest of that day (`zClosedThroughOf` → `zClosedThrough`;
  `readZState` skips Zs whose payload has `"trigger":"AUTO_MIDNIGHT"`) — `zClosedReason`, in `blockReason` and
  re-checked in `recordSale` on the stamped `sold_at`; the till sells again at midnight. Voids are not refused (rule 6):
  a void after its day's Z is a LATE_VOID on the next Z.
- **Refund payments on X / Z:** a POS refund is always the whole sale, and the server stores its payments as the sale's
  tender lines negated (`lib/record-sale.ts`); the device does the same from the refunded sale's payload (one count per
  method per document, like the server's per-batch grouping). A refund of another device's sale has no figures here.
- **Sync:** reading ops live in `readings` (status PENDING / DONE / REJECTED, never deleted) and go to POST /pos/readings,
  never /pos/sync, only once every outbox op created before them (`outbox_high_id`) is final. 404/405/501 → kept PENDING,
  retried hourly (manual Sync now retries at once); 400 on one op → REJECTED (kept); 5xx / network → own backoff. Never
  fails the sync cycle, never blocks sale sync or selling. A response with results for only the first N ops → the rest
  stay PENDING and are resent. Each result is stored as sent (`readings.result_json`: `id` — for SERVER_Z_EXISTS the
  server's existing Z id; RECORDED with `id` null when flagged — plus `exceptions`); the printed device Z never changes.
- **Drawer on a reading:** `cash_sales` = the drawer tally's cash sales NET of cash refunds paid back here, so
  `expected_cash = opening_float + cash_sales + cash_in − cash_out` holds on every row.

## Screen API (used by BirReadingsScreen / Check-in / ReceiptScreen — see File map)

- `localStore.readingDays()` → `{ today, openDays, lastZ, zClosedThrough, unprintedZ, autoZPostponed }` — "Z needed for"
  list (oldest first), last Z, Zs never printed (`{ client_uuid, business_date, z_counter, lines }` — "ready to print"),
  why the automatic Z waits.
- `localStore.runAutoZ({ widthChars })` → `{ today, made, postponed }` (call through `src/bir/autoZ.ts runAutoZ`, which
  prints); `localStore.markReadingPrinted(clientUuid)` after a Z's first print.
- `localStore.previewReading('X' | 'Z', { businessDate?, userId, widthChars })` → `{ body, lines, problem, warnings,
  lateEntries, openDaysBefore }` — show `lines` (monospace), disable "Print Z" while `problem` is set (show it), list
  `warnings`.
- `localStore.recordReading(kind, same opts + Z: approvedByUserId / approverName)` → `{ client_uuid, payload, lines, warnings }` — journal + op saved BEFORE
  printing; then `printer.printText(lines)`. Throws the `problem` text.
- `localStore.listReadings({ type?, businessDate?, limit? })` → past X / Z / reprints (`printed_text`, `status`, `result`).
- `localStore.recordReprint({ document: 'X_READING' | 'Z_READING' | 'RECEIPT', refClientUuid, printedText?, userId,
  widthChars })` → `{ payload, lines }` — X / Z: omit `printedText` (stored text under "REPRINT #n"); RECEIPT: pass the
  reprinted receipt's text lines joined with "\n" (Receipt screen `doPrint`). `reprintCount(...)`.
- `localStore.verifyJournal()` → `{ ok, checked, head, problem }` ("Verify journal" button); `journalSummary()`,
  `listJournal({ beforeSeq?, limit?, kind? })` for a journal viewer.
- Check-in screen: `useSyncStatus((s) => s.readings)` → `{ pending, waiting, rejected, lastError, serverNotReady,
  nextTryAt }` — e.g. "Readings: 2 waiting to send (server not ready — next try 14:05)".

## Journal export (B7, `pos-offline-unlimited.md` §B 7)

- **Where / who:** Settings → "Journal export" (not on attendance-only tablets). Never selling-gated (rule 6): works
  revoked, paused, update-required, license-locked, offline. **Gate:** a manager picked from the people with an offline
  PIN on THIS tablet who hold `materialissuance.void` (sign-in permission snapshot) or are in the cached VOID approver
  list, confirmed with their offline PIN (`cashierSession.verifyPin` — same verifier + 5-try lockout as unlock, does
  NOT change who is signed in). Works offline. No new permission code (owner to confirm).
- **What:** for Manila business days from … to: the CONTIGUOUS journal seq run from the first to the last entry created
  in the period (so the chain is checkable from `first_prev_hash`), the period's X / Z / reprints with their signed ops
  (a Z's JWS over a payload naming the chain head = the signed checkpoint), and EVERY op not yet accepted (outbox
  PENDING / REJECTED + reading ops PENDING / REJECTED, any date). `journalExportPlan` pins seq range / ids first, so the
  manifest counts are exact even while sales continue; pages of 200 are streamed to the native writer.
- **After the file is complete:** one `EXPORT` journal entry (period, seq range, first / last hash, counts, file bytes +
  sha256 — never the passphrase) + meta `journal_last_export` `{ at, period }`, in one transaction. A cancelled / failed
  export leaves no entry and deletes the partial file. **Reminder:** 30 days since the last export (never exported →
  since the journal's first entry): warning banner on Settings + Check-in; never blocks.
- **Passphrase:** ≥ 10 characters, typed twice, no leading / trailing space; passed only to the native key derivation;
  never stored, never logged; the PIN and passphrase fields clear after every attempt.
- **Office tool:** `tsx --tsconfig ./tsconfig.json scripts/journal-export-decrypt.ts <file> [--out x.json] [--manifest-only]`
  (passphrase from `GERPJX_PASSPHRASE` or typed) — prints the manifest, decrypts, verifies the chain against it.

### File format GERPJX1 (`*.gerpjx`; the Kotlin writer and `scripts/journalExportFormat.ts` must match byte for byte)

| Offset | Bytes | Field (integers unsigned big-endian) |
|---|---|---|
| 0 | 7 | magic `GERPJX1` (ASCII) |
| 7 | 1 | version = 1 |
| 8 | 4 | PBKDF2 iterations (210 000) |
| 12 | 16 | salt (random) |
| 28 | 12 | iv (random) |
| 40 | 4 | chunk size = max plaintext bytes per chunk (65 536) |
| 44 | 4 | manifest length N |
| 48 | N | manifest JSON, UTF-8, **plaintext** (terminal, company / branch, device, MIN / serial / PTU / TIN, period, entry count, first / last hash, head, counts, exported by) |
| 48+N | … | chunks: `u32 L` then L bytes = AES-256-GCM ciphertext ‖ 16-byte tag (L = plaintext + 16) |

Key = PBKDF2-HMAC-SHA256(UTF-8 passphrase, salt, iterations, 32 bytes) (Kotlin computes it with `Mac` so the encoding is
UTF-8 on every Android version). Chunk i (from 0): nonce = iv with its last 4 bytes XOR i; AAD = SHA-256(bytes 0 … 48+N)
‖ u32 i ‖ u8 final (1 on the last chunk only). So the plaintext manifest is authenticated, and a changed, reordered,
truncated or extended file fails; the last chunk may be empty. The decrypted body = JSON `{ manifest, journal[],
readings[], unsynced: { outbox[], readings[] } }` (`src/bir/journalExport.ts` header comment).

## Storage check (B6, `pos-offline-unlimited.md` §B 6)

- **When:** app start (App.tsx, once enrolled), after every 50th sale recorded here (`checkout.ts` → `noteSaleRecorded`,
  in-memory counter) and each time Settings opens. **Measure:** free bytes = native `PosExport.freeBytes()` (StatFs
  `availableBytes` on `filesDir`); growth/day = (journal text bytes ÷ entries + 256 B row overhead) × entries in the last
  30 days ÷ 30 (a journal younger than 30 days: ÷ its age, ≥ 1 day) — `localStore.journalStats(sinceIso)`.
- **Levels:** CRITICAL < 30 days left; WARN < 90 days left OR < 500 MB free; else OK. No growth → days unknown, level
  by the 500 MB floor only. Expo Go / old native build → UNKNOWN (no banner; Settings says it can't be read).
- **Never blocks** (not in `policy.ts`): banner on Sell (warning / danger "Storage almost full") + Settings, and the
  Settings "Storage" line ("N GB free · about N days of journal"). A sale whose write fails with SQLITE_FULL /
  "database or disk is full" / disk I/O error is not made (`recordSale` is one transaction); `checkout.ts` rethrows it as
  `STORAGE_FULL_MESSAGE`, shown on the Payment screen.

## W1b resend (self-healing reconciliation, owner 2026-12-05) — built in 1.7.1

Server: GamotERP `feature/bir-w1b-self-heal`, contract.ts "W1b", plan `bir-pos-accreditation.md` "W1b". Owner rule: the
tablet's journal is the legal source of truth for its own invoices. The server diffs each tablet Z against its copy and
asks for what it lacks in a `PosResendRequest { client_uuids, invoice_numbers, journal_client_uuids? }` on
`PosReadingResult.resend` (that Z), `PosReadingsResponse.resend` (all open), `SyncResponse.resend` and bootstrap
`terminal.bir.resend` (absent / empty = nothing).

- **client_uuids / invoice_numbers** → the op that created each is re-sent through `POST /pos/sync` EXACTLY as stored
  (outbox row: same uuid, payload, signature; a SALE missing from the outbox — never expected — from its journal body).
  Never rebuilt, never re-signed; the server answers DUPLICATE when it has it. The results are NOT applied to the
  outbox (its state stays what the normal flow set). An op still PENDING is left to the normal queue. Each op at most
  once an hour (the server repeats an open request on every answer). A return number asked for → nothing to re-send
  (refunds are online-only: the server recorded it first) — logged only.
- **journal_client_uuids** (SALE ops the server has with different amounts) → ONE `RESEND_REPLY` reading op per
  handling: `{ terminal_id, replied_at, journal_entries, not_on_device: { client_uuids, invoice_numbers } }`, entries
  exactly as stored (every field; the server recomputes the hash and verifies the op signature). No `hints` sent (optional).
- **not_on_device** = asked for but not in this tablet's outbox / journal (a device gap; flagged by the server at once).
- Never twice: an item already answered by an earlier RESEND_REPLY (any status — a REJECTED reply stays visible, it is
  not re-made each cycle) is not answered again (`items_json`). Re-sent ops' /pos/sync results are not applied to the
  outbox (an op REJECTED locally stays REJECTED even if the server now records it — a manager sees it on Check-in).
- RESEND_REPLY ops live in `resend_replies` (schema v8), are signed like any reading op, not journaled (not a
  document), and go out with the readings (`sendableReadingOps` appends them; same results / attempts handling). The
  server's per-entry `journal` outcomes are stored in `result_json`; nothing to retry.
- Never fails a sync cycle, never touches selling. UI: only the quiet line on Readings → "Sending to the server".
- Order slips are not in W1 reconciliation (server excludes them) — a slip is never asked for.
- **Test on a device / against the W1b server** (not testable here): make sales offline, sync; on the server delete one
  synced sale's document (or alter its amounts) → print a Z → next cycle: Readings shows "Server check: Re-sent 1
  document" (or "sent 1 journal entry"); the server shows DUPLICATE / REPLACED; a number the tablet never issued comes
  back as not on this tablet; repeated answers don't re-send within the hour.

## Reading sync contract (v1, 2026-12-05) — for the server builder (W1)

Status: **defined by the tablet; server not built yet.** Field names are final unless the server builder and the tablet
builder agree a change here first.

### Transport

- **`POST /pos/readings`** — a SEPARATE endpoint, not `/pos/sync`, so an older server (404) never poisons the sale
  outbox. Device auth exactly like `/pos/sync` (`Authorization: DPoP <device token>` + `DPoP` proof); no cashier token
  (a Z may be sent long after the cashier left).
- Body `{ ops: PosReadingOp[] }` (≤ 50 per request), oldest first. Response `{ results: PosReadingResult[], server_time }`,
  one result per op, same order.
- **Ordering rule (tablet side):** a reading op is sent only when every SALE / VOID / DRAWER op created before it has a
  final status (RECORDED / DUPLICATE / REJECTED) — so the server already has every sale the Z names.
- **Old server / not built:** 404, 405 or 501 → the tablet keeps every reading op PENDING, retries at most hourly, never
  marks it REJECTED for that, and never blocks sale sync or selling. 400 on one op → that op REJECTED locally (kept,
  shown on Check-in, like a sale). 5xx / network → normal backoff.

```ts
interface PosReadingOp {
  client_uuid: string;            // RFC 4122 v4 made on the device — THE idempotency key (per device)
  type: 'Z_READING' | 'X_READING' | 'REPRINT';
  created_at: string;             // ISO-8601, the device's corrected time (stampClock) when the op was made
  payload: PosZReadingPayload | PosXReadingPayload | PosReprintPayload;
  signature: string;              // compact JWS ES256 over canonicalJson(payload), header { alg, typ: "pos-op+jws", kid } —
                                  // same key / format as SyncOp. The Z's signature IS the journal checkpoint signature.
}

// Shared by X and Z. Money = strings "123.45" (signed: returns / voids as positive amounts in their own fields, like
// BirReadingFigures). Dates YYYY-MM-DD = Asia/Manila business day.
interface PosReadingBody {
  terminal_id: number;
  business_date: string;          // the Manila business day read
  generated_at: string;           // ISO-8601 corrected time the reading was printed
  clock?: PosClockReport | null;  // as on sales (omitted when the native build can't report auto time)
  generated_by_user_id: number | null;   // the signed-in cashier; null = none signed in, and always null on an AUTO_MIDNIGHT Z
  header: {                       // what was PRINTED (snapshot from the cached bootstrap)
    min: string | null; serial_number: string | null; ptu_number: string | null; ptu_issued_at: string | null;
    tin: string | null; business_name: string | null; branch_name: string | null;
  };
  beginning_invoice_number: string | null;  // formatted "<prefix>-000123" / null when no sale
  ending_invoice_number: string | null;
  beginning_return_number: string | null;   // "<prefix>-RT-000123"
  ending_return_number: string | null;
  counts: { sales: number; refunds: number; voids: number; late: number };
  figures: {                      // = BirReadingFigures, same meanings / identities as lib/bir-readings.ts:
    gross_sales: string;          //   gross − total_discount − returns − voids = net_sales
    total_discount: string;       //   = sc + pwd + naac + solo_parent + medal_of_valor + item + transaction
    vat_adjustment: string;       //   always "0.00"
    sc_discount: string; pwd_discount: string; naac_discount: string;
    solo_parent_discount: string; medal_of_valor_discount: string;
    item_discount: string; transaction_discount: string;
    returns_amount: string; voids_amount: string; net_sales: string;
    vatable_sales: string; vat_amount: string; vat_exempt_sales: string; zero_rated_sales: string;
                                  //   vatable + vat + exempt + zero_rated = net_sales
    payments_total: string;
    withholding_amount: string;   //   payments_total + withholding_amount = net_sales (± TOTALS_MISMATCH sales)
  };
  payments: { payment_method_id: number; count: number; amount: string }[];
  cash_drawer: {                  // the device's drawer sessions overlapping the day (src/drawer drawerTally)
    session_client_uuid: string; status: 'OPEN' | 'CLOSED'; opened_at: string; closed_at: string | null;
    opening_float: string; cash_sales: string; cash_in: string; cash_out: string;
    expected_cash: string; counted_cash: string | null; variance: string | null;
  }[];
  // Every document the reading counted, by the op that created it (the tablet doesn't know batch ids of unsynced
  // sales). role = BirZEntryRole: SALE | VOIDED_SALE | REFUND | LATE_VOID (OPENING* never sent by a tablet).
  entries: { client_uuid: string; role: 'SALE' | 'VOIDED_SALE' | 'REFUND' | 'LATE_VOID'; sale_date: string }[];
  printed_text: string;           // the exact text as printed (lines joined with "\n") — for the server eJournal
  journal: { seq: number; hash: string };   // the device-journal entry of this reading: its sequence no. + sha256 (hex)
                                            // of its canonical form (the chain head at that point)
}

interface PosZReadingPayload extends PosReadingBody {
  z_counter: number;              // gapless per terminal: previous Z + 1 (first ever = server's last + 1, see bootstrap)
  reset_counter: 0;               // this system never resets the grand total
  previous_grand_total: string;   // Present Accumulated Sales of the previous Z ("0.00" for the first)
  new_grand_total: string;        // = previous + gross_sales (grand_total_basis GROSS); never below previous
  sales_for_the_day: string;      // = new − previous = gross_sales
  grand_total_basis: 'GROSS';
  // v1.1 (2026-12-05, owner design change — additive; absent = MANUAL): how the Z was made.
  //   AUTO_MIDNIGHT = the tablet closed the business day (00:00:00–23:59:59 Manila) by itself at midnight, or on the first
  //   start / sync after it; generated_at = the actual time, business_date = the closed day; generated_by_user_id null.
  //   MANUAL = a person pressed Print Z mid-day (confirm + manager/owner approval); selling stops for the rest of that day.
  trigger?: 'AUTO_MIDNIGHT' | 'MANUAL';
  // MANUAL: the manager / owner who approved it (null on AUTO_MIDNIGHT).
  approved_by_user_id?: number | null;
}
type PosXReadingPayload = PosReadingBody;   // no counter, no grand totals (an X changes nothing)

interface PosReprintPayload {
  terminal_id: number;
  printed_at: string;             // ISO-8601 corrected time
  printed_by_user_id: number | null;
  document: 'RECEIPT' | 'X_READING' | 'Z_READING';
  ref_client_uuid: string;        // the SALE op (RECEIPT) or the reading op reprinted
  print_no: number;               // 1 = first reprint, 2 = second …
  printed_text: string;
  journal: { seq: number; hash: string };
}

interface PosReadingResult {
  client_uuid: string;
  status: 'RECORDED' | 'DUPLICATE' | 'REJECTED';
  // Z_READING: the stored bir_z_readings id; REPRINT of a RECEIPT: the receipt_reprints id; X: null.
  id: number | null;
  // Never a rejection for these — recorded as the device's (D3: the tablet's Z is the record) + flagged for a manager:
  exceptions: { kind: 'READING_MISMATCH' | 'Z_COUNTER_GAP' | 'GRAND_TOTAL_CHAIN' | 'SERVER_Z_EXISTS' | 'UNKNOWN_ENTRY' | 'OTHER';
                message: string }[];
  error: string | null;           // REJECTED only (bad signature, malformed, wrong terminal)
}
```

### Server behaviour the tablet relies on (for W1)

As built (server branch `feature/bir-w1-server-readings`, 2026-12-05 — no field changes): a response after a transient
failure carries results only for the ops handled so far — ops without a result stay PENDING and are resent.
SERVER_Z_EXISTS → the server Z stays (insert-only), result `id` = that Z's id, the device Z kept verbatim in a
device-readings table + flagged. Z_COUNTER_GAP / GRAND_TOTAL_CHAIN with a higher counter and later date → still stored as
the record; counter / date going backwards → kept + flagged, `id` null. X readings are journaled + logged, not compared.
Auto-Z for a terminal that has sent a device Z waits 24 h (fixed rule).

- Idempotent by `(device, client_uuid)`: a resend returns DUPLICATE with the same `id`.
- **Z:** stored in `bir_z_readings` with `source = TABLET` (new column; values WEB / SERVER_AUTO / TABLET) and the device's figures as sent; entries mapped
  client_uuid → batch into `bir_z_reading_entries`. The server re-computes the day from its own data; any difference →
  `READING_MISMATCH` (recorded anyway). Counter not previous + 1 → `Z_COUNTER_GAP`; previous_grand_total ≠ the server's
  last new_grand_total → `GRAND_TOTAL_CHAIN`; a server (auto) Z already stored for that terminal + date →
  `SERVER_Z_EXISTS` (W1 decides how the device Z supersedes it; the tablet never changes a printed Z). Journaled in the
  terminal's server eJournal (`printed_text`) + activity log. Verifies the JWS with the device's stored public key.
- **X / REPRINT:** journaled (eJournal X_READING / REPRINT) + activity log; a RECEIPT reprint also adds a
  `receipt_reprints` row (`source` gains `DEVICE`; batch from `ref_client_uuid`).
- **Bootstrap (additive, needed for the first Z):** `terminal.bir.last_z: { z_counter: number; business_date: string;
  new_grand_total: string } | null` — the terminal's latest stored Z (any source), so a newly enrolled / reinstalled
  tablet continues the counter and grand-total chain. Missing (older server) → the tablet starts from its own last Z,
  or 0 / "0.00".
- D11: once a terminal has sent a device Z, the server's auto-Z for DEVICE terminals waits 24 h (server setting).
