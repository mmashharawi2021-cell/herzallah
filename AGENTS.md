# AGENTS.md — Herzallah POS (حرز الله — عالم النظافة) · v1.5.1

Offline Arabic (RTL) desktop accounting + POS for a cleaning-products shop in **Gaza** (retail / wholesale / super-wholesale).
Read this file first, then `HANDOVER.md` (full map + roadmap). The approved spec is
`docs/superpowers/specs/2026-11-28-herzallah-pos-design.md` — **section 19 overrides everything above it**.

## Commands (run from repo root)

```bash
npm install                 # npm workspaces; Node 26
npm test                    # vitest — 312 tests (32 files) must stay green; run from an uppercase C: cwd on Windows
npm run typecheck           # tsc for shared, server, web, desktop
npm run build -w @herzallah/web
npm run dev -w @herzallah/server   # API on http://127.0.0.1:4317, DB = data/demo.db (auto-seeded)
npm run dev:web                    # Vite on http://localhost:5173 (proxies /api → 4317)
npm run seed -w @herzallah/server -- ../../data/demo.db [--clear]
cd packages/server && npx drizzle-kit generate --name <change>   # after editing the schema
```

Logins (demo): owner `المالك` PIN **1234**, cashier `الكاشير` PIN **1111**.

## Non-negotiable invariants — never break these

1. **Money = integer agorot** (`INTEGER`). No `REAL`/float column or arithmetic for money anywhere. Use `packages/shared/src/money.ts` (`parseShekel`, `formatShekel`, `percentOf` half-up, `allocate`, `mulDivRound`). A test scans the schema for REAL columns.
2. **Quantities = integer base units** (`base_qty = qty × factor`). Expiry **batches are consumed FEFO**. **Cost = weighted average** via `packages/shared/src/wac.ts`; `cogs` is frozen on the sale line and never changed retroactively; the last unit takes the whole remaining value (no residue).
3. **Permissions are enforced in the service layer**, not only the UI: `packages/server/src/services/authz.ts` → `authorize()` throws `OwnerApprovalRequired` (HTTP **403** with `actions`), the UI asks the owner PIN (`useOwnerApproval`) and resends with `ownerPin`, the service **re-verifies** the PIN and writes `audit_log.approved_by_user_id`. Cashier never receives cost/profit/stock value (stripped server-side).
4. **Crash safety**: every POS edit autosaves the draft into SQLite (`PUT /api/drafts`); `openDb()` sets `journal_mode=WAL` + `synchronous=FULL` + `foreign_keys=ON`. Every financial operation runs in **one transaction**. Owner approvals are intentionally *not* persisted in drafts.
5. **Cash boxes**: `cash_transactions` keeps `foreign_amount` (box currency minor units) separate from `ils_amount` (agorot) and `exchange_rate_micro` (ILS per unit × 1,000,000). USD/JOD boxes reconcile in their own currency. **Clearing vouchers (`clearing_vouchers`) must never write to `cash_transactions`.**

Also: every owner-PIN check goes through `verifyOwnerPin` (one escalating, persisted counter per target PIN — never compare PINs yourself); the desktop API refuses requests without the per-launch token header; the Supabase key lives in Electron safeStorage, never in backups; cash leaving a box goes through `negativeBoxActions()`; reports and ledgers use the open day's business date.

Also: balances are always the sum of `party_ledger` / `stock_movements` (tests reconcile them); invoices are never deleted (void + reissue keeps the number, `version`+1, `replaces_invoice_id`); posted documents get numbers from `doc_sequences` per doc type.

## Conventions

- TypeScript strict, ESM. Server: Fastify + Drizzle (better-sqlite3). Web: React 19 + Vite + Tailwind v4 + Radix Dialog + TanStack Query + lucide.
- Services take `DbLike` (db or transaction) and call `db.transaction(...)` (nested = savepoint). Throw `BusinessError(arabicMessage, code)` → HTTP 400 `{ error: { code, message } }`.
- New routes: zod-validate input; owner-only writes call `requireOwner(req)` (`http/catalog-routes.ts`).
- All user-facing text is Arabic. Dates `dd/mm/yyyy`, Western digits. UI colours: navy primary; **green only for pay/save buttons**; **red only for debts/delete**; amber for selected row/alerts; base font ≥ 16px. Amount cells use class `num` (LTR, right-aligned, nowrap) on the amount only, never on mixed Arabic text.
- Dates: `DateInput` (dd/mm/yyyy), never a bare `type="date"`. Tier names: `TIER_LABELS` filled from `/api/shop` (`fetchShop`). Escape HTML you build (`esc()`).
- Small screens: check new screens at 1093×544 (zoom 0.8 and 1.0); confirm rows in `DialogActions` (sticky).
- Dialogs: focus goes to `[data-autofocus]` or the first input (see `components/ui/dialog.tsx`); forms never submit on Enter (barcode scanners send Enter).
- Tests: integration style — temp DB file + `seedDemo(db)` + `buildApp(db).inject(...)`. Add tests with every feature; reconcile money, stock and boxes.
- Commits: one per phase/part, conventional titles; never commit `*.db`, `node_modules`, `.env`.
