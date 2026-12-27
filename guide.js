'use strict';
window.SF_GUIDE = `
<h2>What SnapshotForge does</h2>
<p>SnapshotForge creates dated, file-level snapshots of folders you choose.
Unchanged files are hardlinked from the previous snapshot instead of copied
again, so each new snapshot mostly costs only the space of what changed.
Every snapshot carries a SHA-256 manifest, so integrity can be verified at
any time and tampering or disk damage is detected.</p>
<div class="banner"><strong>Honest limit:</strong> these are file-level
snapshots of your data, not bootable system rollback. SnapshotForge cannot
restore your operating system, boot loader, or applications, even on btrfs.
Snapshots are <strong>not encrypted</strong>; anyone who can read the
destination folder can read the snapshot contents. A snapshot can
optionally be exported as a password-encrypted archive (below).</div>
<h2>Create a snapshot</h2>
<ol>
<li>Open <strong>Create</strong>. Add one or more source folders.</li>
<li>Choose a destination folder. It must not be inside a source, and no
source may be inside it. A different disk is strongly recommended.</li>
<li>Give the snapshot a label and optional notes.</li>
<li>Press <strong>Dry-run preview</strong>. SnapshotForge scans and hashes
every file and reports counts, total size, how much would be copied versus
hardlinked, free space, and the destination filesystem type. Nothing is
written during preview.</li>
<li>Press <strong>Create snapshot</strong> and confirm. Before writing,
SnapshotForge re-checks that nothing changed since the preview and that
the previous snapshot used for hardlinks is still there, so the confirmed
copy and hardlink counts are exact; if anything changed, creation stops
and asks for a fresh preview. Files are written to
a hidden <span class="mono">.partial-…</span> folder first and published by
an atomic rename only when complete. Cancelling, or the disk filling up,
removes the partial folder and publishes nothing.</li>
</ol>
<h2>Exclude patterns and saved profiles</h2>
<p>In <strong>Create</strong>, add exclude patterns one per line. Patterns
are relative to each source folder and case-sensitive:
<span class="mono">*.log</span> and <span class="mono">node_modules</span>
match at any depth, <span class="mono">build/**</span> excludes a whole
folder tree, <span class="mono">src/*.tmp</span> matches one level, and a
trailing <span class="mono">/</span> matches folders only. The dry-run
preview lists exactly which entries were excluded, and the patterns are
recorded in the snapshot manifest. Save the whole form (sources,
destination, label, notes, excludes, retention tiers) as a named backup
profile and load it again later; up to 50 profiles are kept.</p>
<h2>How incremental snapshots work</h2>
<p>A file whose SHA-256, permissions, and timestamp match the same path in
the previous snapshot with the same sources is hardlinked: both snapshots share one copy on disk.
Changed and new files are copied and verified against their hash while
copying. If hardlinking is impossible (for example across filesystems),
SnapshotForge falls back to copying and reports the fallback count.
Symbolic links are recorded as links and are never followed, so a link
pointing outside a source folder cannot pull outside data into a snapshot.
Special files such as sockets and devices are skipped and reported.</p>
<h2>Snapshots list</h2>
<p>The list shows each snapshot's date, label, notes, file count, apparent
size, and how much was newly copied. Storage overview shows apparent size,
estimated unique bytes, and actual repository disk usage counted once per
inode, so hardlinks are not double-counted.</p>
<h2>Verify integrity</h2>
<p><strong>Verify</strong> re-hashes every file in a snapshot and compares
it with the manifest. Missing files, changed content, replaced symlinks,
and unexpected extra files are reported by name. Verify regularly, and
always before relying on an old snapshot.</p>
<h2>Compare two snapshots</h2>
<p>Open <strong>Compare</strong>, pick two snapshots, and see added,
changed, and removed files plus the unchanged count. Comparison uses
SHA-256 content and file permissions, not timestamps.</p>
<h2>Restore safely</h2>
<ol>
<li>Choose <strong>Restore</strong> on a snapshot and pick a target folder.</li>
<li>Review the restore preview: files and bytes to restore, existing files
that would conflict, symbolic links that will be refused, and free
space at the restore location. If the location cannot hold the files,
restore refuses before writing anything.</li>
<li>Confirm to restore. If stored entries of the snapshot are missing or
replaced, the snapshot is damaged and restore is refused before anything
is written (an intact selective restore from it still works). Existing
files are <strong>never deleted or
overwritten</strong>; conflicts are skipped and counted. If a restore stops
partway (cancel, disk full, a planted link), files already restored
stay in place and the message says exactly how many were restored and
skipped; a partial restore is never reported as success. Symbolic links are
recreated only when their relative target stays inside the restore folder;
absolute or escaping links are refused. Restored files are verified against
the manifest hash while copying and keep their permissions and timestamps.</li>
</ol>
<p>Restoring into a fresh empty folder, then moving files yourself, is the
safest pattern.</p>
<h2>Search files and restore selectively</h2>
<p>Open <strong>Search files</strong>, type a file name or path fragment,
and SnapshotForge searches the stored paths of every snapshot at the
destination. Tick entries from one snapshot and choose
<strong>Restore selected</strong> to restore only those files or folders
(a folder includes its subtree). The same never-overwrite rules apply.</p>
<h2>Encrypted archives</h2>
<p>On the Snapshots screen, <strong>Encrypted archive</strong> exports one
snapshot as a single password-encrypted <span class="mono">.sfvault</span>
file (scrypt key derivation and AES-256-GCM). The archive is re-decrypted
and hash-verified before it is published, and the password is never
stored. Choosing a location where a file already exists always asks for
explicit confirmation before that file is replaced. <strong>Import encrypted archive</strong> decrypts an archive back
into the current destination and publishes it as a snapshot only after
the authentication tag and every file hash verify; an existing snapshot
is never overwritten, and a wrong password or damaged archive imports
nothing. The password cannot be recovered if forgotten — use at least 12
characters and keep it somewhere safe. Snapshots in the repository stay
unencrypted; only the archive file is encrypted.</p>
<h2>Delete and prune</h2>
<p>Deleting always needs an explicit confirmation with an expiring plan.
<strong>Prune</strong> previews snapshots outside the policy: keep-newest
(up to 100,000), daily/weekly/monthly retention tiers (up to 3,660 days,
520 weeks, 240 months; the newest snapshot of each of the
last days, Monday-start weeks, and months), and an optional age limit.
The same limits apply to saved profiles, and the preview always uses the
saved values shown.
The newest snapshot is always kept. Deleting one snapshot never
damages others: hardlinked content survives while any snapshot references
it. Deletion is permanent; there is no trash step.</p>
<h2>Scheduling</h2>
<p><strong>Schedule</strong> generates cron and systemd user timer text for
you to review and install yourself. SnapshotForge never installs a schedule
silently. The snippet runs the headless command
<span class="mono">snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot --source … --dest …</span>,
which performs the same preview, checks, and atomic publish, and exits
non-zero on any failure. The snippet assumes the installed
<span class="mono">snapshotforge</span> command is on your PATH (the .deb
installs it as <span class="mono">/usr/bin/snapshotforge</span>); AppImage
users should adjust the command path. Special or unreadable entries that
are skipped are reported as a warning in the headless output.</p>
<h2>Filesystem notes</h2>
<p>The overview detects the filesystem type (for example btrfs, ext4, or
tmpfs) of your destination. Hardlinks require the snapshots to
live on one filesystem, which they do by design. On btrfs this app still
makes file-level copies; it does not create btrfs subvolume snapshots.</p>
<h2>Data safety</h2>
<ul class="tight">
<li>Keep at least one copy on a different physical disk; snapshots on the
same disk do not survive disk failure.</li>
<li>Snapshots are unencrypted. Protect the destination with disk encryption
and file permissions if the data is sensitive, or export encrypted
archives for copies that leave the machine.</li>
<li>Preview plans and delete/restore plans expire after five minutes and
can be used once, so a stale confirmation cannot act on changed data.</li>
<li>If a file changes between preview and creation, creation stops and
asks for a fresh preview instead of snapshotting inconsistent data.</li>
<li>Stored snapshot folders keep owner access so verification, restore, and
deletion can always traverse them; the manifest records the true
permissions and restore applies those.</li>
<li>SnapshotForge works fully offline and sends no data anywhere.</li>
</ul>
<h2>Troubleshooting</h2>
<ul class="tight">
<li><strong>Not enough free space:</strong> free space, choose another
destination, or prune old snapshots after verifying the newest.</li>
<li><strong>Destination not writable:</strong> check folder permissions and
that the disk is mounted read-write.</li>
<li><strong>Verify reports changed files:</strong> treat that snapshot as
untrusted. Restore from a different snapshot and investigate the disk.</li>
<li><strong>Many link fallbacks:</strong> the destination filesystem may not
support hardlinks (for example FAT). Use ext4, btrfs, or xfs.</li>
<li><strong>Restore skipped files:</strong> those paths already existed and
were protected. Restore to an empty folder to get every file.</li>
</ul>
<h2>Support and Pro</h2>
<p>SnapshotForge is free and fully usable. A Pro tier is planned but not
active in this release; there is no Pro checkout and nothing to pay for Pro.
You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation. Owner: A.R.J. Project: https://github.com/ARJ-CODEX/snapshotforge</p><h2>Closing the app and unsaved changes</h2>
<p>Closing the SnapshotForge window always asks Stay or Exit first, so the app never closes by accident from its main screen. The question is stronger when there are unsaved changes or work is running, and choosing Stay leaves everything untouched. Leaving the Create snapshot form with unsaved destination, label, or notes asks whether to discard them or keep editing. If a snapshot job is running, exiting cancels it and removes the partial snapshot before closing; no snapshot is published. After you confirm Exit, SnapshotForge stops its own helper processes and waits for cleanup, so no zombie or orphaned processes are left behind. Your saved data and settings are preserved.</p>
`;
