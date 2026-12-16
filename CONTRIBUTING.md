# Contributing to SnapshotForge

Owner: A.R.J — https://github.com/ARJ-CODEX/snapshotforge

SnapshotForge is proprietary software under the A.R.J license (see
LICENSE). Contributions are accepted only by prior agreement with A.R.J.

## Bug reports

Report bugs with: SnapshotForge version, Ubuntu/Linux version, filesystem
types of source and destination, exact steps, and the error message shown.
Never include private file contents, snapshot manifests from personal data,
or credentials in a report.

## Contributor credit (opt-in)

A verified bug reporter may opt in to be credited by name and GitHub
profile in CONTRIBUTORS.md as a development contributor. Credit is added
only with explicit consent and after the report is verified. A.R.J remains
the owner and sole author credit; contributor credit does not transfer
ownership or license rights.

## Rules for any accepted contribution

- English only: UI, documentation, comments, and commit messages.
- Serious, factual copy. No other person's name as owner or author.
- Safety invariants must hold: never follow symlinks out of a source,
  never delete or overwrite on restore, atomic publish, loud failures.
- Tests must pass three consecutive runs, including the heavy simulation.
