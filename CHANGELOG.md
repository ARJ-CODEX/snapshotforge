# Changelog

## 1.0.11 — 2026-12-27

- Editing the Create form while a dry-run preview is still scanning
  can no longer resurrect a stale preview plan over the new values:
  a generation guard discards the finished scan and asks for a fresh
  preview, and the form is disabled while a job runs.
- Encrypted archive import: a file write that fails asynchronously
  (name too long, disk full, quota) is now always reported and the
  import refuses — it can neither crash the app as an unhandled
  stream error nor publish a snapshot whose file was never written.
  Every manifest entry is verified present before publish, and a
  damaged archive header is refused cleanly.
- Existing settings and user data are preserved.

## 1.0.10 — 2026-12-27

- Hashing a very large file no longer freezes progress or gets the
  Rust helper killed for being "idle": results stream in as files
  finish and the helper heartbeats while one huge file hashes, so
  only a truly silent helper falls back to JavaScript hashing.
- Deleting snapshots now shows progress and Cancel really works:
  cancellation is checked between entries, remaining snapshots are
  not attempted, and a partway-deleted remainder is preserved in a
  named .deleting-* folder instead of a half-deleted snapshot.
- On filesystems without hardlinks, copies now prove ownership by
  device+inode before reporting success or removing a partial file:
  a file swapped in at the destination mid-copy is never deleted
  by name and never reported as the restored/exported copy.
- Existing settings and user data are preserved.

## 1.0.9 — 2026-12-27

- Encrypted archive export: if publishing fails after the confirmed
  file was moved aside (for example another file took the location),
  the original is never deleted — it is restored when the location
  is free, otherwise preserved and named in the error message.
- Job progress and the Cancel button are now visible in every view,
  not only Create: verify, restore, encrypted export (including its
  read-back verification phase) and import all show progress and can
  be cancelled from the Snapshots screen.
- Restore now checks free space in the preview and again before
  writing, and refuses before restoring anything when the location
  cannot hold the files; archive export/import and snapshot creation
  space checks now include the manifest and per-entry allocation.
- Existing settings and user data are preserved.

## 1.0.8 — 2026-12-27

- Encrypted archive export can no longer overwrite a file that was
  created or swapped in at the chosen location during encryption:
  only the exact file confirmed for replacement is replaced, a
  changed location refuses and leaves the new file untouched, and
  publishing never renames over an unconfirmed file.
- Restore and archive temporary files are reported honestly: if a
  temporary or partial file cannot be removed after a failure
  (including disk full), the message names it instead of claiming
  everything was cleaned up.
- Documentation now states plainly that a restore stopping partway
  leaves already-restored files in place and is reported as a
  partial restore with counts, never as success; only a damaged
  snapshot is refused before anything is written.
- Existing settings and user data are preserved.

## 1.0.7 — 2026-12-27

- Creation re-checks every previewed entry and the previous snapshot
  before writing, so the confirmed copy/hardlink counts are exact:
  a same-size edit, a retargeted symbolic link, an added or removed
  file, or a deleted previous snapshot now stops creation and asks
  for a fresh preview instead of silently using stale numbers.
- Restore refuses a snapshot whose stored entries are missing or
  replaced, before anything is written, instead of partially
  restoring or reporting success for entries that are not there.
  An intact selective restore from a damaged snapshot still works.
- Encrypted archive export asks for explicit confirmation before
  replacing an existing file; without it, nothing is overwritten.
- Retention limits are consistent everywhere: keep newest up to
  100,000, daily up to 3,660, weekly up to 520, monthly up to 240,
  in the interface, saved profiles/settings, and the prune preview,
  which always uses the saved values.
- Existing settings and user data are preserved.

## 1.0.6 — 2026-12-27

- Exclude patterns per backup job, listed in the dry-run preview and
  recorded in the snapshot manifest; scheduled runs accept `--exclude`.
- Saved backup profiles (sources, destination, label, notes, excludes,
  retention tiers), up to 50.
- Daily/weekly/monthly retention tiers in the prune preview.
- File search across all snapshots with selective restore of single
  files or folders.
- Optional password-encrypted archive export/import (.sfvault, scrypt
  + AES-256-GCM) with read-back verification on export and
  publish-only-after-verification on import.
- A repository lock stops a scheduled run and the app writing to the
  same destination at the same time.
- Removed the redundant author byline from the interface; the © A.R.J
  credit remains under the three link icons in the menu.
- Existing settings and user data are preserved.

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

First release of SnapshotForge.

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
