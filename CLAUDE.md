# CLAUDE.md — Herzallah POS (حرز الله — عالم النظافة)

Persistent context for Claude Code sessions. **Rules live in `AGENTS.md` (imported below) — they override anything here.**
Map + roadmap: `HANDOVER.md`. Approved spec: `docs/superpowers/specs/2026-11-28-herzallah-pos-design.md` (**§19 overrides everything above it**).
Approved mockups (follow literally): `docs/design/approved-pos-screen.html`, `docs/design/approved-print-templates.html`.

@AGENTS.md

## Product & context

Offline-first Arabic (RTL) desktop accounting + POS for a cleaning-products shop in **Gaza**: one Windows laptop on generator
power, intermittent internet, ILS + occasional USD/JOD cash, wallets (بنك فلسطين، بال باي، جوال باي). Roles: **owner** (المالك) and
**cashier** (الكاشير). No VAT, no double-entry chart of accounts — balances come from `party_ledger` and cash boxes only.
Price tiers: `retail` مفرق · `wholesale` جملة · `super_wholesale` (UI label: **سعر خاص**; reports still say جملة الجملة).
Merchant terms used in the UI: عدد الحبات بداخلها (unit factor), بونص / مجاني (free bonus), حد التنبيه للنواقص (min stock), كرتونة / شوال / حبة.

**Current version: 1.5.2** (root + every workspace `package.json`; web reads it via Vite `__APP_VERSION__`, desktop via `app.getVersion()`;
fallback literal in `apps/web/src/lib/version.ts`). v1.3.0 = migrations 0002 + 0003, the audit fixes, document cancellation,
automatic Supabase backup and the safeStorage passphrase (see Known open issues). v1.3.1 = small/scaled screens (window sized from
the work area + «حجم الواجهة» zoom, sticky POS totals/buttons). v1.4.0 = stock count sessions (migrations 0004 + 0005), pricing margins, per-device auto backup,
purchase documents and the 2026-12-03 audit phases 1–3 (see «Audit 2026-12-03»). v1.5.0 = «المبيعات» tab (filters, summary, invoice
Excel, permanent invoice delete), customer delete (keep documents / remove everything, migration 0006), skippable open/close-day dialogs
(rule 10l). v1.5.1 = «حجم الواجهة» slider 60 %–120 % (header button + Settings, IPC `ui:preview-zoom` while dragging, rule 13b)
and the full update dialog (`parseReleaseNotes` in shared, `autoUpdater.fullChangelog = true`, «عرض كل المميزات الجديدة»).
v1.5.2 = owner-only report `owner-funds`, notes in the cash screen and report, box amounts in currency units, `data-short` (rule 13b).
Installer: `Herzallah-POS-Setup-1.5.2.exe`.
Bump all five `package.json` files (+ internal `@herzallah/*` dependency pins) together on release.

## Monorepo map

```
packages/shared/src     pure TS, no deps, used by server AND web
  money.ts digits.ts    agorot math: parseShekel/formatShekel/percentOf(half-up)/allocate(largest remainder)/mulDivRound(BigInt)
  wac.ts                applyPurchase / applySale / applyReturnIn / applyRemoval (weighted average, last unit takes all value)
  units.ts fx.ts        toBaseQty/formatQty; Currency, RATE_SCALE=1e6, toIls (JOD = 3 decimals)
  search.ts tafqeet.ts  normalizeArabic + tokenized matchesAll; amountToArabicWords
  smart-invoice.ts      offline AI-invoice JSON parser, AI prompt, matchSupplier, matchSmartInvoiceItem
packages/server/src
  db/client.ts          openDb(): applies staged restore, WAL + synchronous=FULL + foreign_keys + busy_timeout, runs migrations
  db/schema/*.ts        Drizzle schema (catalog, inventory, sales, purchases, parties, finance, cash, system)
  services/*.ts         ALL business/money rules (see subsystem table)
  http/app.ts           buildApp(): CORS (loopback; `null`/file:// only with the launch token), launch-token gate, in-memory bearer tokens (14 h), error mapping
  http/*-routes.ts      catalog, pos, parties(+purchases), cash, report, settings
  http/server.ts        startServer(): 127.0.0.1:4317, BackupManager, onClose = exit backup + optional cloud sync + WAL truncate
  http/dev.ts           dev entry (data/demo.db, auto-seed)
  seed/                 defaults.ts (users, PINs 1234/1111, settings), demo.ts (seedDemo, idempotent), reset.ts (WIPE_ORDER), cli.ts
packages/server/drizzle  forward-only SQL migrations: 0000_init, 0001_clearing_vouchers, 0002_purchase_return_item_link, 0003_expense_status, 0004_stock_count_sessions, 0005_stock_count_frozen, 0006_customer_soft_delete (+ meta/_journal.json)
packages/server/test     integration tests (temp DB + seedDemo + buildApp(db).inject)
packages/shared/test     unit tests
apps/web/src            React 19 + Vite 8 + Tailwind v4 + Radix Dialog + TanStack Query + lucide
apps/desktop/src        Electron 45.5.0 main.ts / preload.ts (esbuild → dist/*.cjs); scripts/copy-web.mjs copies web/dist → web/
```

