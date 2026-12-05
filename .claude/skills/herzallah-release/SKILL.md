---
name: herzallah-release
description: Use when the owner has APPROVED a QA report and asks to publish a Herzallah POS version — cleans apps/desktop/release, re-verifies latest.yml and the sha512 of the already-tested installer without rebuilding, pushes main and the vX.Y.Z tag, publishes the GitHub Release with exactly three assets, and verifies anonymous download as electron-updater sees it.
---

# Herzallah POS — release cycle (after QA approval only)

Repo `mmashharawi2021-cell/herzallah`, branch `main`, tag `vX.Y.Z`. electron-updater (GitHub provider) reads
`releases/latest/download/latest.yml` and downloads the installer named in it, checking its sha512.

## Preconditions (stop if any fails)

- The owner approved the `herzallah-electron-qa` report **for this exact installer** in this conversation.
  Approval for an earlier build or another version does not count.
- All five `package.json` files carry the version; `npm test` and `npm run typecheck` were green for the commit being tagged.
- `git status --short` is clean and `HEAD` is the commit the installer was built from.

## Steps

1. **Clean `apps/desktop/release/`** — delete older versions only (`Herzallah-POS-Setup-<old>.exe` and `.blockmap`). `win-unpacked/`
   and `builder-debug.yml` may stay (never uploaded). Do **not** rebuild: a rebuild changes the sha512 and voids the QA.
2. **Verify** — `node "$env:USERPROFILE\.herzallah-qa-tools\hz-qa.mjs" release-check` → `version` = X.Y.Z,
   `sizeMatches: true`, `sha512Matches: true`, `blockmap: true`.
3. **Tag + push** (needs the owner's go-ahead; the push is outward-facing):
   `git tag -a vX.Y.Z -m "vX.Y.Z"` (if missing) → `git push origin main` → `git push origin vX.Y.Z`.
   Check `git ls-remote --tags origin vX.Y.Z`.
4. **Publish exactly three assets**: `Herzallah-POS-Setup-X.Y.Z.exe`, `Herzallah-POS-Setup-X.Y.Z.exe.blockmap`, `latest.yml`.
   - With GitHub CLI (`gh auth status` OK):
     `gh release create vX.Y.Z --repo mmashharawi2021-cell/herzallah --title vX.Y.Z --notes-file <notes.md> <exe> <blockmap> <latest.yml>`
   - Without gh / not logged in (always available): `node "$env:USERPROFILE\.herzallah-qa-tools\publish-release.mjs" X.Y.Z --notes-file <notes.md>`
     (token from `git credential fill`, kept in memory, never printed; refuses if the tag is not on origin, if
     latest.yml ≠ installer, or if the release exists). `--dry-run` runs only the local checks.
   - Never `npm run release:github`: it rebuilds and uploads a different binary than the one tested.
   - Release notes in Arabic Markdown (`## ميزات`, `- …`); security / backup lines get highlighted by the update dialog.
5. **Verify anonymously** — `node "$env:USERPROFILE\.herzallah-qa-tools\verify-release.mjs" X.Y.Z` → `sizeMatches`,
   `sha512Matches`, `blockmapStatus: 200`, `latestPointsHere: true` (GitHub may need a minute after publishing).
6. Report the release URL and the four checks. Do not delete the Desktop pre-update backup; the owner decides.

## Never

- Publish before the owner's explicit approval, push with `--force`, or move an existing tag.
- Upload `win-unpacked`, `builder-debug.yml`, databases, backups or anything else.
- Print the token, the Supabase key, PINs or passphrases.
