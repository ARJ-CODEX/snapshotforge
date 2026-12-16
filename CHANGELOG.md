# Changelog

## 1.0.0 — 2026-12-16

First release of SnapshotForge by A.R.J.

- File-level snapshots of selected folders with hardlinked incremental
  copies and a SHA-256 manifest per snapshot.
- Dry-run preview with exact copy vs. hardlink counts, free-space and
  filesystem-type checks before anything is written.
- Snapshot list with date, label, notes, sizes; storage overview with
  inode-accurate repository usage.
- Integrity verification with tamper, missing-file, and extra-file
  detection.
- Compare two snapshots by content hash.
- Safe restore that never deletes or overwrites existing files and refuses
  symbolic-link escapes.
- Delete and prune through preview, explicit confirmation, and expiring
  single-use plan tokens.
- Cron and systemd user timer snippet generation; nothing installed
  silently. Headless `--create-snapshot` command for schedules.
- Atomic publish from a `.partial` folder; cancel and disk-full fail
  loudly and publish nothing.
- Rust parallel SHA-256 helper with automatic JavaScript fallback.
- Native Linux AppImage and `.deb` builds, unsigned, with SHA256SUMS.
