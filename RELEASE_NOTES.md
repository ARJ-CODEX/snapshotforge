# SnapshotForge 1.0.2

Release date: 2026-12-18. Owner and author: A.R.J.

Scrollability fix release. Native Linux desktop application: AppImage and
.deb (x86_64), **unsigned**; verify downloads against SHA256SUMS before
installing or running.

- Navigation drawer scroll fix: the fixed-height drawer now scrolls
  internally (`overflow-y:auto`), so navigation items below the window
  height are reachable at short window heights and larger font sizes
  instead of being clipped with no scroller.
- Assets: `SnapshotForge-1.0.2-linux-x86_64.AppImage`, `SnapshotForge-1.0.2-linux-amd64.deb`, and `SHA256SUMS`.
- Existing settings and user data are preserved.

## Honest testing status

- Automated test suite: 24 tests, 24 pass, 0 fail (run 2026-12-18 before building).
- Scroll fix verified in the built app.asar of the packaged build.
- Real Ubuntu desktop hardware was **not** tested for this build;
  verification used the automated suite and packaged-file inspection
  in the build environment. The packages are unsigned (no code-signing
  certificate).

---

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