## Commands (repo root, Windows; use `npm.cmd`/`npx.cmd` from PowerShell)

```bash
npm install
npm test                         # vitest run — 315 tests / 33 files (v1.5.2, 2026-12-07)
npm run typecheck                # tsc shared, server, web (--noEmit), desktop
npm run build -w @herzallah/web
npm run dev -w @herzallah/server # API http://127.0.0.1:4317, DB data/demo.db
npm run dev:web                  # Vite http://localhost:5173, proxies /api → 4317
npm run build                    # = desktop build: web build + copy:web + esbuild main/preload
npm run package:win -w @herzallah/desktop    # electron-builder NSIS, --publish never (run build + rebuild:native first)
npm run release:github -w @herzallah/desktop # --publish always (needs $env:GH_TOKEN)
npm run dist                     # build + rebuild:native (better-sqlite3 for Electron ABI) + NSIS
cd packages/server && npx drizzle-kit generate --name <change>   # after any schema edit
```

**Test gotcha (Windows):** if the shell cwd has a lowercase drive (`c:\…`, e.g. VS Code / Git Bash), vitest loads twice and *every*
suite fails with "Vitest failed to find the runner" / "Cannot read properties of undefined (reading 'config')". Run from an
uppercase-drive cwd: `Set-Location 'C:\Users\mozar\Desktop\herzallah'; npx.cmd vitest run`.
Never put the Electron native rebuild in `postinstall` (tests need the Node ABI). Port 4317 can stay held by an orphaned
`tsx` child: `Get-NetTCPConnection -LocalPort 4317 | % { Stop-Process -Id $_.OwningProcess -Force }`.

## Non-negotiable invariants (summary — full text in AGENTS.md)

1. **Money = integer agorot** everywhere (DB, services, and web math). Shekel text → `parseShekel`; never `x * 100` on floats.
   FX: `foreign_amount` (box currency minor units) + `ils_amount` + `exchange_rate_micro`; USD/JOD boxes reconcile in their own currency.
2. **Quantities = integer base units** (`base_qty = qty × factor`). Fractional purchase qty (≤3 decimals) is split into ≤2 base-unit
   lines (`fractionalLine` in purchases.ts) so `total = qty × unitCost` holds with no residue.
3. **WAC**: `cogs` frozen on the sale line; never rewritten. Negative stock (owner-approved) is costed provisionally at
   `lastCostAgorot/lastCostBaseQty`; the next purchase books the difference as a `cost_variance` movement.
   **Bonus/free lines** (`isBonus`, cost must be 0): enter stock + batches at zero value, do **not** update `lastCost*`, WAC falls naturally.
   Purchase discount is `allocate`d into line `stockCost`. Purchase returns leave at purchase value (`removeStockAtValue`), residue → `cost_variance`.
