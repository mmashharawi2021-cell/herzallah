---
name: herzallah-electron-qa
description: Use before releasing or after building a Herzallah POS installer, or whenever a change must be proven in the REAL installed Electron app (zoom/«حجم الواجهة», printing/PDF, updater dialog, launch token, CSP, safeStorage, migrations on the shop's real database). Protocol — verified backup of %APPDATA% data, silent install, read-only smoke test on real data, full feature run on an isolated --user-data-dir, cleanup — driven by the permanent tools in %USERPROFILE%\.herzallah-qa-tools.
---

# Herzallah POS — real Electron QA of an installer

Tools live **outside the repo** in `%USERPROFILE%\.herzallah-qa-tools` (`C:\Users\mozar\.herzallah-qa-tools`), so the
repo's `package.json` and the installer never change. If the folder is missing, recreate it:
`npm install playwright-core pdfjs-dist` in that folder (`"type": "module"`), then restore the files listed below from
this skill's descriptions.

| File | What it does |
|---|---|
| `hz-electron.mjs` | library: `launchApp({userDataDir})` (`_electron.launch` on the installed exe), `closeApp` (clean quit → exit backup), `securityChecks` (launch token length, CSP meta + injected inline-script probe, API 403 `auth.launch` without the header, 200 from the window), `safeStorageChecks` (decrypts `supabase-key.bin` / `backup-passphrase.bin` → booleans only), `inspectDb` (node:sqlite read-only: integrity_check, migrations, counts, key-in-SQLite), `zoomFactor` (main `webContents.getZoomFactor()`), `stubSaveDialog` + `pdfText` + `arabicWords`, `pushUpdateState` (fake updater state on the real IPC channel), `osMouse` + `cssToScreen` + `front` (real OS pointer), `shot(page, name, app)` (capturePage), `overflow` |
| `hz-qa.mjs` | CLI: `integrity <db>`, `port`, `backup-appdata [destParent] [ver]`, `smoke-real`, `seed-isolated <dir>`, `pdf-text <pdf>`, `release-check [dir]` |
| `os-mouse.ps1` | stdin-driven SetCursorPos / mouse_event (physical pixels) for `osMouse()` |
| `scenarios/zoom-print-update.mjs` | v1.5.1 scenario: header + Settings slider drags (72/75/65 %), «تلقائي», POS fit, Ctrl +/−/0 + Ctrl-wheel guard (CDP, sendInputEvent, OS SendKeys), PDF via the app's own `pdf:save` at 100 % and 72 % compared, update pill + dialog + Settings entry, restart persistence → `shots/zoom-print-update.json` |
| `scenarios/pos-layout.mjs` | POS vertical layout at several zooms on the 1093 × 575 shop window; `HZ_BARCODES` fills the cart by scanning |
| `scenarios/explore.mjs` | log in and dump visible buttons/dialogs (starting point for new scenarios) |
| `publish-release.mjs`, `verify-release.mjs` | see the `herzallah-release` skill |

Run every script with `node "$env:USERPROFILE\.herzallah-qa-tools\<file>" …` from PowerShell (results are JSON).

## Hard rules

- **Never print secrets**: owner/cashier PINs, the backup passphrase, the Supabase key, the launch token value. Report
  lengths and booleans only. The demo PIN (`HZ_DEMO_PIN`, default the seeded one) is used **only** on isolated demo data.
- **Real data is read-only**: never log in, never post, never delete anything under `%APPDATA%\@herzallah\desktop`.
  Back it up first (step 2) and leave deleting there to the owner.
- Do not `git push` or publish a release from this skill — that is `herzallah-release`, only after the owner approves the report.
- Edit scripts with the Write/Edit tools. **Never** `Get-Content | Set-Content` in Windows PowerShell 5.1: it reads UTF-8
  as ANSI and destroys the Arabic strings.

## Protocol

1. **Installer** — `node hz-qa.mjs release-check` → `sizeMatches` and `sha512Matches` must be true for the version under test.
2. **Close + back up the real data** — no `*@herzallahdesktop*` process, `node hz-qa.mjs port` → free, then
   `node hz-qa.mjs backup-appdata "$env:USERPROFILE\Desktop" <version>` → copies the whole userData to
   `Desktop\herzallah-pre-<ver>-backup-<yyyymmdd-HHMMSS>` and must report `integrity: "ok"`, `sameSizeAsSource: true`.
   Note `migrations` (the count before the update) to prove the new ones apply.
3. **Silent install** — `Start-Process -FilePath <repo>\apps\desktop\release\Herzallah-POS-Setup-<v>.exe -ArgumentList '/S' -PassThru -Wait`
   → exit 0; `(Get-Item "$env:LOCALAPPDATA\Programs\@herzallahdesktop\حرز الله - عالم النظافة.exe").VersionInfo.ProductVersion` = `<v>.0`.
4. **Real-data smoke test** — `node hz-qa.mjs smoke-real` (no login). Expect: `version` and `shownVersion` = new version,
   `userDataIsReal`, `launchTokenLength: 64`, `cspPresent` + `inlineScriptBlocked`, `apiWithoutToken` 403 `auth.launch`,
   `apiNullOriginWithoutToken` 403, `apiFromWindowWithToken` 200, `devToolsOpen: false`, `safeStorage.encryptionAvailable`,
   `supabase-key.bin: "decrypts-ok"` (or `absent` if never configured), `pageErrors: []`; after quit: port free,
   `integrity: "ok"`, `migrations` = number of files in `packages/server/drizzle/*.sql`, `keyInSqlite: false`.
5. **Isolated feature run** — `node hz-qa.mjs seed-isolated "$env:TEMP\hz-qa-iso\ud"` (repo `openDb` + `seedDemo` via tsx;
   avoids the first-run native «كيف تريد بدء قاعدة البيانات» dialog that Playwright cannot click), then the scenarios with
   that folder. `--user-data-dir` really moves `app.getPath('userData')` (shop.db, ui-settings.json, safeStorage files).
   Read every `ok` flag in the JSON and look at the PNGs in `shots/`.
6. **Cleanup** — no app process left, `Remove-Item -Recurse -Force "$env:TEMP\hz-qa-iso"`, `node hz-qa.mjs port` → free,
   `git status --short` clean. Keep the Desktop backup folder (the owner deletes it).

## Pitfalls already paid for

- **Zoom drags need the real OS pointer.** Playwright's `page.mouse` sends CSS-pixel coordinates; when the app changes its
  own zoom mid-drag the same CSS point moves physically, which fed back into the slider (54 % jumps, 600 reversals) — a
  harness artefact. `osMouse()` (physical pixels, like the owner's mouse) gave 1 %/px steps, 0 reversals, stable hold.
  Bring the window to the front first (`front(app)`), move 1 px at a time, read the shown %, hold still, release.
- **Screenshots at zoom ≠ 1**: `page.screenshot` paints a partial page; pass `app` to `shot()` (uses `capturePage`).
- **CSP**: `page.evaluate` runs over CDP and is not subject to CSP — test with an injected inline `<script>` +
  `securitypolicyviolation` (the probe's own CSP console error in the logs is expected).
- **Ctrl +/−/0**: CDP key events never reach menu accelerators; also send OS keys (SendKeys with the window focused) and
  `webContents.sendInputEvent`; the zoom factor must not move in any of them.
- **PDF text**: Chromium writes Arabic as presentation-form glyphs in visual order → use `arabicWords(text, [...])`
  (NFKC, no spaces, both directions). Hook `browser-window-created` to record the render window's zoom (must be 1).
- **PowerShell pipes add a BOM** to node output; parse from the first `{`. `node -e` with nested quotes breaks in
  PowerShell — write a temp `.cjs` from Git Bash instead.
- The native save dialog is replaced with `stubSaveDialog(app, file)`; the updater dialog is driven with
  `pushUpdateState(app, { status: 'available', version, currentVersion, releaseNotes: [{ version, note }] })` (the real
  updater may still check GitHub after 10 s; it only overwrites the state if GitHub offers an update).
- POS height on the shop window (1093 × 575): the `short:` Tailwind variant is `max-height: 760px` of the **CSS** viewport,
  so below ~76 % zoom the compact layout switches off and the sticky footer grows (v1.5.1: 3 visible cart rows at 72 % vs
  5 at 80 %). Re-measure with `scenarios/pos-layout.mjs` after layout changes.

## Report

Arabic, short: what was installed, each step's result with the numbers above, findings ranked (blocker / should-fix /
note), and a clear «جاهز / غير جاهز للنشر» verdict. Then stop and wait for the owner's approval before `herzallah-release`.
