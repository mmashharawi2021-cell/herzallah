# Phase 1 — Foundation (Monorepo, Schema, Money Core) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Monorepo skeleton + complete SQLite/Drizzle schema + pure money/units/WAC/FX/search functions, all unit-tested.

**Architecture:** npm workspaces. `packages/shared` holds pure, dependency-free TS (money, units, WAC, FX, Arabic search). `packages/server` holds the Drizzle schema, migrations and `openDb()` that enforces pragmas. `apps/web` (Vite+React+Tailwind, RTL) and `apps/desktop` (Electron + electron-builder) are skeletons only in this phase.

**Tech Stack:** Node 26, TypeScript 5, Vitest, Drizzle ORM + drizzle-kit, better-sqlite3, Vite, React, Tailwind v4, Electron, electron-builder, @electron/rebuild.

**Spec:** `docs/superpowers/specs/2026-11-28-herzallah-pos-design.md` (sections 4, 5, 6, 7.3, 7.5, 11, 12, 19).

## Global Constraints

- All money = integer agorot (`INTEGER`). No `REAL` column anywhere in the schema.
- All quantities = integer base units. `base_qty = qty × conversion_factor`.
- Percent → agorot with half-up rounding; the resulting agorot is what is stored.
- Exchange rate stored as integer `exchange_rate_micro` (ILS per 1 foreign unit × 1,000,000). USD minor = 2 decimals, JOD minor = 3 decimals (fils), ILS = 2.
- SQLite pragmas on every open: `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`.
- Unique sales-invoice number only among non-voided invoices (partial unique index).
- `electron-builder` config contains `asarUnpack: ["**/better-sqlite3/**"]`; `@electron/rebuild` runs only in the desktop packaging script (never in postinstall — Vitest runs better-sqlite3 under plain Node).

## Review Focus

1. Selling more than stock (owner override) → uncovered part costed at last purchase cost; later purchase covers the negative qty and books a cost variance, never touching posted COGS.
2. Selling the last unit → COGS takes the entire remaining stock value (stock value ends exactly 0).
3. Percent discount on odd amounts (e.g. 5% of 0.99 ₪) → half-up, never fractional agorot.
4. Arabic search with hamza/ta-marbuta/alef-maqsura variants and reversed word order → still matches.
5. Second open cash session, or two non-voided invoices with the same number → rejected by DB constraints.

---

### Task 1: Monorepo scaffold

**Files:** root `package.json` (workspaces `apps/*`, `packages/*`; scripts `test`, `typecheck`), `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`; `packages/shared/{package.json,tsconfig.json,src/index.ts}`; `packages/server/{package.json,tsconfig.json,drizzle.config.ts}`; `apps/web` (Vite React TS, Tailwind v4 via `@tailwindcss/vite`, `<html dir="rtl" lang="ar">`, Cairo font, placeholder page "حرز الله — عالم النظافة"); `apps/desktop/{package.json,src/main.ts}` with electron-builder config (`appId: ps.herzallah.pos`, NSIS, `asarUnpack`), script `dist` = `electron-rebuild -f -w better-sqlite3 && electron-builder`.

- [ ] Step 1: create files, `npm install`.
- [ ] Step 2: `npm run typecheck` passes; `npx vitest run` reports "no test files" without error.

### Task 2: Money (`packages/shared/src/money.ts`)

**Produces:** `type Agorot = number`; `assertAgorot(n): Agorot` (throws on non-integer/non-finite); `parseShekel(input: string): Agorot` (accepts "12", "12.5", "12.50", "1,234.05"; rejects >2 decimals); `formatShekel(a: Agorot): string` ("1,234.50", negatives "-3.00"); `lineTotal(unitPrice: Agorot, qty: number): Agorot`; `percentOf(amount: Agorot, percent: number): Agorot` (half-up, percent up to 2 decimals via integer basis points); `sum(a: Agorot[]): Agorot`.

Tests (`money.test.ts`): parse/format round-trip; `parseShekel("0.1")===10`; `parseShekel("1.005")` throws; `percentOf(99,5)===5` (4.95→5); `percentOf(50,5)===3` (2.5→3); `percentOf(1000,12.5)===125`; `lineTotal(900,3)===2700`; `assertAgorot(1.5)` throws.

### Task 3: Units (`packages/shared/src/units.ts`)

**Produces:** `interface UnitDef { id: number; name: string; factor: number }`; `toBaseQty(qty: number, factor: number): number` (both positive integers or throws); `splitBaseQty(baseQty: number, units: UnitDef[]): { unit: UnitDef; qty: number }[]` (greedy largest factor first, omits zeros, keeps sign); `formatQty(baseQty, units): string` ("3 كرتونة + 5 حبة", zero → "0 <base unit>").

Tests: `toBaseQty(2,24)===48`; `toBaseQty(1.5,24)` throws; split 77 with {حبة 1, درزن 12, كرتونة 24} → 3 كرتونة + 5 حبة; split 12 → 1 درزن; format negative −5 → "-5 حبة".

### Task 4: Weighted average cost (`packages/shared/src/wac.ts`)

