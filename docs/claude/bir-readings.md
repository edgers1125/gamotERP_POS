# BIR readings on the tablet (Phase 6) — device journal, X / Z, reading sync contract

Plan: GamotERP `apps/pharma/docs/plans/bir-pos-accreditation.md` Phase 6 / G12 / D3 (the TABLET's Z is the BIR record),
`pos-offline-unlimited.md` §B (device journal) and §C (sync). Server rules being mirrored: `backend/src/lib/bir-readings.ts`
(`BirReading`, `BirReadingFigures`), table `bir_z_readings` (+ `bir_z_reading_entries`).

**v1 scope (Production Session 2026-12-05):** device journal + X / Z computed and printed from local data (offline),
reprints journaled, and the reading ops below queued for the server. **C5 (the tablet correcting its own sale) is
DROPPED for v1** — the web's Correct invoice (C1) corrects tablet sales; the tablet only prints `correction_note` when a
receipt carries one.

## File map

| File | Owns |
|---|---|
| _(filled in by the build)_ | |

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
  generated_by_user_id: number | null;   // the signed-in cashier; null = none signed in (never for a Z made by hand)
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

- Idempotent by `(device, client_uuid)`: a resend returns DUPLICATE with the same `id`.
- **Z:** stored in `bir_z_readings` with `source = DEVICE` (new column) and the device's figures as sent; entries mapped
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
