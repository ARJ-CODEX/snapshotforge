# SnapshotForge 1.0.11

Hardening release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Editing the Create form during a dry-run preview discards the
  stale scan instead of offering Create for the old values.
- Encrypted import reports asynchronous write failures and never
  publishes an incomplete snapshot or crashes on a damaged archive.
- Large-file hashing streams progress and heartbeats, so a long
  healthy hash is never killed as idle or frozen in the UI.
- Snapshot deletion shows progress and Cancel works between
  entries; a cancelled remainder is preserved and named, never
  left as a half-deleted listed snapshot.
- No-hardlink filesystems: copies prove destination ownership by
  device+inode, so a swapped-in file is never removed by name or
  reported as your copy.
- The free version is complete and no feature is locked. No Pro checkout or
  license activation is active in this release. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- A restore that stops partway is reported as a partial restore
  with exact counts; already-restored files remain in place.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.11-linux-x86_64.AppImage`
- `SnapshotForge-1.0.11-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`

---

# SnapshotForge 1.0.9

Hardening release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Encrypted archive export never destroys the file confirmed for
  replacement: if publishing fails, the original is restored, or
  preserved and named in the error when its location was taken.
- Progress and Cancel are visible in every view for verify, restore,
  encrypted archive export/import, and snapshot creation.
- Restore checks free space before writing and refuses cleanly when
  the restore location cannot hold the files. A restore that stops
  partway is still reported as a partial restore with exact counts.
- The free version is complete and no feature is locked. No Pro checkout or
  license activation is active in this release. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.9-linux-x86_64.AppImage`
- `SnapshotForge-1.0.9-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`

---

# SnapshotForge 1.0.8

Hardening release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Encrypted archive export replaces only the exact file confirmed
  for replacement; a file created or swapped in during encryption
  is never overwritten and the export asks for a fresh confirmation.
- Temporary-file cleanup failures (including after disk full) are
  reported with the leftover path instead of a false cleanup claim.
- A restore that stops partway is reported as a partial restore
  with exact counts; already-restored files stay in place and are
  never reported as a successful complete restore.
- The free version is complete and no feature is locked. No Pro checkout or
  license activation is active in this release. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.8-linux-x86_64.AppImage`
- `SnapshotForge-1.0.8-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`

---

# SnapshotForge 1.0.7

Hardening release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Creation re-checks the preview before writing, so the confirmed
  copy/hardlink counts are exact or creation asks for a fresh preview.
- Restore refuses snapshots with missing or replaced stored entries
  before writing anything; no false success, no partial restore.
- Encrypted archive export asks explicitly before replacing an
  existing file.
- Consistent retention limits everywhere: keep newest up to 100,000,
  daily up to 3,660, weekly up to 520, monthly up to 240.
- The free version is complete and no feature is locked. No Pro checkout or
  license activation is active in this release. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.7-linux-x86_64.AppImage`
- `SnapshotForge-1.0.7-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`

---

# SnapshotForge 1.0.6

Feature release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Exclude patterns per backup job, shown in the dry-run preview and
  recorded in the manifest; headless schedule runs accept `--exclude`.
- Saved backup profiles, daily/weekly/monthly retention tiers, file
  search across snapshots, and selective restore.
- Optional password-encrypted archive export/import (.sfvault, scrypt
  + AES-256-GCM), verified before publishing in both directions.
  Snapshots in the repository remain unencrypted.
- Repository locking prevents concurrent writers to one destination.
- Removed the redundant author byline from the interface; the © A.R.J
  credit remains under the three link icons in the menu.
- The free version is complete and no feature is locked. No Pro checkout or
  license activation is active in this release. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.6-linux-x86_64.AppImage`
- `SnapshotForge-1.0.6-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`

---

# SnapshotForge 1.0.4

Icon-update release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Updated the A.R.J link icons in the menu (GitHub, apps home, and donate),
  with the apps-home icon showing the complete A/J mark inside its circle.
- The free version is complete and no feature is locked. No Pro checkout or
  license activation is active in this release. You can support A.R.J
  voluntarily through the coffee icon in the app, which opens the official
  donate page: https://arj-donate.pages.dev. No feature is locked behind a
  donation.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.4-linux-x86_64.AppImage`
- `SnapshotForge-1.0.4-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`

---

# SnapshotForge 1.0.3

Hardening release. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Restore never changes the permissions or timestamps of folders that already exist at the target; only folders created by the restore receive snapshot metadata.
- Generated cron and systemd schedule snippets now run correctly without a display (headless ozone platform), performing the same preview, checks, and atomic publish, and exiting non-zero on failure.
- Restore publishing never overwrites an existing file, including on filesystems without hardlinks: the fallback copy uses exclusive creation and refuses if the destination appeared meanwhile.
- Crafted or corrupt snapshot manifests are rejected, and symlinked snapshot folders are refused for verify, restore, and delete.
- Existing settings and user data are preserved.

## Assets

- `SnapshotForge-1.0.3-linux-x86_64.AppImage`
- `SnapshotForge-1.0.3-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS`
