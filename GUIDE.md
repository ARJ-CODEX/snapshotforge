# SnapshotForge User Guide

Version 1.0.11. Download: https://github.com/ARJ-CODEX/snapshotforge/releases

Owner: A.R.J. Project: https://github.com/ARJ-CODEX/snapshotforge
## What SnapshotForge does

SnapshotForge creates dated, file-level snapshots of folders you choose. Unchanged files are hardlinked from the previous snapshot instead of copied again, so each new snapshot mostly costs only the space of what changed. Every snapshot carries a SHA-256 manifest, so integrity can be verified at any time and tampering or disk damage is detected. Honest limit: these are file-level snapshots of your data, not bootable system rollback. SnapshotForge cannot restore your operating system, boot loader, or applications, even on btrfs. Snapshots are not encrypted; anyone who can read the destination folder can read the snapshot contents. A snapshot can optionally be exported as a password-encrypted archive (see below).

## Create a snapshot

- Open Create. Add one or more source folders.
- Choose a destination folder. It must not be inside a source, and no
source may be inside it. A different disk is strongly recommended.
- Give the snapshot a label and optional notes.
- Press Dry-run preview. SnapshotForge scans and hashes
every file and reports counts, total size, how much would be copied versus hardlinked, free space, and the destination filesystem type. Nothing is written during preview.
- Press Create snapshot and confirm. Before writing, SnapshotForge
re-checks that nothing changed since the preview and that the previous
snapshot used for hardlinks is still there, so the confirmed copy and
hardlink counts are exact; if anything changed, creation stops and asks
for a fresh preview. Files are written to
a hidden .partial-… folder first and published by an atomic rename only when complete. Cancelling, or the disk filling up, removes the partial folder and publishes nothing.

## Exclude patterns and saved profiles

In Create, add exclude patterns one per line. Patterns are relative to
each source folder and case-sensitive: `*.log` and `node_modules` match
at any depth, `build/**` excludes a whole folder tree, `src/*.tmp`
matches one level, and a trailing `/` matches folders only. The dry-run
preview lists exactly which entries were excluded, and the patterns are
recorded in the snapshot manifest. Save the whole form (sources,
destination, label, notes, excludes, retention tiers) as a named backup
profile and load it again later; up to 50 profiles are kept.

## How incremental snapshots work

A file whose SHA-256 matches the same path in the previous snapshot with the same sources is hardlinked: both snapshots share one copy on disk. Changed and new files are copied and verified against their hash while copying. If hardlinking is impossible (for example across filesystems), SnapshotForge falls back to copying and reports the fallback count. Symbolic links are recorded as links and are never followed, so a link pointing outside a source folder cannot pull outside data into a snapshot. Special files such as sockets and devices are skipped and reported.

## Snapshots list

The list shows each snapshot's date, label, notes, file count, apparent size, and how much was newly copied. Storage overview shows apparent size, estimated unique bytes, and actual repository disk usage counted once per inode, so hardlinks are not double-counted.

## Verify integrity

Verify re-hashes every file in a snapshot and compares it with the manifest. Missing files, changed content, replaced symlinks, and unexpected extra files are reported by name. Verify regularly, and always before relying on an old snapshot.

## Compare two snapshots

Open Compare, pick two snapshots, and see added, changed, and removed files plus the unchanged count. Comparison uses SHA-256 content and file permissions, not timestamps.

## Restore safely

- Choose Restore on a snapshot and pick a target folder.
- Review the restore preview: files and bytes to restore, existing files
that would conflict, symbolic links that will be refused, and free space at
the restore location. If the location cannot hold the files, restore
refuses before writing anything.
- Confirm to restore. If stored entries of the snapshot are missing or
replaced, the snapshot is damaged and restore is refused before
anything is written (an intact selective restore from it still works).
Existing files are never deleted or
overwritten; conflicts are skipped and counted. If a restore stops
partway (cancel, disk full, a planted link), files already restored
stay in place and the message says exactly how many were restored and
skipped; a partial restore is never reported as success. Symbolic links are recreated only when their relative target stays inside the restore folder; absolute or escaping links are refused. Restored files are verified against the manifest hash while copying and keep their permissions and timestamps.