4. **Batches FEFO** (earliest expiry, NULL last); sale lines record `invoice_item_batches`; returns/voids restore the same batches.
5. **Balances are sums**: customer = Σ(debit−credit), supplier = Σ(credit−debit) of `party_ledger`; stock = `stock_movements`. Tests reconcile.
6. **One transaction per financial operation** (`db.transaction`, nested = savepoint). better-sqlite3 is synchronous, so a service call never interleaves.
7. **Documents**: numbers from `doc_sequences` per type; invoices never deleted — void + reissue keeps number, `version+1`, `replaces_invoice_id`.
8. **Clearing vouchers never write `cash_transactions`.**
9. **Permissions in the service layer**: `authorize()` → `OwnerApprovalRequired` (403 + `actions`) → UI `useOwnerApproval` resends `ownerPin`
   → service re-verifies + `auditApprovals` (`audit_log.approved_by_user_id`). Guarded actions: `GUARDED_ACTIONS` in `services/authz.ts`
   (`price.below_cost` and `fx.rate_override` are always forced on by `getPermissions`). Owner-only writes: `requireOwner(req)`.
   **Every owner-PIN check goes through `verifyOwnerPin(db, pin, actorId)`**, which applies the shared `PinThrottle`
   (per database via `pinThrottle(db)`). **One counter per target PIN**: the owner PIN (`OWNER_PIN_KEY`) is shared by owner login and every
   owner-PIN check, whoever asks; each cashier has `userPinKey(id)`. 5 wrong → lock 1 min, the next 5 → 5 min, then 15 min (cap);
   the level resets after 24 h quiet. Counters persist in `settings` key `security.pin_throttle` (written outside transactions), so a
   restart does not reset them. Never compare owner PINs anywhere else; 4–8 digit PINs stay valid.
   A PIN is only verified when an action is actually gated (an unneeded `ownerPin` is ignored, not checked).
10. **Cashier cost confidentiality**: cashier responses must never contain cost, WAC, stock value, purchase totals, supplier balances
    or profit. Strip server-side (pattern: `role === 'owner' ? {...} : {}` in products.ts / dashboard.ts / reports.ts). The cashier only gets
    a boolean below-cost badge (`belowCostLineIndices`). Reports enforce this **in `services/reports.ts`** (UI `owner:true` flags only
    hide menu items): owner-only `profit-loss`, `inventory`, `customer-profitability`, `purchases`, `owner-funds`, supplier `party-statement`;
    stripped for cashier: `value`/`stockValue`/`profit` columns, supplier rows in `debt-aging`, `purchase`/`purchase_return`/`payment`
    rows in `cash-movements`. `test/security.test.ts` sweeps every `REPORT_IDS` entry (JSON + .xlsx) as cashier — extend it for new reports.
10b. **Exchange rates**: `exchange_rates` is owner-maintained. `resolvePayments` uses the stored rate when `rateMicro` is omitted and
    flags `rateOverride` when it differs; services add `fxOverrideActions(payments)` to `authorize` (sales, receipts, expenses, transfers).
    `recordCash` stores a new rate only for an owner's override; approved cashier overrides and voids/refunds never change it.
10c. **Below-cost guard** (`sales.ts` `belowCostLines`): exact BigInt `net × stockQty < stockValue × baseQty` after `allocate`-ing the
    invoice discount (last cost when no stock). The live badge (`belowCostLineIndices`) is owner-only; a cashier is checked at post time.
10d. **Cash screen** (`/api/cash-movements`): for a cashier, `purchase` / `purchase_return` / `payment` rows arrive as `type: 'admin'` with
    amounts only (no doc id/number, reference, notes) so the drawer still reconciles. Notes on owner deposits / withdrawals
    (`OWNER_FUND_TYPES`) are owner-only too, here and in the `cash-movements` report. Movement names: shared `CASH_TYPE_LABELS`.
10e. **Draft ownership** (`drafts.ts` `loadDraft`): owner reaches all drafts; cashier reaches own drafts and other cashiers' *held*
    invoices, never an owner's draft/held invoice. Saving someone else's draft keeps its author.
10f. **Cancelling documents** (`services/voids.ts`, owner only): receipts, supplier payments, clearing vouchers and expenses are never
    deleted — reversing ledger/cash rows (`receipt_void`, `payment_void`, `clearing_void`, `expense_void`) go into today's open day,
    status becomes `voided`, `audit_log` records it. Voided expenses are excluded from P&L and the dashboard (`status = 'posted'`).
    Sales invoices use `voidSale`; transfers are corrected by a reverse transfer; purchases by a purchase return.
10g. **Master-data deletes** (owner): products, customers and suppliers are deleted only when never used (drafts/held invoices count);
    otherwise deactivate. A deactivated product cannot be sold (`product.inactive`, reissue of an old invoice excepted).
