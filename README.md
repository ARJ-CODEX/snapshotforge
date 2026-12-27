# SnapshotForge

File-level snapshots of your folders for Ubuntu and Linux. Owner: A.R.J.
FORGE brand. Owner: A.R.J — https://github.com/ARJ-CODEX
Project: https://github.com/ARJ-CODEX/snapshotforge

## What it does

- Create dated snapshots of selected folders with a label and notes.
- Incremental by hardlink: unchanged files are hardlinked from the previous
  snapshot, only changed and new files are copied.
- SHA-256 manifest in every snapshot; one-click integrity verification
  detects tampering, missing files, and unexpected extras.
- Dry-run preview before anything is written: file counts, sizes, copy vs.
  hardlink split, free space, and destination filesystem type.
- Exclude patterns per backup job (`*.log`, `node_modules`, `build/**`,
  `cache/`), listed exactly in the dry-run preview and recorded in the
  snapshot manifest.
- Saved backup profiles: sources, destination, label, notes, excludes,
  and retention tiers as one reusable job.
- Retention tiers: keep the newest snapshots (up to 100,000) plus daily
  (up to 3,660), weekly (Monday-start, UTC, up to 520), and monthly
  (up to 240) representatives, previewed before any deletion. The same
  limits apply to saved profiles and settings, and the prune preview
  always uses the saved values.
- File search across every snapshot, with selective restore of single
  files or folders.
- Optional password-encrypted archive export/import (`.sfvault`, scrypt
  + AES-256-GCM): export is re-decrypted and hash-verified before it is
  published; import publishes nothing unless the authentication tag and
  every file hash verify. Exporting over an existing file always asks
  for explicit confirmation first. Snapshots themselves remain
  unencrypted.
- Compare two snapshots: added, changed, removed, unchanged (by content
  hash, not timestamps).
- Safe restore to a chosen location that never deletes or overwrites
  existing files and refuses symbolic-link escapes. A snapshot with
  missing or replaced stored entries is refused as damaged before
  anything is restored, never reported as a successful restore. If a
  restore stops partway (cancel, disk full, a planted link), the files
  already restored stay in place and the result is reported as a
  partial restore with counts, never as success. The restore preview
  shows free space at the restore location, and restore refuses before
  writing when it cannot hold the files.
- Delete and prune only through a preview plus explicit confirmation with
  an expiring, single-use plan token.
- Storage overview: apparent size, estimated unique bytes, and actual
  repository usage counted once per inode.
- Schedule hints: generates cron and systemd user timer text for you to
  review and install yourself. Nothing is installed silently.
- Filesystem awareness: detects btrfs, ext4, tmpfs, and others for the
  destination.

## Safety design

- Writes go to a `.partial-…` folder and are published by atomic rename.
- Every long job (preview, create, verify, restore, encrypted archive
  export/import) shows progress and a Cancel button in every view.
- Cancel, disk-full, and changed-since-preview all fail loudly, remove the
  partial folder, and publish nothing. Creation first re-checks every
  previewed entry and the previous snapshot, so the confirmed copy vs.
  hardlink numbers are exact or creation refuses and asks for a fresh
  preview.
- Symbolic links are recorded, never followed; restore recreates only
  relative links that stay inside the target.
- Destination validation refuses overlapping source/destination layouts
  and filesystem-root destinations; a destination reached through a
  symbolic link is resolved to its real folder at preview, and a
  destination or snapshots folder swapped for a link afterwards is
  refused before anything is written or deleted.
- Sandboxed renderer, context isolation, no Node integration, validated
  IPC, no shell execution, fully offline (`connect-src 'none'`).

## Install

Download the AppImage or `.deb` from the GitHub release and verify it
against `SHA256SUMS` (`sha256sum -c SHA256SUMS`). Builds are unsigned;
that is stated honestly rather than hidden. The AppImage needs FUSE or
`--appimage-extract-and-run` on systems without it.

Headless use (what the generated schedule snippets run):

```sh
snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot --source ~/Documents --dest /mnt/backup/snapshotforge --label "Daily" --exclude "*.log" --exclude node_modules
```

## Build from source

Requires Node.js and Rust (Cargo) for the hash helper:

```sh
npm ci
npm test
npm run dist:linux   # builds bin/snapshotforge-hash first, then AppImage + .deb
```

## Documentation

See [GUIDE.md](GUIDE.md) for the complete user guide (also inside the app),
[docs/RUST_ASSESSMENT.md](docs/RUST_ASSESSMENT.md) for the measured Rust
decision, and [docs/LESSONS.md](docs/LESSONS.md) for mistakes and fixes.

## License and credit

Proprietary A.R.J license; see [LICENSE](LICENSE). A.R.J is the owner and
sole credit. Verified bug reporters may opt in to contributor credit; see
[CONTRIBUTING.md](CONTRIBUTING.md).

SnapshotForge 1.0.11 is free and fully usable. A Pro tier is planned but not
active; there is no Pro checkout in this release. You can support A.R.J
voluntarily through the coffee icon in the app, which opens the official
donate page: https://arj-donate.pages.dev. No feature is locked behind a
donation.

## Version 1.0.1 — closing and unsaved changes

Closing the SnapshotForge window always asks **Stay** or **Exit** first, so the
app never closes by accident from its main screen. The question is
stronger when there are unsaved changes or work is running, and choosing
Stay leaves everything untouched. Internal Back/navigation is immediate
unless unsaved data or a running operation would be lost. Leaving the Create snapshot form with unsaved destination, label, or notes asks whether to discard them or keep editing. If a snapshot job is running, exiting cancels it and removes the partial snapshot before closing.
After you confirm Exit, SnapshotForge stops its own helper processes and waits
for cleanup, so no zombie or orphaned processes are left behind. Saved
data and settings are preserved.

Download SnapshotForge 1.0.11 (AppImage or .deb, Linux x86_64, unsigned) from
the official releases page:
https://github.com/ARJ-CODEX/snapshotforge/releases — verify your download
against the published `SHA256SUMS` before installing.
