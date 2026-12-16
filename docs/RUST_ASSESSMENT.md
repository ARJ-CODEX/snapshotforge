# Rust Assessment — SnapshotForge

Date: 2026-12-16. Owner: A.R.J.

## Candidate

Parallel SHA-256 hashing of every source file during dry-run preview, and
of every snapshot file during integrity verification. This is the one
workload that touches thousands of files and decides whether preview and
verify feel instant or stuck. Copying, hardlinking, manifest handling, and
UI stay in JavaScript: they are bounded by disk or frame budget, and Rust
would add boundary cost without measured benefit.

## Measurement

Same tree for both implementations: 3,001 files, 74,866,711 bytes, nested
folders with unicode names, three runs each, identical hashes verified
against the JavaScript implementation and against Node `crypto` directly
(unit test `engine: rust and JS hashing agree`).

| Implementation | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| JavaScript fallback (4 stream workers) | 24,924 ms | 26,942 ms | 29,238 ms |
| Rust helper (`snapshotforge-hash`) | 3,891 ms | 1,496 ms | 1,292 ms |

The JavaScript path pays per-file stream and promise overhead on thousands
of small files; the Rust helper walks a NUL-separated path list with a
bounded thread pool (1–8 workers) and large read buffers. Measured gain is
roughly 10–20x on this workload, under shared-CPU throttling; absolute
times will be lower on an unloaded desktop, the ratio is the decision
input.

## Decision

Ship the Rust helper as a bundled native binary (`extraResources`), with
the JavaScript implementation retained as an automatic fallback if the
binary is missing, fails, or returns malformed output. The helper refuses
symbolic links, never writes, uses no shell and no network, and emits JSON
lines that the main process validates (path plus 64-hex-digit hash) before
trusting. Cancellation kills the helper; no orphan process remains.

Reproduce: `node tools/simulate.mjs` prints the `BENCH` line with
`jsHashMs` and `rustHashMs` for the local machine.