10h. **Dates in routes** use `http/validation.ts` `isoDate` (real calendar dates only).
10i. **Automatic cloud backup** (`AutoBackupScheduler`, created in `startServer`, injected into `buildApp`): an `onResponse` hook
    (`changesData` in `http/app.ts`) marks the DB dirty after every successful POST/PUT/PATCH/DELETE except auth/PIN checks, the backup
    routes, previews and keystroke autosaves (`PUT /api/drafts`, hold/resume/delete, `/api/purchases/draft`; posting a draft counts).
    4 s debounce → single-flight VACUUM INTO + encrypt + **upsert of one object per computer `latest-auto-<hostname>.enc`** (`AUTO_OBJECT`; test machines never overwrite the shop copy; `CloudRestore` labels each device) (dated manual / day-close backups keep
    their names). Failures stay silent as `local_only`; retry every 60 s while dirty; `POST /api/backup/sync-now` (any user; the web calls
    it on `online`). The passphrase lives in server memory; the owner can save it on the desktop with Electron `safeStorage` (Windows DPAPI) in
    `userData/backup-passphrase.bin` (`services/passphrase-store.ts`, injected by `apps/desktop/src/main.ts` → `startServer({ passphraseStore })`),
    so the backup runs right after every restart. Never plain text, never in SQLite, never in an API response (only
    `secureStorageAvailable` / `hasSavedPassphrase`). Without safeStorage (browser dev, tests) it falls back to once-per-session.
    Restores never use the saved copy: the owner always types the passphrase.
    `GET /api/backup/sync-status`: status/times for everyone, `lastError`/`locked` for the owner only, never keys or paths.
    **Never restore automatically.** `POST /api/backup/cloud/restore` is owner-only, needs `confirm: true` + passphrase, takes the
    safety snapshot before downloading, and sets `restorePending` (no more uploads until restart). Tests fake timers and `fetch`.
10j. **Stock count sessions** (`services/stock-counts.ts`, `http/count-routes.ts`, migration 0004): owner and cashier count; lines are
    saved as counted (`counted_base` NULL = «لم يُجرد», 0 = counted zero) with `system_base` = stock at the moment of counting. Nothing
    touches stock until `approveCountSession` (guarded `stock.count_approve`, always on): it books counted − snapshot onto the current stock
    (so sales during the count are not shortages) as one `count` stock adjustment. Values (`valueDiff`, summary values, `valueDelta`)
    are owner-only. Uncounted lines never change. Cancel = owner or creator.
10k. **Pricing margins** (`settings.pricing`, basis points per tier, `packages/shared/src/pricing.ts` `derivePriceDrafts`): the product
    form fills untyped prices from cost × (1 + margin) and spreads a typed carton price to the piece by factor; typed values always win.
    Owner deposits / withdrawals work on every box (cash, wallet, bank); withdrawals still check the balance.
    Purchase invoices and purchase returns print / PDF / Excel exactly as entered (`purchaseHtml`, `exportPurchaseDocument`).
10l. **v1.5.0**: «المبيعات» tab (`screens/sales/SalesScreen.tsx`) over
    `GET /api/sales` (from/to business date, status, paymentStatus, priceTier, userId, q; legacy ?date&q unchanged) + `/api/sales/summary`,
    `/api/sales.xlsx`, `/api/sales/:id.xlsx` (built from SaleDetail: never cost/profit). **Permanent deletes** live in `services/doc-delete.ts`
    (owner + owner PIN via `requireOwnerPin` → `verifyOwnerPin`, local safety copy `safetyCopy` first, one transaction, audited):
    `POST /api/sales/:id/delete` (every version; returns only with `includeReturns`), customers `delete-preview` / `archive`
    (`customers.deleted_at`, migration 0006: hidden from every list, `customer.deleted` on sale / edit) / `purge` (refused with
    `customer.has_clearing`). Deleting removes stock movements / ledger / cash rows and rebuilds products and batches; a closed day keeps
    its counted amount and gets expected + variance recomputed. SessionGate dialogs can be skipped («تجاهل مؤقتاً», per login); a bar
    under the header (and in the POS footer) reopens them; a `session.none_open` API answer reopens them too (`lib/api.ts` event).
11. **Crash safety**: POS draft autosave (`PUT /api/drafts`, 150 ms debounce, serialized promise chain in `usePos.ts`);
    purchase form autosave in `settings` key `purchase.form_draft.<userId>`. Owner approvals are never persisted in drafts.
