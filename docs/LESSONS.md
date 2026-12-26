# Lessons — SnapshotForge 1.0.0

Owner: A.R.J. Mistakes found during build and heavy testing, with fixes,
recorded so later apps do not repeat them.

## 1. Disk-full crashed the process instead of failing loudly (critical)

- Found by: heavy simulation, tmpfs disk-full stage.
- Symptom: `ENOSPC` during snapshot copy escaped as an unhandled
  `WriteStream` `'error'` event and crashed Node. The `.partial` folder
  and filler file were left behind because cleanup never ran.
- Cause: `copyVerified` only listened for `'error'` while awaiting
  `'drain'` or stream end. An error raised while a write was buffered had
  no listener at that moment.
- Fix: attach a permanent `'error'` listener that records the failure,
  check it before every chunk and before finishing, and race drain/end
  against it. Write errors are now ordinary rejections; `createSnapshot`
  removes the partial folder and reports "The destination disk filled
  up…; no snapshot was published."
- Regression: `tools/diskfull.mjs` stages the exact scenario and asserts
  loud failure, zero published snapshots, zero `.partial` leftovers.

## 2. Simulation root on tmpfs ran out of space

- Found by: first simulation run (`ENOSPC` while seeding 3,001 files).
- Cause: `/tmp` is a 512 MB tmpfs shared with other work; source +
  repository + restore copies exceeded it.
- Fix: simulation data lives under the project workspace (`.sim/`, cleaned
  up afterwards); only the deliberate disk-full stage uses tmpfs, sized
  from actual free space and cleaned in `finally`.

## 3. GUI harness reload was blocked by the navigation guard

- Found by: Xvfb GUI simulation; seeded settings never appeared and
  preview failed with "Destination must be an absolute path."
- Cause: the harness called `location.reload()` in the renderer, but the
  app's `will-navigate` guard (correctly) prevents renderer navigation,
  including reload. The old page with default settings stayed alive.
- Fix: harness seeds the settings file from the main process and calls
  `win.webContents.reload()`. The guard itself is correct and unchanged —
  a reminder that security guards also block test shortcuts.

## 4. Screenshot capture returned a 0-byte PNG under Xvfb

- Found by: `docs/screenshot.png` was empty after a passing smoke run.
- Cause: `capturePage()` ran before first paint completed on the virtual
  display.
- Fix: capture helper retries until the PNG exceeds 5 KB and reports the
  byte count in the smoke output, so an empty screenshot cannot pass
  silently.

## 5. Icon artwork too small inside its frame

- Found by: visual inspection of `icon-contact-sheet.png`; the aperture
  emblem occupied under half the frame and read as a dot at 32 px.
- Fix: enlarged the gold ring, aperture blades, red center, and snapshot
  layers to fill the frame while keeping the 75% launcher-safe inset.
  Verified again under circle/squircle/rounded masks at 96/64/48/32 px,
  zero white pixels, transparent corners.

## 6. Hardlink trust boundary (design note, not a bug)

- Incremental creation hardlinks a previous file when the previous
  manifest hash matches the freshly hashed source. If the previous
  snapshot was tampered with after its creation, the new snapshot links
  the tampered bytes while its manifest records the correct hash — and
  verification then correctly flags the new snapshot too. Re-hashing
  every link candidate would defeat the incremental speed benefit.
  Mitigation: verify snapshots regularly and before relying on them, as
  the guide states. Recorded here so the trade-off stays explicit.

## Back law (2026-12-17)

- **Lesson:** SnapshotForge closed its window with no Stay/Exit question, so a stray
  close could discard unsaved work or stop a running operation silently, and
  child-process cleanup on quit was fire-and-forget.
- **Fix:** the main process intercepts window `close` (`back-law.js`),
  asks Stay / Exit (stronger wording when the renderer reports unsaved
  changes or running work, or the main process knows work is running), and
  after a confirmed Exit runs cleanup and awaits it (SIGTERM, bounded wait,
  then SIGKILL for survivors) so no zombie/orphaned processes remain.
  Internal Back/navigation is immediate unless unsaved data or a running
  operation would be lost. Smoke/simulation runs bypass the prompt.
- **Reuse:** keep the renderer dirty/running report honest whenever a new
  editor or long operation is added, and cover the guard with
  `tests/back-law.test.mjs`.

## Similar-bugs audit (2026-12-17, GameBoostForge patterns)

