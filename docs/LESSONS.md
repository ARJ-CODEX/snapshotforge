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
