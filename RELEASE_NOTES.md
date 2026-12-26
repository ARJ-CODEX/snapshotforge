# SnapshotForge 1.0.4

Icon-update release by A.R.J. Native Linux desktop application: AppImage and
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

Hardening release by A.R.J. Native Linux desktop application: AppImage and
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