12. **Migrations are forward-only**; generate with drizzle-kit, may append custom SQL; restored older DBs are migrated on `openDb`.
    New tables referenced by sessions/parties → add to `WIPE_ORDER` (`seed/reset.ts`) before parents and to `test/schema.test.ts`.
13. **Offline-first**: no runtime network dependency except optional Supabase backup sync and the GitHub updater (both must fail soft).
13b. **Small screens** (v1.3.1): the shop laptop is 1366 × 768, possibly at 125 % Windows scaling (~1093 × 575 DIPs). `main.ts` sizes the
    window from `screen` work area, opens it maximized, min 960 × 560; `uiZoomFor` (`packages/shared/src/ui-zoom.ts`) sets the page zoom
    (auto ≥ 80 %, or the owner's fixed 90/100/110 % in `userData/ui-settings.json`, IPC `ui:get-zoom`/`ui:set-zoom`).
    v1.5.1: any fixed size 0.60–1.20 (two decimals, `UI_ZOOM_SLIDER_MIN/MAX`) from the slider (`components/ZoomControl.tsx`:
    header button + Settings, shared query `['ui-zoom']`, `lib/ui-zoom.ts`); dragging uses `ui:preview-zoom` (no disk write),
    release → `ui:set-zoom`; main pushes `ui:zoom`. Print/PDF windows are forced to zoom 1. Tailwind `short:`
    variant = `max-height: 760px`, or `data-short` on <html> (`lib/short-screen.ts`: CSS height × zoom ≤ 760, so zooming out keeps it compact). The POS totals + buttons are a sticky footer; pay / close-day dialogs keep their confirm row sticky.
    Re-check new screens at 1093 × 544 with zoom 0.8 and 1.0: no horizontal overflow, primary actions visible without scrolling.
    Dialog confirm rows use `DialogActions` (`components/ui/dialog.tsx`, sticky footer); the POS scan box is sticky under the header
    (`top: var(--header-h)`) and its results list draws above the sticky footer.
13c. **Renderer hardening** (audit 3.2/3.4): `main.ts` makes a random per-launch token, preload reads it (`ipcRenderer.sendSync('app:launch-token')`)
    and `lib/api.ts` sends it as `x-herzallah-launch`. `buildApp({ launchToken })` then refuses any /api request without it (403 `auth.launch`)
    and only then accepts `Origin: null` / file://. Without a token (dev, `inject` tests) only missing / localhost origins pass.
    The built web gets a CSP meta (`APP_CSP` in `apps/web/vite.config.ts`, build only); Electron grants no permission except
    `clipboard-sanitized-write`. Escape every value put into print/label HTML with `esc()` (`lib/print.ts`).
13d. **Sessions** (audit 3.4): `auth.user_invalid` → 401; deactivating a user or changing their PIN drops their tokens
    (`revokeUserTokens`, the owner's own token kept).
13e. **Supabase key** (audit 3.3): kept in Electron safeStorage (`userData/supabase-key.bin`, `createSafeStorageSecretStore`), never in
    SQLite when the store is available; a legacy key is migrated on start and scrubbed from local backup files; every VACUUM INTO copy
    goes through `stripSecretsFromCopy`. `GET /api/settings` only says `keyConfigured` / `keyInSecureStorage`. Outside Electron it stays in SQLite.
13f. **Box checks** (audit 2.10 + 3): returns, sale voids, expenses, supplier payments, **receipt voids and cash paid on purchases** call
    `negativeBoxActions()`: a cashier → owner PIN (`cash.negative_box`), the owner → `cash.box_short` until `allowNegativeBox: true`
    (audited). The web wraps these calls in `withBoxConfirm`.
13g. **Business date** (audit 2.12 + 3): ledger rows, expenses and the dashboard use the open day's `business_date`; profit-loss,
    top-performance, payment-methods, reorder and customer-profitability filter sales/returns by it too (`bizDate`/`inDays` in reports.ts).
    Stock movements, audit, item movement and returns-adjustments stay on calendar time.
14. **UI**: all text Arabic, RTL, dates dd/mm/yyyy, Western digits, base font ≥16px; navy primary, green only pay/save, red only debt/delete,
    amber selection/alerts; amounts in `num` class; forms never submit on Enter (barcode scanners); dialogs autofocus `[data-autofocus]`.
    Date fields use `components/ui/date-input.tsx` `DateInput` (dd/mm/yyyy text + calendar button; `parseDayMonthYear` in shared), never
    a bare `type="date"`. Tier names come from `/api/shop` `priceTierNames` (`fetchShop` in `lib/shop.ts` → `TIER_LABELS`; server
    `getTierNames`), in print too. New customer/supplier/product names show `SimilarNameHint` (shared `similarNames`), never blocking.

## Subsystem → key files

| Subsystem | Server | Web / Desktop |
|---|---|---|
| Auth / RBAC | `http/app.ts` (login, tokens), `services/authz.ts` (authorize, verifyOwnerPin, PinThrottle), `services/auth.ts` (scrypt PINs) | `auth/AuthContext.tsx`, `components/OwnerPinDialog.tsx`, `PinPad.tsx`, `screens/LoginScreen.tsx` |
| POS / sales | `services/sales.ts` (postSale, below-cost check), `drafts.ts`, `sales-admin.ts` (void/reissue), `returns.ts`, `http/pos-routes.ts` | `screens/pos/PosScreen.tsx`, `usePos.ts`, `PosDialogs.tsx`, `SalesDialogs.tsx`, `components/PaymentLines.tsx` |
| Quick-Pick grid | `services/products.ts` `getQuickPicks`/`toggleQuickPickPin` (settings key `pos.quick_picks`) | `PosScreen.tsx` drawer |
| Catalog / units | `services/products.ts`, `excel.ts`, `http/catalog-routes.ts` | `screens/products/*` (`ProductFormDialog`, `ProductsList`, `ShelfLabelsDialog`, `lib/barcode.ts`) |
| Inventory | `services/stock.ts` (receive/issue/return/removeAtValue), `inventory.ts` (damage, count, opening) | `products/InventoryPanels.tsx` |
| Purchases + Smart Import | `services/purchases.ts` (postPurchase, fractionalLine, returns, suggested draft, form draft), routes in `http/parties-routes.ts` | `screens/purchases/PurchasesScreen.tsx`, `SmartPurchaseImportModal.tsx`; parser `packages/shared/src/smart-invoice.ts` |
| Parties / vouchers | `services/parties.ts`, `finance.ts` (receipt, payment, expense, clearing), `ledger.ts` | `screens/parties/*` |
| Cashbox / shift | `services/cash.ts` (sessions, boxes, resolvePayments, recordCash), `box-transfers.ts`, `http/cash-routes.ts` | `screens/cash/CashScreen.tsx`, `SessionGate.tsx`, `lib/whatsapp-card.ts` (shift digest; profit omitted for cashier) |
| Reports / dashboard | `services/reports.ts` (16 reports, `exportReportExcel`), `dashboard.ts`, `http/report-routes.ts` | `screens/reports/ReportsScreen.tsx` (`owner:true` flags only hide menu items; RBAC is server-side), `DashboardScreen.tsx` |
| Settings | `services/settings.ts`, `http/settings-routes.ts` (all owner-only) | `screens/settings/SettingsScreen.tsx` |
| Backup / restore | `services/backup.ts` (VACUUM INTO + integrity_check, 30-file rotation, gzip+scrypt+AES-256-GCM `HZBK001`, Supabase private bucket, `cloudFetch` 10 s timeout, live `latest-auto.enc`, `listCloud`, `restoreCloudObject`, staged restore applied by `openDb`), `services/auto-backup.ts` (`AutoBackupScheduler`) | `components/SyncStatusIndicator.tsx` (header), `screens/settings/CloudRestore.tsx`, Settings → backup tab |
| Printing / PDF | — | `lib/print.ts` (80 mm / A4 templates), desktop IPC `print:html`, `pdf:save` |
| Electron / updater | `startServer` in-process | `apps/desktop/src/main.ts` (single-instance, first-run empty/demo choice, `userData/shop.db`, electron-updater GitHub `mmashharawi2021-cell/herzallah`, `autoDownload=false`, unsigned → signature check disabled, `prepareForUpdate` pre-update snapshot), `preload.ts` (`window.electronAPI`), `components/UpdateBanner.tsx`, `AboutDialog.tsx` |
| Packaging | — | `apps/desktop/package.json` `build`: NSIS, `artifactName: Herzallah-POS-Setup-${version}.${ext}` (ASCII for GitHub), migrations in `resources/drizzle`, `better-sqlite3` asarUnpack |

## Audit 2026-12-03 (merged into `main`, released as v1.4.0)

Full list with decisions: `.claude/audit-todo.md`. Phase 1 (`test/v141.test.ts`): supplier payments / clearing owner-only,
reorder without supplier for cashier, decimal discount limits, in-app dialogs instead of window.prompt, one open stock count and
frozen approved values (migration 0005), instant-Enter scans. Phase 2 (`test/audit2.test.ts`): 400/404 never 500 (`request.invalid`,
`not_found`, `amount.invalid`, `MAX_AGOROT` 1e11, `MAX_QTY` 1e6), customers/suppliers `POST /api/{customers|suppliers}/:id/active` +
`?includeInactive=true` (inactive customer cannot buy, can still pay), credit-off really gated, discounts no longer stack, exact
return refunds and batches = stock, box checks, re-activated boxes in the day close, purchase returns in parts exact, deletes vs counts
(`product.in_count`, `category.in_count`), disabled currencies (`payment.currency_disabled`), `draft.stale_edit`. Phase 3
(`test/audit3.test.ts`): items 13c–13g above, small screens, dd/mm/yyyy dates, tier names, dashboard briefing, polish.

## Known open issues (audit 2026-12-02)

All audit items are closed and merged into `main` as v1.3.0:
- Phase 1 (`test/security.test.ts`): report cost/supplier leaks, owner-PIN brute force, cashier exchange rate, v120 test dates, draft ownership.
- Saved passphrase (`test/passphrase-store.test.ts`): safeStorage store, unavailable/unreadable fallback, owner-only save/clear,
  no leak anywhere, restores still require typing it.
- Auto cloud backup (`test/auto-backup.test.ts`): state transitions, debounce + single-flight, offline retry, locked session,
  no automatic restore at start-up, manual cloud restore (owner only, safety first).
- Lifecycle audit (`test/lifecycle.test.ts`): CRUD + cancel + restore for every module; added voucher/clearing/expense
  cancellation (migration 0003), customer delete, inactive-product sale guard, real-date validation, visible restore/upload and
  held-delete errors; a real v1.2.2 (0000–0001) database upgrades to 0003 with every record and balance intact.
- Phase 2 (`test/phase2.test.ts`, `packages/shared/test/smart-invoice.test.ts`): masked supplier cash rows; exact below-cost guard with
  no cashier oracle; `purchase_return_items.purchase_item_id` (migration 0002, legacy NULL rows backfilled when unambiguous, otherwise
  spread over matching lines in `getPurchaseDetail`); strict smart-invoice values + comment-free prompt + unit-mismatch warning;
  agorot-exact smart import with local dates and retry re-matching; 10 s Supabase timeouts (`cloudFetch`); Electron navigation guards
  and a no-JS print window; `listProducts` ids in SQL; dead `priceCost` removed; free return of an unknown-cost product refused
  unless damaged (`return.cost_unknown`).

Residual / by design:
- A cashier can still learn that a price is below cost from the 403 at posting (one owner-PIN prompt per attempt, audited).
- Smart-invoice token matching can still pick a similar product; the review screen badges it "مطابق بالاسم — تأكد".
- Electron update signature verification is disabled (unsigned builds); integrity relies on the sha512 in latest.yml over HTTPS.
- The refund inside an invoice edit (void + reissue) is not box-checked on its own: it nets with the new payment.
- `uuid` < 11.1.1 via exceljs (npm audit) is not reachable here — note only.
- The seeded name of `super_wholesale` is still «جملة الجملة»; the owner can rename it (Settings) and every screen + print follows.

## Working conventions

- Phase-by-phase; one conventional commit per phase/part; never commit `*.db`, `node_modules`, `.env`, release artifacts.
- Every feature ships with integration tests that reconcile money, stock and boxes; keep `npm test` + `npm run typecheck` green.
- Services throw `BusinessError(arabicMessage, code)`; routes zod-validate (Arabic field labels in `FIELD_LABELS`, `http/app.ts`).
- Ask invoice/accounting clarifications interactively (AskUserQuestion) rather than guessing.