Restoring into a fresh empty folder, then moving files yourself, is the safest pattern.

## Search files and restore selectively

Open Search files, type a file name or path fragment, and SnapshotForge
searches the stored paths of every snapshot at the destination. Tick
entries from one snapshot and choose Restore selected to restore only
those files or folders (a folder includes its subtree). The same
never-overwrite rules apply.

## Encrypted archives

On the Snapshots screen, Encrypted archive exports one snapshot as a
single password-encrypted `.sfvault` file (scrypt key derivation and
AES-256-GCM). The archive is re-decrypted and hash-verified before it
is published, and the password is never stored. Choosing a location
where a file already exists always asks for explicit confirmation
before that file is replaced. Import encrypted
archive decrypts an archive back into the current destination and
publishes it as a snapshot only after the authentication tag and every
file hash verify; an existing snapshot is never overwritten, and a
wrong password or damaged archive imports nothing. The password cannot
be recovered if forgotten — use at least 12 characters and keep it
somewhere safe. Snapshots in the repository stay unencrypted; only the
archive file is encrypted.

## Delete and prune

Deleting always needs an explicit confirmation with an expiring plan. Prune previews snapshots outside the policy: keep-newest (up to 100,000), daily/weekly/monthly retention tiers (up to 3,660 days, 520 weeks, 240 months; the newest snapshot of each of the last days, Monday-start weeks, and months), and an optional age limit. The same limits apply to saved profiles, and the preview always uses the saved values shown. The newest snapshot is always kept. Deleting one snapshot never damages others: hardlinked content survives while any snapshot references it. Deletion is permanent; there is no trash step.

## Scheduling

Schedule generates cron and systemd user timer text for you to review and install yourself. SnapshotForge never installs a schedule silently. The snippet runs the headless command snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot --source … --dest …, which performs the same preview, checks, and atomic publish, and exits non-zero on any failure.

## Filesystem notes

The overview detects the filesystem type (for example btrfs, ext4, or tmpfs) of your destination and home. Hardlinks require the snapshots to live on one filesystem, which they do by design. On btrfs this app still makes file-level copies; it does not create btrfs subvolume snapshots.

## Data safety

- Keep at least one copy on a different physical disk; snapshots on the
same disk do not survive disk failure.
- Snapshots are unencrypted. Protect the destination with disk encryption
and file permissions if the data is sensitive, or export encrypted
archives for copies that leave the machine.
- Preview plans and delete/restore plans expire after five minutes and
can be used once, so a stale confirmation cannot act on changed data.
- If a file changes between preview and creation, creation stops and
asks for a fresh preview instead of snapshotting inconsistent data.
- Stored snapshot folders keep owner access so verification, restore, and
deletion can always traverse them; the manifest records the true
permissions and restore applies those.
- SnapshotForge works fully offline and sends no data anywhere.

## Troubleshooting

- Not enough free space: free space, choose another
destination, or prune old snapshots after verifying the newest.
- Destination not writable: check folder permissions and
that the disk is mounted read-write.
- Verify reports changed files: treat that snapshot as
untrusted. Restore from a different snapshot and investigate the disk.
- Many link fallbacks: the destination filesystem may not
support hardlinks (for example FAT). Use ext4, btrfs, or xfs.
- Restore skipped files: those paths already existed and
were protected. Restore to an empty folder to get every file.

## Support and Pro

SnapshotForge is free and fully usable. A Pro tier is planned but not active in this release; there is no Pro checkout and nothing to pay for Pro. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation. Owner: A.R.J. Project: https://github.com/ARJ-CODEX/snapshotforge

## Closing the app and unsaved changes

Closing the SnapshotForge window always asks Stay or Exit first, so the app never closes by accident from its main screen. The question is stronger when there are unsaved changes or work is running, and choosing Stay leaves everything untouched. Leaving the Create snapshot form with unsaved destination, label, or notes asks whether to discard them or keep editing. If a snapshot job is running, exiting cancels it and removes the partial snapshot before closing; no snapshot is published. After you confirm Exit, SnapshotForge stops its own helper processes and waits for cleanup, so no zombie or orphaned processes are left behind. Your saved data and settings are preserved.
