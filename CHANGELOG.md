# Changelog

## 1.0.4 — 2026-12-26

- Updated the A.R.J link icons in the menu (GitHub, apps home, and donate), with the apps-home icon showing the complete A/J mark inside its circle.
- Existing settings and user data are preserved.

## 1.0.3 — 2026-12-26

- Restore never changes the permissions or timestamps of folders that already exist at the target; only folders created by the restore receive snapshot metadata.
- Generated cron and systemd schedule snippets now run correctly without a display (headless ozone platform), performing the same preview, checks, and atomic publish, and exiting non-zero on failure.
- Restore publishing never overwrites an existing file, including on filesystems without hardlinks: the fallback copy uses exclusive creation and refuses if the destination appeared meanwhile.
- Crafted or corrupt snapshot manifests are rejected, and symlinked snapshot folders are refused for verify, restore, and delete.

## 1.0.2 — 2026-12-18

- Scrollability fix (2026-12-18 audit): the fixed-height navigation
  drawer now scrolls internally (`overflow-y:auto`), so navigation
  items below the window height are reachable at short window heights
  and larger font sizes instead of being clipped with no scroller.
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

## 1.0.1

- Back law: closing the SnapshotForge window now asks Stay / Exit first, with
  stronger wording when unsaved changes or a running operation would be
  lost. Internal Back/navigation stays immediate unless unsaved data or a
  running operation is at stake, then it asks with clear options.
- Confirmed exit runs cleanup and waits for helper processes to end, so
  no zombie or orphaned processes remain. Saved data/config preserved.
- Similar-bugs audit fixes (process-group kill, CSP-safe styles,
  canonical path guards, full read-back verification where applicable).
- Unsigned Linux x86_64 AppImage and .deb; verify the SHA-256 checksums.

- Permanent-test audit: delete-execute now runs under the same job claim as create/verify/restore.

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
