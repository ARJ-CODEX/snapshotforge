# SnapshotForge 1.0.0

File-level snapshots of your folders for Ubuntu and Linux, by A.R.J.
FORGE brand. Project: https://github.com/ARJ-CODEX/snapshotforge
Owner: https://github.com/ARJ-CODEX

## Features

- Dated snapshots of selected folders with label and notes.
- Hardlinked incremental copies: unchanged files are hardlinked from the
  previous snapshot, only changed and new files are copied.
- SHA-256 manifest per snapshot with one-click integrity verification
  (tamper, missing-file, and extra-file detection).
- Dry-run preview with exact counts, copy vs. hardlink split, free-space
  and filesystem-type checks before anything is written.
- Snapshot list and storage overview with inode-accurate repository usage.
- Compare two snapshots by content hash: added, changed, removed.
- Safe restore that never deletes or overwrites existing files and refuses
  symbolic-link escapes.
- Delete and prune only via preview, explicit confirmation, and expiring
  single-use plan tokens.
- Cron and systemd user timer snippet generation; nothing installed
  silently. Headless `--create-snapshot` command for schedules.
- Atomic publish from a `.partial` folder; cancel and disk-full fail
  loudly and publish nothing.
- Rust parallel SHA-256 helper with automatic JavaScript fallback.
- Complete in-app guide and GUIDE.md. Fully offline.

## Honest limits

File-level snapshots of user data, **not bootable system rollback** —
including on btrfs. Snapshots are **unencrypted**. Keep a copy on a
different physical disk. Physical desktop hardware was not tested for this
build; testing used Xvfb and headless simulation on Ubuntu/Linux.

## Downloads and verification

- `SnapshotForge-1.0.0-linux-x86_64.AppImage`
- `SnapshotForge-1.0.0-linux-amd64.deb`

Builds are **unsigned**. Verify downloads against `SHA256SUMS`:

```sh
sha256sum -c SHA256SUMS
```

## License

Proprietary A.R.J license. A.R.J is the owner and sole credit.
SnapshotForge 1.0.0 is free and fully usable; a Pro and sponsor path is
planned but not active, and there is no checkout in this release.