- **Spawn hang / orphaned grandchildren (present, fixed):** the Rust hash
  helper had no timeout, settled only on `close`, and cancel killed only
  the direct child. Fix: detached process group, group kill on
  cancel/idle-timeout, settle on `exit` after a drain grace, JS-hash
  fallback keeps results correct. Regression test uses a fake helper whose
  grandchild holds the pipes.
- **CSP inline styles (present, fixed):** nine `style="..."` attributes in
  `app.js` were silently refused by `style-src 'self'`. Moved to stylesheet
  classes; the progress-bar width stays CSSOM (`bar.style.width`), which
  CSP allows — verified by computed style in Electron. CSP not weakened.
- **Path guard (present, fixed):** lexical checks let `..`/symlink
  components reach `/proc`, `/sys`, `/dev`, and a symlinked `snapshots`
  folder redirected verify/restore/delete outside the destination. Fix:
  canonicalize via deepest-existing-ancestor `realpath`, re-check overlap
  and pseudo-filesystem roots, and require the snapshots/snapshot folders
  to really live inside the destination (checked again at restore
  execute time). Settings are now written atomically.
- **Absent / not applicable:** pending-record overwrite (`.partial-<unique
  id>` is created with `recursive: false` and published by atomic rename;
  a crashed partial is never overwritten by a new snapshot),
  auto-restore timer (none; schedule snippets are text for review),
  read-back sampling (verify hashes every present file, copy/restore
  verify every file's SHA-256).

## Visual overflow audit (2026-12-17)

- Hostile-seed Electron audit (`tools/ui-overflow.js` +
  `tools/ui-overflow-stub-preload.js`): every view at 800x600, 1024x768,
  1280x800, each also at 22px root font, with long unbroken paths/labels
  and huge counts. Found: the filesystem `.pill` used `white-space:nowrap`,
  so a long filesystem type widened its card past the frame at every size.
  Fix: pills cap at `max-width:100%` and `overflow-wrap:anywhere`;
  `.stat` also wraps anywhere. Lesson: nowrap is only safe for text whose
  length the app itself controls — never for system-supplied values.
  Re-audit: all 47 checks pass.

## Permanent-test audit (2026-12-17, group C)

- **Delete bypassed the job claim:** create/verify/restore held the
  main-process `withJob` claim, but delete-execute did not, so a delete
  could run mid-verify/restore of the same snapshot. Fix: delete now
  goes through `withJob` (claim before token consumption).

## Self bug-hunt before reviewer (2026-12-25)

- **Hardlink metadata mutation:** a mode/mtime-only change was hardlinked,
  then chmod/utimes on the new snapshot mutated the previous snapshot's
  shared inode. Fix: hardlink only when mode and mtime also match, and
  apply metadata only to copied files. Lesson: hardlinked files share
  metadata, not just content.
- **Restore partial file:** a hash-mismatch/cancel during restore left a
  corrupt partial at the final path, which later restores skipped as an
  existing file. Fix: copy to a temp name, verify, hardlink-publish.
- **Execute-time swaps:** restore target swapped to the destination, and
  destination swapped to a symlink (mkdir ran before the guard), both
  wrote outside the previewed location. Fix: re-validate identity and
  overlap at execute time, guard before any mkdir.
- **Crafted manifest crash:** out-of-range `src` crashed verify/restore
  with a TypeError; extra empty folders passed verify. Fix: full
  manifest validation with size/entry caps, extra folders reported,
  unreadable files reported as problems instead of aborting verify.
- **Schedule percent:** `%` in paths broke cron (newline) and systemd
  (specifier). Fix: `\%` for cron, `%%` for systemd, control chars refused.
- **Renderer false success:** settings save errors were swallowed after
  state was already assigned; editing the form after preview kept the
  old plan; Escape/backdrop left confirm promises hanging. Fix: save
  with rollback and toast, preview invalidation on edit, modal dismiss
  settles as not-confirmed, list results sequence-guarded.
- **IPC sender guard** accepted any `file://` frame and the back-law
  state channel had no guard. Fix: exact `index.html` path check shared
  by both, permission handler, webview attach denied.
- **Fresh checkout:** `bin/` is gitignored but packaging needs the hash
  helper. Fix: `build:hash`/`predist:linux` builds it with Cargo or
  fails with a clear message; build steps documented in README.
