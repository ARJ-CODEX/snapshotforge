# SnapshotForge

File-level snapshots of your folders for Ubuntu and Linux, by A.R.J.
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
- Compare two snapshots: added, changed, removed, unchanged (by content
  hash, not timestamps).
- Safe restore to a chosen location that never deletes or overwrites
  existing files and refuses symbolic-link escapes.
- Delete and prune only through a preview plus explicit confirmation with
  an expiring, single-use plan token.
- Storage overview: apparent size, estimated unique bytes, and actual
  repository usage counted once per inode.
- Schedule hints: generates cron and systemd user timer text for you to
  review and install yourself. Nothing is installed silently.
- Filesystem awareness: detects btrfs, ext4, tmpfs, and others for the
  destination.

## Honest limits

These are **file-level snapshots of user data, not bootable system
rollback**. SnapshotForge cannot restore an operating system or boot
loader, including on btrfs, where it still makes file-level copies rather
than subvolume snapshots. Snapshots are **unencrypted**: anyone who can
read the destination can read the contents. Keep a copy on a different
physical disk; snapshots do not survive failure of the disk they live on.

## Safety design

- Writes go to a `.partial-…` folder and are published by atomic rename.
- Cancel, disk-full, and changed-since-preview all fail loudly, remove the
  partial folder, and publish nothing.
- Symbolic links are recorded, never followed; restore recreates only
  relative links that stay inside the target.
- Destination validation refuses overlapping source/destination layouts,
  filesystem-root destinations, and symlinked destinations.
- Sandboxed renderer, context isolation, no Node integration, validated
  IPC, no shell execution, fully offline (`connect-src 'none'`).

## Install

Download the AppImage or `.deb` from the GitHub release and verify it
against `SHA256SUMS` (`sha256sum -c SHA256SUMS`). Builds are unsigned;
that is stated honestly rather than hidden. The AppImage needs FUSE or
`--appimage-extract-and-run` on systems without it.

Headless use (what the generated schedule snippets run):

```sh
snapshotforge --create-snapshot --source ~/Documents --dest /mnt/backup/snapshotforge --label "Daily"
```

## Documentation

See [GUIDE.md](GUIDE.md) for the complete user guide (also inside the app),
[docs/RUST_ASSESSMENT.md](docs/RUST_ASSESSMENT.md) for the measured Rust
decision, and [docs/LESSONS.md](docs/LESSONS.md) for mistakes and fixes.

## License and credit

Proprietary A.R.J license; see [LICENSE](LICENSE). A.R.J is the owner and
sole credit. Verified bug reporters may opt in to contributor credit; see
[CONTRIBUTING.md](CONTRIBUTING.md).

SnapshotForge 1.0.0 is free and fully usable. A Pro and sponsor path is
planned but not active; there is no checkout in this release.