**Produces:** `interface StockState { qty: number; value: Agorot }`;
`applyPurchase(s, baseQty, lineCost): { state: StockState; costVariance: Agorot }`;
`applySale(s, baseQty, provisionalUnitCost: { cost: Agorot; baseQty: number }): { state; cogs: Agorot }`;
`applyReturnIn(s, baseQty, cogs): StockState`; `applyRemoval(s, baseQty): { state; value: Agorot }` (damage / purchase return / negative count at WAC, same rule as sale without negative allowance).

Rules (not derivable from signatures):
- Sale, covered part `c = min(q, max(s.qty,0))`: if `c === s.qty` cogsCovered = `s.value`, else `round(c × s.value / s.qty)`. Uncovered `u = q − c`: `round(u × cost / baseQty)` of provisional unit cost. Result qty may go negative; value decreases by total cogs.
- Purchase when `s.qty >= 0`: plain add, `costVariance = 0`.
- Purchase when `s.qty < 0`: `r = s.qty + q`. `newValue = r > 0 ? round(r × lineCost / q) : 0` (if `r < 0`, newValue = `round(r × lineCost / q)`, i.e. remaining negative valued at the new real cost). `costVariance = (s.value + lineCost) − newValue` (positive = provisional COGS was too low → loss booked by caller).
- Invariant: qty 0 ⇒ value 0 after every operation.

Tests: buy 24 @ 10000 → sell 7 → cogs 2917 (7×10000/24=2916.67), state {17, 7083}; sell 17 → cogs 7083, state {0,0}; sell 5 from {0,0} with provisional {cost:1200, baseQty:1} → cogs 6000, state {−5, −6000}; then buy 10 for 13000 → state {5, 6500}, costVariance = (−6000+13000) − 6500 = 500; return 2 with cogs 834 → {qty+2, value+834}.

### Task 5: Foreign currency (`packages/shared/src/fx.ts`)

**Produces:** `type Currency = 'ILS'|'USD'|'JOD'`; `CURRENCY_DECIMALS = {ILS:2, USD:2, JOD:3}`; `parseRate(s: string): number` (→ micro, up to 6 decimals); `toIls(foreignMinor: number, currency, rateMicro): Agorot` (BigInt math, half-up); `parseForeign(input, currency): number`.

Tests: `toIls(10000,'USD',3650000)===36500` ($100 @3.65); `toIls(50000,'JOD',5150000)===25750` (JD 50 @5.15); `toIls(1,'USD',3655000)===4` (0.0365→0.04); ILS rate ≠ 1,000,000 throws.

### Task 6: Arabic search (`packages/shared/src/search.ts`)

**Produces:** `normalizeArabic(s): string` (remove tashkeel U+064B–U+0652 and tatweel U+0640; أإآٱ→ا; ى→ي; ة→ه; ؤ→و; ئ→ي; Arabic-Indic & Persian digits → 0-9; lowercase Latin; collapse whitespace); `tokenize(q): string[]`; `matchesAll(haystackNormalized: string, query: string): boolean` (every token is a substring).

Tests: "مُنَظِّف أرضيات" normalizes to "منظف ارضيات"; query "ارضيه منظف" matches "منظف أرضية"; "كلور ٤ لتر" matches "كلور 4 لتر"; "فيري ليمون" does not match "فيري تفاح".

### Task 7: Schema + `openDb` (`packages/server/src/db/`)

**Files:** `schema/catalog.ts` (categories, products, product_units, unit_barcodes, batches, stock_movements), `schema/parties.ts` (customers, suppliers, party_ledger), `schema/cash.ts` (payment_methods, exchange_rates, cash_sessions, session_counts, cash_transactions, box_transfers), `schema/sales.ts` (sales_invoices, sales_invoice_items, invoice_item_batches, sales_returns, sales_return_items, return_item_batches), `schema/purchases.ts` (purchase_invoices, purchase_items, purchase_returns, purchase_return_items), `schema/inventory.ts` (stock_adjustments, stock_adjustment_items), `schema/finance.ts` (expense_categories, expenses, vouchers), `schema/system.ts` (users, settings, doc_sequences, audit_log, backups), `schema/index.ts`, `client.ts`, migrations in `packages/server/drizzle/`.

**Produces:** `openDb(file: string): { db: BetterSQLite3Database<typeof schema>; sqlite: Database }` — sets pragmas, runs migrations.

Key constraints: `unit_barcodes.barcode` UNIQUE; `products.code` UNIQUE; `product_units` UNIQUE(product_id,name); `price_tier` enum `retail|wholesale|super_wholesale`; sales_invoices partial UNIQUE(number) WHERE `status <> 'voided' AND number IS NOT NULL`; cash_sessions partial UNIQUE on `status` WHERE `status='open'`; `cash_transactions` has `currency`, `foreign_amount`, `exchange_rate_micro`, `ils_amount`; `audit_log.approved_by_user_id` (owner PIN usage source for dashboard).

Tests (`packages/server/test/schema.test.ts`, temp file DB): pragmas = wal / 2 / 1; no column declared REAL (scan `PRAGMA table_info` of all tables); duplicate barcode rejected; two non-voided invoices with same number rejected but voided+new allowed; second open session rejected.
