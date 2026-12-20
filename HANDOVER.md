# HANDOVER — Herzallah POS v1.6.0 (2026-12-20)

Audience: the next coding agent. Read `AGENTS.md` first (rules + commands). This file is the map: what exists,
where it lives, how it behaves, and exactly what is left. **334 tests pass across 39 test files and typecheck is clean (2026-12-20, v1.6.0 = v1.5.2 + §6.17; 40 tables, migrations 0000–0011).** Security & audit fixes since v1.2.2: see `CLAUDE.md` → Known open issues and §6.10 below.

- Spec (Arabic, approved): `docs/superpowers/specs/2026-11-28-herzallah-pos-design.md` (§19 = owner's binding amendments)
- Approved mockups (follow them literally): `docs/design/approved-pos-screen.html`, `docs/design/approved-print-templates.html`
- Context: Gaza, single laptop on generator power, intermittent internet, ILS + occasional USD/JOD cash,
  wallets (بنك فلسطين، بال باي، جوال باي). Owner + cashier roles. No VAT. No double-entry chart of accounts (party ledger + boxes only).

---

## 1. Repository layout

```
packages/shared/src        pure TS, no deps (used by server AND web)
packages/server/src
  db/schema/*.ts           Drizzle schema (36 tables)      db/client.ts  openDb() + pragmas + migrate
  services/*.ts            business logic (all money rules live here)
  http/*.ts                Fastify routes (app.ts builds the app; server.ts listens on 127.0.0.1:4317)
  seed/                    defaults.ts, demo-data.ts, demo.ts (seedDemo), reset.ts (clearDemoData), cli.ts
packages/server/drizzle    SQL migrations 0000_init, 0001_clearing_vouchers, 0002_purchase_return_item_link, 0003_expense_status, 0004_stock_count_sessions, 0005_stock_count_frozen, 0006_customer_soft_delete (custom SQL may be appended)
packages/server/test       integration tests (temp DB + seedDemo + app.inject)
apps/web/src               React UI (lib/, components/, screens/)
apps/desktop               Electron main/preload, native printing/PDF, branded Windows packaging
data/demo.db               local dev DB (git-ignored)
```

## 2. `packages/shared` (pure functions, fully unit-tested)

| File | Exports |
|---|---|
| `money.ts` | `Agorot`, `parseShekel`, `formatShekel`, `lineTotal`, `percentOf` (half-up, ≤2 decimals), `allocate` (largest remainder, exact sum), `sum`, `assertAgorot` |
| `digits.ts` | `toAsciiDigits` (٠-٩), `parseScaled`, `formatScaled`, `mulDivRound`, `divRoundHalfUp` (BigInt) |
| `units.ts` | `toBaseQty`, `splitBaseQty`, `formatQty` → `"3 كرتونة + 5 حبة"` |
| `wac.ts` | `applyPurchase` (covers negative stock, returns `costVariance`), `applySale` (provisional cost for oversold part), `applyReturnIn`, `applyRemoval` |
| `fx.ts` | `Currency`, `CURRENCY_DECIMALS` (JOD = 3), `RATE_SCALE = 1e6`, `parseRate`, `parseForeign`, `toIls` |
| `search.ts` | `normalizeArabic` (أإآ→ا, ى→ي, ة→ه, tashkeel), `tokenize`, `matchesAll` (tokenized AND, any order) |
| `tafqeet.ts` | `amountToArabicWords(agorot)` → `"فقط أربعمائة وثمانون شيكلاً وخمسون أغورة لا غير"`, `numberToArabicWords` |

## 3. `packages/server/src/services` (where the rules are)

| File | Key functions / behaviour |
|---|---|
| `context.ts` | `DbLike`, `BusinessError`, `today()`, `addDays()` |
| `sequences.ts` | `nextNumber(db, docType)` — independent numbering per doc type |
| `auth.ts` | `hashPin` / `verifyPin` (scrypt) |
| `authz.ts` | `GUARDED_ACTIONS`, `getPermissions` (settings.permissions), `authorize()`, `verifyOwnerPin`, `OwnerApprovalRequired`, `auditApprovals` |
| `stock.ts` | `receiveStock` (WAC + batch), `issueStock` (WAC + FEFO, optional batch), `returnStock` (original batches), `consumeBatches`, `removeStockAtValue` (purchase return at purchase cost; residue → `cost_variance`) |
| `cash.ts` | `openSession`, `closeSession` (expected/counted/variance per box in box currency), `getOpenSession`, `resolvePayments`, `recordCash`, `boxBalance`, `sessionBoxes`, `createPaymentMethod`, `listExchangeRates` |
| `ledger.ts` | `postLedger`, `partyBalance` (customer: debit−credit; supplier: credit−debit) |
| `products.ts` | categories CRUD, `createProduct` / `updateProduct` (used units are deactivated, not deleted; base unit fixed), `generateBarcode` (EAN-13, prefix 200), `listProducts` (tokenized search; cost fields owner-only), `getProductDetail`, `productMovements`, `findByBarcode`, `updateUnitPrices` (audited) |
| `inventory.ts` | `postDamage` (FEFO or chosen batch, loss at WAC), `previewCount` / `postStockCount` (mixed units, surplus at avg cost, audited), `postOpeningStock` |
| `excel.ts` | `buildImportTemplate` (Arabic RTL, sheets الأصناف/تعليمات/مثال), `previewImport` (row-numbered errors, nothing saved), `commitImport` (all-or-nothing), `exportProducts`, `exportStatement` |
| `sales.ts` | `postSale` — tier pricing, FEFO batches → `invoice_item_batches`, ledger, boxes, change only from ILS cash, guarded actions (`discount.over_limit` >5%, `price.override` lower only, `tier.downgrade`, `credit.over_limit`, `stock.negative` needs `allowNegativeStock`), `reissue` option |
| `sales-admin.ts` | `getSaleDetail` (previous/current customer balance for A4), `listSales`, `voidSale` (restock same batches, reverse ledger, refund same boxes/currency; refused if returns exist), `reissueSale` (void + same number, version+1) |
| `drafts.ts` | `saveDraft` (every edit), `getCurrentDraft` (restore after power cut), `holdDraft`, `listHeld`, `resumeHeld`, `deleteDraft`, `draftFromInvoice` (owner edit), `postDraft` |
| `returns.ts` | `postSalesReturn` (from invoice ≤ remaining, net of invoice-discount share, original cogs & batches; free return owner-only; `toDamaged` = no restock; refund cash or account), `getReturnDetail`, `listReturns` |
| `purchases.ts` | `postPurchase` (discount spread into stock cost, free bonus lines enter stock/batches at zero value without replacing last paid cost, returns `costChanges`), `getPurchaseDetail`, `listPurchases`, `postPurchaseReturn` |
| `parties.ts` | `createCustomer` / `updateCustomer` / `createSupplier` / `updateSupplier` (opening balance = ledger row `opening`), `listCustomers`, `listSuppliers`, `getStatement` (opening before period + running balance), `DOC_LABELS` |
| `finance.ts` | `postReceipt`, `postSupplierPayment`, `postExpense`, `postClearing` (customer credit + supplier debit, **no cash rows**), `getVoucherDetail`, `getClearingDetail` |
| `dashboard.ts` | `getDashboard(role)`: sales by tier, returns, gross/net profit, receivables/payables, stock value, boxes, alerts, plus owner-only daily smart briefing (critical expiry, fast-moving shortages, FIFO overdue debts) |
| `reports.ts` | All 13 date-filtered reports, FIFO debt aging, supplier-grouped reorder suggestions, report RBAC, and generic RTL Excel export |
| `settings.ts` | Owner settings dashboard; shop/printing/tier settings; users and PINs; permissions/alerts; payment methods; currencies and exchange rates |
| `backup.ts` | Consistent `VACUUM INTO` snapshots and 30-file rotation; gzip + scrypt + AES-256-GCM; private Supabase Storage sync; staged safe restore with safety snapshot |

Ledger `doc_type` values: `opening, sale, sale_payment, sale_return, return_refund, sale_void, sale_void_refund, receipt, payment, purchase, purchase_payment, purchase_return, purchase_return_refund, clearing, receipt_void, payment_void, clearing_void`.
`cash_transactions.doc_type`: `sale, sale_void, sale_return, receipt, payment, expense, purchase, purchase_return, transfer, owner_deposit, owner_withdrawal, receipt_void, payment_void, expense_void`.
Settings keys (JSON in `settings`): `shop, priceTierNames, permissions, alerts {expiryDays, ownerPinDailyThreshold}, printers, backup, theme`, `demo.seeded` flag.

## 4. HTTP API (all JSON; `Authorization: Bearer <token>` except the first four)

```
GET  /api/health · GET /api/shop · GET /api/auth/users · POST /api/auth/login (5 wrong PINs → 1/5/15 min lock, shared with owner-PIN checks, persisted)
GET  /api/auth/me · POST /api/auth/logout · POST /api/auth/verify-owner
GET  /api/session · GET /api/session/suggested-floats · POST /api/session/open · POST /api/session/close
GET  /api/dashboard · GET /api/settings/permissions · GET /api/exchange-rates
GET|POST /api/payment-methods
GET|POST /api/categories · PATCH|DELETE /api/categories/:id
GET  /api/products?q&categoryId&status=all|low|expiring|inactive · GET /api/products/by-barcode/:barcode
GET  /api/products/:id · GET /api/products/:id/movements · POST /api/products · PUT /api/products/:id
POST /api/products/:id/active · PATCH /api/products/:id/prices · POST /api/barcodes/generate
POST /api/stock/damage · POST /api/stock/count/preview · POST /api/stock/count
GET  /api/products/import-template · GET /api/products/export · POST /api/products/import/preview|commit  (file = base64 JSON)
GET  /api/customers?q&includeInactive · GET|PUT /api/customers/:id · POST /api/customers · POST /api/customers/:id/active {active}
GET  /api/customers/:id/statement?from&to · GET /api/customers/:id/statement.xlsx
GET  /api/suppliers?q&includeInactive · POST /api/suppliers/:id/active {active} · GET|PUT /api/suppliers/:id · POST /api/suppliers · GET /api/suppliers/:id/statement[.xlsx]
POST /api/vouchers/receipt · POST /api/vouchers/payment · GET /api/vouchers/:id
POST /api/vouchers/clearing · GET /api/vouchers/clearing/:id
POST /api/vouchers/:id/void · POST /api/vouchers/clearing/:id/void · POST /api/expenses/:id/void   (owner; reversing entries, status voided)
DELETE /api/customers/:id · DELETE /api/suppliers/:id · DELETE /api/products/:id   (owner; only when never used)
GET  /api/purchases?supplierId&from&to · GET /api/purchases/:id · POST /api/purchases · POST /api/purchase-returns
GET  /api/drafts/current · PUT /api/drafts · GET /api/drafts/held · GET|DELETE /api/drafts/:id
POST /api/drafts/:id/hold · POST /api/drafts/:id/resume · POST /api/drafts/:id/post
GET  /api/sales?date&q | from&to&status&paymentStatus&priceTier&userId&q · GET /api/sales/summary · GET /api/sales.xlsx · GET /api/sales/by-number/:number · GET /api/sales/:id[.xlsx|/returns]
GET  /api/sales/:id/delete-preview · POST /api/sales/:id/delete {ownerPin, includeReturns}   (owner; permanent, v1.5)
GET  /api/customers/:id/delete-preview · POST /api/customers/:id/archive {confirmBalance} · POST /api/customers/:id/purge {ownerPin, confirm: true}   (owner, v1.5)
POST /api/sales/:id/void · POST /api/sales/:id/edit (owner)
POST /api/returns · GET /api/returns?date · GET /api/returns/:id
GET  /api/reports/:id?from&to[...] · GET /api/reports/:id.xlsx?from&to[...]
GET  /api/settings · PUT /api/settings/profile|security|backup
POST /api/settings/users · PATCH /api/settings/users/:id
POST /api/settings/payment-methods · PATCH /api/settings/payment-methods/:id · PUT /api/settings/currencies
GET|POST /api/backups · POST /api/backups/sync · POST /api/backups/:id/restore · POST /api/backups/restore-upload
GET /api/backup/sync-status · POST /api/backup/sync-now   (any user; header save icon)
GET /api/backup/cloud · POST /api/backup/cloud/restore {name, passphrase, confirm: true}   (owner; manual only)
PUT|DELETE /api/settings/backup/saved-passphrase   (owner; Electron safeStorage; answers booleans only)
POST /api/demo/reset
```
Errors: 400 `BusinessError` (also `request.invalid` for broken JSON), 401 `auth.required` / `auth.user_invalid`, 403 `auth.forbidden`,
`auth.owner_required` (+`actions`) or `auth.launch` (desktop: missing `x-herzallah-launch` header), 404 `not_found`.
`GET /api/shop` also returns `priceTierNames`. Box-moving posts accept `allowNegativeBox` (owner confirm after `cash.box_short`):
returns, sale void, expenses, supplier payments, receipt/voucher void, purchases.
Owner-only: catalog writes, stock adjustments, Excel, suppliers, purchases, payment & clearing vouchers, customer edits, invoice edit.

## 5. `apps/web/src`

- `lib/api.ts` (fetch client; uses `http://127.0.0.1:4317` when loaded from `file://`), `lib/print.ts` (all print templates: invoice thermal/A4, return, receipt/payment voucher, clearing voucher, A4 statement; `printHtml` via hidden iframe), `lib/format.ts`, `lib/types.ts`, `lib/theme.ts`.
- `components/`: `ui/` (button, card, dialog, field, controls), `PinPad`, `OwnerPinDialog` (`useOwnerApproval`), `PaymentLines` (mixed payments + FX).
- `screens/`: `LoginScreen`, `SessionGate` (mandatory open day / close stale day), `AppShell` (nav), `DashboardScreen`, `products/*` (list, form, detail, damage, count, Excel), `pos/*` (`PosScreen`, `usePos`, dialogs: customer F3, payment F10/F12, held F9, return F6, invoices F7), `parties/*` (customers/suppliers + statement + vouchers + clearing), `purchases/PurchasesScreen`, `cash/CashScreen`, `reports/ReportsScreen`, `settings/SettingsScreen`.
- POS keys: F1 new (auto-holds a non-empty invoice) · F2 scan · F3 customer · F4 tier · F6 return · F7 previous invoices · F8 hold · F9 held · F10 save (never prints) · F12 save & print · Del line · ↑↓ line · +/− qty.
- Cash, Reports, and the owner-only Settings navigation items are active.
- Purchase invoice lines support **بونص / مجاني**: the cost locks to zero, stock quantity and expiry batches increase, stock value is unchanged, and WAC falls naturally.

## 6. Roadmap for the next agent (in this order)

### 6.1 Cash screen — الصندوق (complete)
- The open session shows opening, incoming, outgoing and expected amounts in each box's own currency. The movement log supports box and type filters and opens the cash entries for each referenced document.
- `GET /api/expense-categories`, `GET|POST /api/expenses`, `GET /api/cash-movements`, and `POST /api/box-transfers` require authentication. Owners can post expenses. Cashiers can post expenses with an owner PIN when `expense.post` is listed in `permissions.ownerPinRequired`.
- An internal transfer requires two distinct boxes in the same currency and sufficient funds in the source. A withdrawal or deposit uses a single cash box and a null endpoint for the owner's outside funds. Only owners can post these movements. They share the transfer document sequence and use `owner_withdrawal` or `owner_deposit` in the cash and audit logs. They do not affect shop expenses.
- The cash screen and header share daily closing and the 80 mm report. The backup hook belongs to 6.3.
- Integration tests cover posting, authorization, rollback, filtering, and daily reconciliation with zero variance.

### 6.2 Reports — التقارير (complete)
- `reports.ts` implements the 13 reports from spec §13 with a common typed result contract and `from` / `to` filtering. P&L supports daily/monthly grouping and tier splits. Debt aging applies every ledger credit FIFO against the oldest debit as of the report end date.
- P&L and inventory valuation return 403 to cashiers from both JSON and Excel endpoints. Top-performance and item-movement responses strip profit/value fields for cashiers in the service layer.
- `ReportsScreen` provides categorized RTL navigation, Today/Week/Month/custom periods, report-specific filters, A4 printing, and protected `.xlsx` downloads. Every workbook is RTL with frozen/filterable headers and true ILS numeric cells.
- Tests cover FIFO partial allocations across receipts, returns and clearing entries, P&L reconciliation from frozen COGS, sensitive report RBAC, all 13 JSON endpoints, and every owner Excel export.
- Browser printing provides PDF through the print dialog. Native Electron `printToPDF` remains part of 6.4.

### 6.3 Settings & backup — الإعدادات (complete, owner)
- `SettingsScreen` provides the four RTL sections for shop/printing/tier names/logo, users/PIN warnings/permissions, payment methods/currencies/rates, and backups/demo reset. The navigation item and every settings/backup API are owner-only.
- Local backups use SQLite `VACUUM INTO`, validate with `integrity_check`, keep the latest 30 normal snapshots, run manually, after daily close, and during graceful server shutdown. History and errors are persisted in `backups`.
- Cloud sync gzips and encrypts with AES-256-GCM using a scrypt-derived key. Salt, IV, and authentication tag are in the binary header; the passphrase is memory-only. Upload/download use authenticated Supabase Storage endpoints and reject public buckets.
- Restore always makes a `safety-before-restore` snapshot, validates and stages the replacement, writes `backup.restore` to the restored audit log, and atomically applies it on the next `openDb()`/application restart.
- Tests cover encryption round-trip and wrong passphrase, actual `VACUUM INTO` files and 30-file rotation, safety-snapshot restore and audit behavior, and owner-only settings/backup RBAC.

### 6.4 Electron & installer (§4, §7.6) (complete)
- `apps/desktop/src/main.ts` holds the single-instance lock, chooses empty/demo data on first launch, starts Fastify in-process on `127.0.0.1`, uses `app.getPath('userData')/shop.db` in production, loads the packaged web build, disables production devtools, and awaits `server.close()` on quit so the exit backup runs.
- `@fastify/cors` permits no-origin, `null`/`file://`, and local development origins only. The API remains loopback-only.
- `preload.ts` exposes only `window.electronAPI.getPrinters`, `printHtml`, `savePdf`, and protocol-checked `openExternal`. Printing uses a hidden sandboxed window, Windows printer device names from Settings, silent 80 mm/A4 output, and browser iframe fallback. Invoice, statement, and all report PDF actions use native `printToPDF` + save dialog with browser print fallback.
- Build pipeline: `npm run build` builds web + bundled main/preload and copies the renderer. `npm run dist` rebuilds `better-sqlite3` for pinned Electron `45.5.0`, then creates the x64 NSIS installer. Native modules are unpacked from ASAR; migrations ship in `resources/drizzle`.
- Prerequisite on a packaging machine: Visual Studio 2022 Build Tools with `Microsoft.VisualStudio.Workload.VCTools` (including recommended Windows SDK). Do not put Electron rebuild in `postinstall`, because tests use the normal Node ABI.
- Verified artifact: `apps/desktop/release/حرز الله - عالم النظافة Setup 1.1.0.exe` (git-ignored build output). A silent isolated install was launched, `/api/health` succeeded through packaged `better-sqlite3`, graceful close released port 4317 and created one exit backup. The installer and shortcut use `apps/desktop/build/icon.ico`; the executable remains unsigned, so a code-signing certificate is still recommended for public distribution.

### 6.5 Release v1.1.0 — branding and owner operations (complete)
- Every shared 80 mm/A4 print frame ends with the compact developer signature. Login and application navigation expose the Arabic Glass-Tech about/support dialog with version, phone/WhatsApp, external website, and scannable QR.
- The owner dashboard's collapsible “نبض المحل اليومي” card shows the top critical expiries, fast-moving low-stock items, and customers whose FIFO-aged balances are over 30 days. Cashiers receive none of this owner payload.
- Sales invoices, receipt/payment vouchers, and party statements can be rendered to a branded PNG Canvas card and copied through `navigator.clipboard.write`; browser security support is checked before use.
- Reorder suggestions resolve each product's latest supplier, convert the suggested base quantity to its largest active purchase unit, group the rows by supplier, and copy a ready Arabic WhatsApp order message.

### 6.6 Auto-updater & Upgrade Integrity (§7.6, GitHub Releases) (complete)
- **Auto-updater configuration**: `electron-updater` is configured for GitHub Releases repository `mmashharawi2021-cell/herzallah` (`apps/desktop/package.json` `"publish"` block). To prevent GitHub Releases from stripping Arabic characters in asset filenames on upload (which causes 404 errors), `artifactName` is set to `Herzallah-POS-Setup-${version}.${ext}` in `build.nsis` while `productName` remains Arabic (`حرز الله - عالم النظافة`). Manual trigger and automatic check (after 10s if online) download updates only upon user confirmation (`autoDownload = false`, `autoInstallOnAppQuit = false`). Unsigned Windows binaries bypass signature verification via `(autoUpdater as NsisUpdater).verifyUpdateCodeSignature = async () => null`.
- **Pre-update safety snapshot**: Before applying an update, `prepareForUpdate(version)` executes `VACUUM INTO` to produce a non-rotating snapshot `pre-update-v<version>-<timestamp>.db` validated with `integrity_check`. If snapshot creation fails, update installation is aborted to guarantee zero data loss.
- **Clean WAL truncation**: Fastify and SQLite shut down gracefully with `sqlite.pragma('wal_checkpoint(TRUNCATE)')` and `sqlite.close()`, removing any pending `-wal`/`-shm` lock before `quitAndInstall()` launches the NSIS installer.
- **UI indicators**: Compact, modern iOS-style floating glass notification pill (`UpdateBanner.tsx`) with app icon badge, HTML-stripped Arabic release notes, instant "جاري الاتصال وبدء التحميل..." feedback, animated slim progress bar (`%`), and "تثبيت وإعادة التشغيل" morph. `AboutDialog.tsx` includes a "التحقق من التحديثات" button for manual checks.
- **Publishing workflow**:
  ```bash
  # 1. Update package.json versions in packages and apps (e.g. 1.1.1)
  # 2. Package and publish to GitHub Releases (requires GitHub token with repo release scope):
  $env:GH_TOKEN="ghp_xxx"
  npm run build -w @herzallah/desktop
  npm run rebuild:native -w @herzallah/desktop
  npm exec -w @herzallah/desktop electron-builder -- --win nsis --publish always
  # Or manually draft a Release tagged v1.1.1 on mmashharawi2021-cell/herzallah and attach:
  # - apps/desktop/release/latest.yml
  # - apps/desktop/release/Herzallah-POS-Setup-<version>.exe
  # - apps/desktop/release/Herzallah-POS-Setup-<version>.exe.blockmap
  ```
- **Upgrade integrity test**: `packages/server/test/seed.test.ts` includes an automated integration test verifying that upgrading an existing populated store DB preserves every single user, product, unit, customer, supplier, invoice, movement, and ledger balance without injecting demo fixtures or altering any record.

### 6.7 Phase 1 of v1.2.0 — Quick-Pick Grid, Below-Cost Guard, Draft Purchase, and Profitability Reports (complete)
- **POS Quick-Pick Grid (`شاشة البيع السريع / الأصناف المفضلة`)**:
  - Touch-friendly drawer on POS screen displaying up to 16 cards (color-coded with an 8-color palette) with item name, default selling unit, and price in ₪.
  - Single-click adds 1 base/unit directly into the active cart draft.
  - Owner can pin/unpin products directly from the grid (`POST /api/pos/quick-picks/pin`); pinned list is saved in `settings` under key `pos.quick_picks` (zero DB schema migrations needed). When fewer than 16 pinned, top-selling items auto-populate the remaining slots.
- **One-Click Draft Purchase Invoice from Low-Stock Suggestions**:
  - In `ReportsScreen` (Supplier Reorder / Low-Stock suggestions), each supplier block features a "إنشاء مسودة فاتورة شراء" button.
  - Fetches suggested purchase draft (`GET /api/purchases/suggested-draft/:supplierId`) resolving low-stock products, largest purchase units, suggested quantities, and last purchase prices, stores it in `sessionStorage`, and transitions cleanly to `PurchasesScreen` pre-populating the purchase invoice ready for review and confirmation.
- **Below-Cost Sale Guard (`قفل البيع بأقل من التكلفة`)**:
  - Service layer (`sales.ts` & `drafts.ts`) guards against selling below unit cost (`WAC` or last purchase cost).
  - Cashier sessions see a red warning badge `⚠️ أقل من التكلفة (يتطلب إذن المالك)` on offending cart rows without exposing underlying cost or profit figures (preserving cashier cost secrecy invariant).
  - Attempting to complete the sale requires Owner PIN approval (`price.below_cost` in `GUARDED_ACTIONS`). Owner sessions see a soft confirmation warning without re-entering PIN.
- **Dead Stock & Customer Profitability Reports**:
  - `dead-stock` report: lists active items in stock (`qty > 0`) with zero sales over 30, 60, or 90 days. Displays days since last sale, stock quantity, frozen capital value (`qty * WAC`, stripped for cashiers), and nearest batch expiry.
  - `customer-profitability` report (owner-only): ranks retail and wholesale customers by net realized profit (`revenue - COGS`), profit margin %, total revenue, and current debt balance.
- **Verification**: `packages/server/test/v120-features.test.ts` added; all 134 tests pass across 17 test suites.

### 6.8 Phase 2 of v1.2.0 — WhatsApp Shift Digest, Shelf Price Labels, Quick-Start Guide, Code-Splitting & Release Automation (complete)
- **WhatsApp Shift Digest Card (`بطاقة ملخص الوردية للواتساب`)**:
  - Implemented in `apps/web/src/lib/whatsapp-card.ts` (`copyShiftDigestCard` and `buildShiftDigestText`), integrated in both `CashScreen` and `CloseDayDialog`.
  - Renders a 1080×1080 sleek, high-contrast canvas card (and matching text summary) showing: shop header, date/shift, total sales (₪), cash collected vs. expected cash drawer balance & variance, bank/e-wallet transfers (`بنك فلسطين`, `بال باي`, `جوال باي`), daily expenses (₪), and estimated net profit (₪).
  - **Strict Cashier Cost Invariant**: Estimated net profit is strictly omitted and hidden when generated from a Cashier session; full-width expense block is rendered instead.
  - Copies directly to clipboard as PNG (`image/png`) with instant toast confirmation.
- **Printable Shelf Price Labels (`طباعة ملصقات أسعار الرفوف`)**:
  - In `ProductsList`, added a "ملصقات الرفوف" action opening `ShelfLabelsDialog`.
  - Pure SVG vector barcode generator (`apps/web/src/lib/barcode.ts`, Code 128B, zero runtime dependencies) ensures crisp barcode bars at any printer DPI.
  - Supports two standard label sizes:
    - `50×30mm`: Thermal sticker labels (single label per page, `@page { size: 50mm 30mm; margin: 0; }`).
    - `A4`: 3×8 grid sheet (24 labels per page with cut borders).
  - Displays shop name, Arabic product name, selling unit, barcode SVG + numbers, and bold retail price in Shekels (₪).
- **Interactive Quick-Start Guide Modal (`دليل الاستخدام السريع`)**:
  - `QuickStartGuideModal.tsx` provides a tabbed Arabic quick reference covering 4 core workflows:
    1. نقطة البيع والبيع السريع والباركود (shortcuts F1-F12, quick-pick, below-cost guard, crash safety).
    2. المشتريات والبونص المجاني وتنبيهات النواقص (zero-cost bonus, FEFO batches, one-click draft purchase from reorder suggestions, WhatsApp orders).
    3. الصندوق اليومي والديون وسندات القبض والصرف (cash sessions, counting, direct clearing vouchers, WhatsApp shift digest card).
    4. النسخ الاحتياطي الآمن والتحديثات التلقائية (VACUUM INTO snapshots, AES-256-GCM cloud backup, iOS glass pill auto-updater).
  - Accessible via header button, footer link, and `AboutDialog`.
- **Vite Code-Splitting & GitHub Release Automation**:
  - Heavy secondary screens (`ReportsScreen`, `PurchasesScreen`, `PartiesScreen`, `SettingsScreen`, `ProductsScreen`, `CashScreen`) lazy-loaded via `React.lazy` + `Suspense` with an RTL shimmer skeleton fallback, reducing initial POS bundle size.
  - In `apps/desktop/package.json`: added `"release:github": "electron-builder --win nsis --publish always"` and `"package:win": "electron-builder --win nsis --publish never"`.
  - Bumped version to `1.2.0` across all workspace packages and UI dialogs.

### 6.9 Release v1.2.1 — Simplified Product Form, Purchase Cost Entry & Offline Smart Invoice Paste Import (complete)
- **Merchant-Friendly Terminology in Product Form (`ProductFormDialog.tsx`)**:
  - Replaced technical labels with familiar Gaza merchant terms:
    - `المعامل` → **`عدد الحبات بداخلها`** with live helper hint (e.g. `= 12 حبة`).
    - `جملة الجملة ₪` → **`سعر خاص ₪`**.
    - `يتتبع تاريخ الصلاحية` → **`له تاريخ انتهاء صلاحية`**.
    - `حد النقص (حبة)` → **`حد التنبيه للنواقص (حبة)`**.
  - Updated `ProductDetailDialog` and `ProductsList` headers to match (`سعر خاص` and `عدد الحبات`).
- **Direct Purchase Cost Entry (`سعر الشراء ₪`) in Product Form**:
  - Added `سعر الشراء ₪` column directly in the Units table before the selling prices, matching the Purchases screen workflow:
    (`الوحدة` | `عدد الحبات بداخلها` | `سعر الشراء ₪` | `بيع مفرق ₪` | `بيع جملة ₪` | `سعر خاص ₪` | `الباركودات`).
  - Auto-calculates secondary unit costs (`basePurchaseCost * factor`) as soon as the base unit purchase cost is entered, while allowing manual overrides.
  - Automatically persists the base unit purchase cost to `products.lastCostAgorot` so new items have their purchase cost pre-filled immediately when selected in `PurchasesScreen`.
- **Detergent Shop Unit Presets**:
  - Quick one-click buttons for Gaza cleaning shops: `+ كرتونة (6)`, `+ كرتونة (12)`, `+ كرتونة (24)`, `+ شوال (10)`, `+ شوال (5)`, and `+ وحدة أخرى`, auto-multiplying purchase and retail prices from the base unit.
- **In-Purchase Quick Item Creation (`PurchasesScreen.tsx`)**:
  - Added a `+ صنف جديد` shortcut button directly in the purchase invoice entry bar.
  - Opens `ProductFormDialog`, saves the item, and immediately inserts it into the active invoice lines with its default purchase unit and pre-filled cost, without losing the supplier, invoice number, or other entered lines.
- **100% Offline Smart Purchase Invoice Paste Import (`استيراد فاتورة ذكي`)**:
  - `packages/shared/src/smart-invoice.ts`:
    - Pure offline parser `parseSmartInvoiceJson`: extracts JSON from raw text, markdown code blocks (````json ... ````), or conversational outputs, with flexible key aliases in Arabic and English, sanitizing numbers, quantities, dates (DD/MM/YYYY to YYYY-MM-DD), and bonus items.
    - Tailored Arabic AI prompt generator (`getSmartInvoiceAIPrompt()`): allows the merchant to copy a complete prompt with one click to use with ChatGPT or Gemini reading photos of physical supplier invoices.
    - Pure offline supplier matcher (`matchSupplier`): matches by normalized Arabic text, token sets, and substring inclusion.
    - Pure offline item/unit matcher (`matchSmartInvoiceItem`): matches existing catalog items by barcode, product code, normalized name, or tokens, and selects the matching unit by pack size or unit name.
  - Interactive Review & Import Modal (`apps/web/src/screens/purchases/SmartPurchaseImportModal.tsx`):
    - Accessible via "استيراد فاتورة ذكي (لصق)" in `PurchasesScreen.tsx`.
    - Shows parsed invoice details, supplier registration status (with inline creation if new), and a table of items.
    - Matched items display catalog matches with badges; unmatched items provide editable fields for product name, unit name, pack size (`عدد الحبات بداخلها`), and selling price (`سعر بيع الحبة مفرق ₪`).
    - One-click confirmation batch-creates new suppliers (`POST /api/suppliers`), batch-creates new products with multi-units and default purchase costs (`POST /api/products`), and populates the active purchase invoice with all lines ready for saving.
- **Version Bump & Packaging**:
  - Workspace version updated to `1.2.1`.
  - Windows NSIS installer packaged: `Herzallah-POS-Setup-1.2.1.exe`, `Herzallah-POS-Setup-1.2.1.exe.blockmap`, and `latest.yml` in `apps/desktop/release/`.

### 6.10 Release v1.3.0 — audit fixes, cancellation, automatic cloud backup (2026-12-02)
- **Security / confidentiality**: report RBAC in the service layer (cashier never gets cost, profit, purchase or supplier figures, JSON or
  xlsx); owner-PIN brute-force lock on every `ownerPin` path; cashier pays at the stored exchange rate (`fx.rate_override` needs the owner);
  draft ownership; supplier cash rows masked as «صرف إداري» on the cashier's cash screen; exact BigInt below-cost guard with no live badge
  for the cashier.
- **Correctness**: purchase returns counted per purchase line (**migration 0002** `purchase_return_items.purchase_item_id`, legacy rows
  backfilled or spread); strict smart-invoice parsing (Arabic digits, separators, real booleans, unit-mismatch warning), agorot-exact import;
  real calendar dates in every route; a stopped product cannot be sold; free return of an unknown-cost product refused unless damaged.
- **New**: owner cancellation of receipts, supplier payments, clearing vouchers and expenses (**migration 0003** `expenses.status`);
  delete unused customers; automatic encrypted Supabase backup after every change (`latest-auto.enc`, 4 s debounce, single-flight,
  60 s retry, header save indicator) with manual-only cloud restore; the passphrase can be saved with Electron `safeStorage`.
- **Desktop**: navigation guards on the main window, print/PDF window without JavaScript; 10 s timeout on every Supabase request.
- **Verification**: 212 tests in 23 files (incl. `security`, `phase2`, `lifecycle`, `auto-backup`, `passphrase-store`); a real v1.2.2
  database upgrades to 0003 intact. To test by hand on the installer: 80 mm / A4 / shelf-label printing and PDF save (no-JS print window),
  the header save icon, a real Supabase bucket, and save passphrase → restart → icon «تم الحفظ» without typing it.

### 6.11 Release v1.3.1 — small and scaled laptop screens (2026-12-02)
- Shop laptop: HP G62, 1366 × 768, Core i3 M350, 4 GB, Intel HD. At 125 % Windows scaling the old fixed window (1366 × 800, min
  1100 × 700) did not fit and the POS pay buttons were below the screen.
- Window sized from the work area, opened maximized, min 960 × 560. «حجم الواجهة» (Settings → المحل والطباعة, desktop only): auto zoom
  (≥ 80 %) or 90 / 100 / 110 %, stored per computer in `userData/ui-settings.json`; Ctrl +/−/0 no longer zoom by accident.
- POS totals + action buttons are a sticky footer (compact on short windows, one row of buttons); quick-pick grid collapsed by default
  on short windows; pay and close-day dialogs keep the confirm row visible; dialog overlay blur removed (old iGPUs).

### 6.12 Release v1.4.0 — stock counts, pricing margins, purchase documents (2026-12-03)
- Owner deposit / withdrawal on every payment method (wallets, bank), not only cash.
- Per-computer automatic cloud copy `latest-auto-<hostname>.enc`: a developer / test machine never overwrites the shop's copy.
- Purchases: the add-item row floats under the header (`--header-h`); saved purchase invoices and purchase returns print (A4), save as
  PDF and export to Excel exactly as entered (lines, units, bonus, expiry, discount, payments).
- Reports Excel: money as ₪ numbers, real dates, counts not divided by 100, summary rows (`packages/shared/src/report-summary.ts`).
- Product form: no expiry by default; prices derived from cost with per-tier profit % (Settings → التسعير); carton price → piece price.
- Stock count sessions (Products → الجرد, also for the cashier): load all / one category, barcode scan (+1 scanned unit), per-unit entry,
  search + colour filters (لم يُجرد / مطابق / عجز / زيادة / تحرك أثناء الجرد), save and continue later, blind count sheet and
  differences report (print / PDF), Excel; owner approval (or owner PIN) is the only step that changes stock. API: `/api/stock-counts`.

### 6.13 Release v1.4.0 — audit fixes, phases 1–3 (2026-12-03; merged from `fix/audit-fixes`; installer `Herzallah-POS-Setup-1.4.0.exe`, built locally, not published yet)
Worklist + decisions: `.claude/audit-todo.md`. Tests: `test/v141.test.ts` (phase 1), `test/audit2.test.ts` (phase 2), `test/audit3.test.ts` (phase 3).
- Phase 1: cashier cannot open supplier payments / clearing vouchers; reorder report without supplier for the cashier; decimal
  discount limits rounded; in-app PIN/restore dialogs (`components/AskDialog.tsx`); one open stock count, approved counts frozen
  (migration 0005: `approval_base`, `value_diff`); barcode + instant Enter resolved directly; Arabic digits in barcodes.
- Phase 2: broken JSON / unknown routes / huge amounts → 400/404 (`MAX_AGOROT`, `MAX_QTY`, `AmountError`); customer/supplier
  deactivate + «إظهار المعطّلين»; credit-off gated; discounts no longer stack; exact return refunds; batches = stock; boxes never go
  negative silently (`negativeBoxActions`, `withBoxConfirm`); re-activated boxes reach the day close; one business date; purchase
  returns in parts exact; product/category in a count → clear message; disabled currencies refused; misc validation.
- Phase 3 security: shared escalating persisted PIN lock (`authz.ts`); per-launch token + strict CORS + CSP + Electron permission
  handler; Supabase key in safeStorage and stripped from every local copy; 401 + token revocation on deactivation / PIN change;
  escaped shelf labels.
- Phase 3 UI: sticky POS scan box; `DialogActions` on PIN, open-day, pay, receipt, shelf labels; `DateInput` dd/mm/yyyy; saved tier
  names everywhere incl. print; dashboard briefing reworded; count «عجز / زيادة / مطابق»; Arabic logo button and Supabase labels;
  no empty A4 logo box; «إضافة طريقة دفع» hidden from a cashier without the permission; similar-name warnings; exact purchase line totals;
  receipt void and purchase cash box-checked; reports by business date.
- Visual check 2026-12-03 (headless Edge, 1093×544 at zoom 1.0 and 1366×680 = zoom 0.8): every confirm row visible, no horizontal overflow.

### 6.14 Release v1.5.0 — sales screen, customer delete, skippable day dialogs (2026-12-04; installer `Herzallah-POS-Setup-1.5.0.exe`, built locally, not published yet)
Tests: `test/v150.test.ts` (12). Rules: CLAUDE.md 10l.
- «المبيعات» tab (`screens/sales/SalesScreen.tsx`, after «نقطة البيع»): open day by default; from/to `DateInput` + today / yesterday /
  this week (Saturday) / this month; invoice number or name; status (posted default / voided / all), payment, tier, user filters;
  summary (count, total, paid, credit — no cost); invoice dialog with lines, payments, returns and 80mm / A4 / PDF / WhatsApp / Excel,
  owner edit (→ POS), void (`withBoxConfirm` / owner PIN), owner permanent delete (confirm + PIN; returns need a second confirmation).
- Server: `GET /api/sales` filters (legacy ?date&q unchanged), `/api/sales/summary`, `/api/sales.xlsx`, `/api/sales/:id.xlsx`
  (`exportSaleDocument`, built from SaleDetail — no cost for anyone), `services/doc-delete.ts` (`deleteInvoice`, `archiveCustomer`,
  `purgeCustomer`): movements / ledger / cash rows removed, products + batches rebuilt, closed days keep their count (expected and
  variance recomputed), local safety copy (`before-invoice-delete-*`, `before-customer-delete-*`, not rotated), audit_log summary.
- Customers: «حذف العميل» (owner, not walk-in) → plain delete when unused, otherwise keep documents (migration 0006
  `customers.deleted_at`: hidden from every list, `customer.deleted` on sale / edit) or remove everything (owner PIN;
  `customer.has_clearing` while a clearing voucher exists).
- SessionGate: «تجاهل مؤقتاً» + X on the open-day and stale-day dialogs (per login); bar under the header and in the POS sticky
  footer with «فتح / إغلاق اليوم الآن»; a `session.none_open` answer reopens the dialog. Reports date fields widened (w-44).

### 6.15 Release v1.5.1 — interface size slider + full update dialog (2026-12-05; installer `Herzallah-POS-Setup-1.5.1.exe`, published 2026-12-05)
Tests: 312 / 32 files (`packages/shared/test/ui-zoom.test.ts` slider range, `packages/shared/test/release-notes.test.ts`). No database change (migrations 0000–0006).
- «حجم الواجهة» slider 60–120 % (1 % steps; «−» / «+» 5 %; «تلقائي»): header button (screen icon + %) opens it over any screen,
  Settings keeps the four buttons and adds it. `packages/shared/src/ui-zoom.ts` (`isUiZoomPreference` accepts 'auto' or 0.60–1.20
  with two decimals; old saved values stay valid; `clampUiZoom`, `stepUiZoom`). Main: cached preference, `ui:preview-zoom` while
  dragging (no disk write), `ui:set-zoom` on release, unsaved preview flushed on window close, `ui:zoom` event; print/PDF
  windows at zoom 1; pinch zoom off. The drag is measured in physical pixels (clientX × devicePixelRatio) because the page
  resizes under the pointer.
- Update notes: `parseReleaseNotes` (shared, `test/release-notes.test.ts`) reads Markdown, GitHub HTML and `{ version, note }[]`
  (`autoUpdater.fullChangelog = true`) into text blocks; main.ts passes the notes whole. Pill under the header with
  «عرض كل المميزات الجديدة» → dialog (current ← new version, all notes, amber security/backup lines, sticky actions); also from
  Settings → «تحديث البرنامج». Cause of the old cut notes: the banner collapsed all lines into one and showed `line-clamp-1`.
- Visual check (headless Edge, mocked electronAPI): POS + slider at 1093×544 (100/75/72/65 %) and 1366×697 (100/75 %); update
  dialog at 100/80/75/65 % light + dark, all states; pay, open/close day, invoice detail, customer delete at 65/75/80/100 %:
  no horizontal overflow, dialogs centred, confirm rows visible. At 65 % on 1093×544 the POS uses its wide layout (two footer rows).

### 6.16 Release v1.5.2 — owner deposits report, visible cash notes (2026-12-07; installer `Herzallah-POS-Setup-1.5.2.exe`)

- Owner-only report `owner-funds` («إيداعات وسحوبات المالك»): every owner deposit / withdrawal with its note, closed days included, totals + net.
- Notes column in the cash screen and the `cash-movements` report; notes on owner deposits / withdrawals are hidden from a cashier.
- `cash-movements`, `close-variances`, `payment-methods`: amounts in currency units (were raw minor units), Arabic names.
- `short:` layout also follows `data-short` (`lib/short-screen.ts`): 72 % zoom on the shop laptop shows 6 cart lines, was 3. No migration.
- Tests: `packages/server/test/owner-funds.test.ts`.

### 6.17 Release v1.6.0 — owner requests bundle (2026-12-20; installer `Herzallah-POS-Setup-1.6.0.exe`; migrations `0007`–`0011`)

- **Phase 1 (no migration):** rich role-safe statement descriptions, `RiskConfirmDialog` on financial operations, «رصيد لنا عند المورد» credit wording (`balanceWords`), last paid cost per supplier (`GET /api/products/:id/last-costs`), «تسعير الأصناف» bulk pricing tab, return-adjusted FIFO remaining on invoices, D6 cash refund cap on credit invoices (`refund.over_paid`), and `assertPostingDate` date guards.
- **Phase 2 (`0007_party_transfers_discount_doc_at.sql`):** `party_transfers` (customer ↔ customer / supplier ↔ supplier with optional invoice ref, zero box impact, voidable), settlement discount on receipts/payments (`discountAllowed` / `discountEarned` in P&L), and `doc_at` (`HH:mm`) time field with statement sorting.
- **Phase 3 (`0008_return_status.sql`):** D5 lower-only sales return pricing (`return.price` cashier guard, restored COGS unchanged), custom purchase return `unitCost` with `cost_variance`, and owner-only voiding of sales & purchase returns (`POST /api/returns/:id/void`, `POST /api/purchase-returns/:id/void`).
- **Phase 4 (`0009_credit_notes.sql`):** D4 post-invoice discounts (`credit_notes`, owner-only) — sales credit notes book to `discountAllowed`; purchase credit notes allocate across lines, reducing in-stock value via `cost_adjust` (qty 0) and booking sold portion as `خصم مكتسب` (`profitEarned`), voidable.
- **Phase 5 (`0010_purchase_versioning.sql`):** D1 purchase invoice editing (`POST /api/purchases/:id/edit` & `/void`) via atomic void + reissue with same number, `version + 1`, and `replaces_purchase_id` while all goods remain in stock and no active returns/credit notes exist.
- **Phase 6 (`0011_fractional_selling.sql`):** D9 fractional selling via integer `qty_milli` + `display_unit_id` (pure `ALTER TABLE ADD`, zero `REAL` columns, zero table rebuild) — pack fractions (`0.5`/`0.25` carton) and bulk weight/volume (`0.5` kg) via transactional `POST /api/products/:id/enable-fractions` (`unit_rescale`, zero value drift).
- Tests: `packages/server/test/v160-phase{1..6}.test.ts` (334/334 tests passing across 39 files).

## 7. Gotchas learned the hard way

- On Windows, stopping a background `npx tsx` task leaves the Node child holding port 4317: `Get-NetTCPConnection -LocalPort 4317 | % { Stop-Process -Id $_.OwningProcess -Force }`.
- Login tokens are in memory: restarting the API logs everyone out (by design for now).
- Radix dialogs focus the first focusable element (the close ✕) unless you mark the target with `data-autofocus` — otherwise Enter closes the dialog.
- Shell-generated TS files lost regex backslashes once (`/^\d{4}…/`); prefer editing files directly.
- `audit_log` / `backups` / `settings` timestamp column is `created_at` (Drizzle property `createdAt`).
- Scripts that drive the built desktop web from a browser must send `x-herzallah-launch` when the server was started with a launch token
  (dev server and `buildApp(db)` in tests have none).
- Demo barcodes and generated barcodes both use the in-store EAN-13 prefix `200`; uniqueness is enforced system-wide.
- When adding a table referenced by `cash_sessions`/parties, add it to `WIPE_ORDER` in `seed/reset.ts` **before** its parents, and to the table list in `test/schema.test.ts`.
- Web bundle > 500 kB warning is harmless; code-split later if needed.

## 8. Git history

```
3c0bb67 feat: support free bonus items on purchases
e026a98 feat: add settings and encrypted backup management
86f0f37 feat: add date-filtered financial and operational reports
9415905 feat: add cash box operations and daily close report
ed2694c feat: phase 3 part 4 - customers, suppliers, clearing vouchers, purchases, and ledgers
4bff1bb feat: phase 3 part 3 - POS screen, crash-safe drafts, returns, tafqeet, and receipt/A4 printing
084af78 feat: phase 3 part 2 - products, multi-units, FEFO batches, stock adjustments, and excel import/export
aa38d37 feat: phase 3 part 1 - auth, session lifecycle, and role-based dashboard
e3fc895 feat: phase 2 core business services and idempotent demo seed data
1a7a034 feat: phase 1 foundation, db schema, and financial core tests
```
