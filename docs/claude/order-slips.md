# Invoice mode per terminal — order slips (app 1.7.1)

Owner decision 2026-12-05. Server: GamotERP branch `feature/pos-invoice-mode` (`lib/invoice-mode.ts`, `lib/order-slips.ts`,
contract `PosTerminalInfo.invoice_mode` / `order_slip`, `SalePayload.document_type` / `slip_ref`,
`SyncOpResult.order_slip_number`, `PosRefundRequest.slip_ref`, `PUT /pos/sales/:batch_id/bir-invoice-number`; full rules
in GamotERP `apps/pharma/docs/claude/pos-android.md` "Invoice mode (order slips)").

## File map

| File | Owns |
|---|---|
| `src/sale/orderSlip.ts` | PURE: the additive contract types (until the branch reaches the backend's main — then import them and delete the copies), `invoiceModeOf` / `orderSlipInfoOf` (cached bootstrap; absent = BIR), `invoiceModeLabel`, `slipRef` ("<terminal code>-000123", returns "-RT-", ≤ 40 chars), `documentFields` (op `document_type` / `slip_ref`), `isOrderSlipPayload`, `orderSlipNumberOf` / `documentNumberOf` / `receiptNumberOf`, `refundModeProblem`, `birInvoiceNumberInput`, `applyOrderSlip` (slip form of the shared receipt — a fallback mirror of `lib/receipt-layout.ts` used only while the shared `assembleReceipt` doesn't return `order_slip`), `ORDER_SLIP_NO_READINGS`. Self-test `scripts/order-slip-selftest.ts` |
| `src/db/localStore.ts` | `recordSale` (slip mode: own counter meta `order_slip_next`, `sales.invoice_seq` stored as −seq, local `invoice_number` = slip ref, no journal entry), `recordVoid` (a slip's void not journaled), `recordLocalRefund` (`slipRef` → return no. = it, not journaled), `peekSlipSeq` / `peekSlipReturnSeq` / `commitSlipReturnSeq` (meta `order_slip_return_next`), `NOT_SLIP_SQL` (slips out of X / Z / auto-Z), `readZState` (no Z-closed day in slip mode), `runAutoZ` / `recordReading` (nothing / refused in slip mode) |
| `src/sale/receipt.ts` | `buildReceipt` (slip source from the payload + sync result + snapshot `birInvoiceNumber`), `receiptTextLines` (slip layout), `rememberSlipBirInvoiceNumber` |
| `src/components/sale/ReceiptView.tsx` | on-screen slip layout (same sections as the text) |
| `src/components/sale/SlipBirInvoiceDialog.tsx` | "BIR invoice no." dialog (PUT …/bir-invoice-number; online, password sign-in) |
| `src/screens/SalesTodayScreen.tsx` | slip number in the list; "BIR invoice no." button on a synced local slip; Refund passes `orderSlip` |
| `src/screens/ReceiptScreen.tsx` | a slip's reprint is not journaled (`recordReprint` skipped) |
| `src/screens/RefundScreen.tsx` | return slips (slip-return counter, `slip_ref`, sale by batch_id); BIR invoice return refused on a slip terminal |
| `src/screens/SellScreen.tsx` / `SettingsScreen.tsx` / `BirReadingsScreen.tsx` / `SyncStatusScreen.tsx` / `ReceiptScreen.tsx` | "Order slips" banner (Sell, Readings) / read-only "Invoice mode" line (Settings) / slip number (Check-in list, receipt screen, thank-you) |
| `src/api/client.ts` | `api.setSlipBirInvoiceNumber`, `api.refund` (slip fields) |

## Rules

- **The mode comes only from the cached bootstrap** `terminal.invoice_mode` (admin portal; a change arrives as a
  realtime `terminal` notice → re-bootstrap). Tenants never change it — the tablet only shows it.
- **A sale's kind is its own payload `document_type`** (what was printed), never the terminal's mode now: receipts,
  voids, refunds and reading exclusions all read the sale's payload. Every new SALE op carries `document_type`
  (`BIR_INVOICE` too); a slip also `slip_ref`.
- **Numbering:** a slip uses the tablet's OWN slip counter (meta, never reset or decreased; `invoice_seq` = that value);
  the BIR invoice / return counters NEVER move for a slip (the BIR series stays gapless across mode changes). The
  official `OS-<branch>-000001` comes back as `order_slip_number` at sync (shown on reprints, lists, Check-in).
- **Out of BIR:** slips (and their voids / returns / reprints) are never journaled (a slip reprint sends no REPRINT op), never on an X / Z, never a reason for the
  automatic Z; an ORDER_SLIP terminal makes no X / Z at all and no Z closes its selling day. Old queued readings still go
  out (the server rejects new ones from a slip terminal).
- **Printed slip:** title "ORDER SLIP" / "ORDER SLIP — RETURN" with "NOT AN OFFICIAL INVOICE" large under it and again at
  the very bottom; address-only heading (no TIN / MIN / SN); no VAT declaration block, no "Invoice No.", no POS provider
  / accreditation / PTU block; footer under the totals; "Order slip no." (after sync), "Slip ref", "BIR invoice no."
  (when recorded). Senior / PWD customer block stays.
- **Refunds:** a return is always what its sale was. A slip's return needs the sale opened from Sales today (named by
  batch_id; must have synced); a BIR invoice's return is refused on an ORDER_SLIP terminal (server 409 too). Another
  tablet's slip: Sales today marks a server sale with no invoice number as a slip (`RefundParams.orderSlip`). Submit
  waits until the mode and the row's sale are loaded (never falls back to a BIR return number).
- **BIR invoice no.:** optional, online + password sign-in, 1–40 chars, blank clears; kept on the slip's receipt snapshot.

## Device-only checks (owner)

1. Admin portal → set the terminal to Order slips → the tablet re-bootstraps: Sell shows the "Order slips" banner,
   Settings "Invoice mode: Order slips…", Readings banner + Print X / Z disabled.
2. Sell → the printed slip (58 and 80 mm): ORDER SLIP + NOT AN OFFICIAL INVOICE at top and bottom, no MIN / SN / PTU /
   provider / VAT block, Slip ref T…-000001; Settings "Next sale no." unchanged.
3. Sync → Sales today / Check-in show OS-<branch>-000001; reprint shows Order slip no. + Slip ref.
4. Sales today → BIR invoice no. → save → reprint shows it; blank clears it.
5. Next day: refund the slip from Sales today → return slip number; try a BIR invoice → refused message.
6. Midnight passes in slip mode → no automatic Z; switch back to BIR invoices (from the next day) → BIR numbering
   continues from where it was.
