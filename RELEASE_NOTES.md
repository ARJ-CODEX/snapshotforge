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
