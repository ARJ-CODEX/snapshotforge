# SnapshotForge 1.0.1

Back-law release by A.R.J. Native Linux desktop application: AppImage and
.deb (x64), unsigned; verify downloads against SHA256SUMS.

- Closing the window now asks Stay / Exit first, with stronger wording when
  unsaved changes or a running operation would be lost.
- Internal Back/navigation is immediate unless unsaved data or a running
  operation is at stake, then it asks with clear Keep/Discard options.
- A confirmed exit runs cleanup and waits for helper processes to end, so
  no zombie or orphaned processes remain. Saved data and settings are
  preserved.
- Similar-bugs audit fixes: the hash helper runs in its own process
  group with an idle timeout and group kill; inline styles blocked by
  the strict CSP moved to stylesheet classes; destination/restore paths
  are canonicalized so symlink or `..` escapes into system folders are
  refused, and a symlinked snapshots folder cannot redirect delete;
  settings are written atomically.

- Permanent-test audit: delete-execute now runs under the same job claim as create/verify/restore.

---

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
