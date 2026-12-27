'use strict';
/* SnapshotForge core helpers. Owner: A.R.J. Pure functions, no I/O. */
const path = require('path');

const nf = new Intl.NumberFormat('en-US');
const dfmt = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit',
});
function formatNumber(n) { return nf.format(Number(n) || 0); }
function formatBytes(bytes) {
  let n = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  const text = i === 0 ? nf.format(Math.round(n))
    : new Intl.NumberFormat('en-US', { maximumFractionDigits: n >= 100 ? 0 : 1 }).format(n);
  return `${text} ${units[i]}`;
}
function formatDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'Unknown date' : dfmt.format(d);
}
function snapshotId(date = new Date(), rand = '') {
  const p = (v, w = 2) => String(v).padStart(w, '0');
  const base = `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
  return rand ? `${base}-${rand}` : base;
}
const ID_RE = /^\d{8}-\d{6}-[a-z0-9]{4,12}$/;
function isValidSnapshotId(id) { return typeof id === 'string' && ID_RE.test(id); }
function cleanLabel(label, fallback = 'Snapshot') {
  const s = String(label == null ? '' : label).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
  return s || fallback;
}
function cleanNotes(notes) {
  return String(notes == null ? '' : notes).replace(/\u0000/g, '').trim().slice(0, 2000);
}
/* True when child equals parent or lives inside it. Both must be absolute. */
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
/* A manifest-relative path must never escape its root. */
function isSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\u0000')) return false;
  if (path.isAbsolute(rel)) return false;
  const norm = path.normalize(rel);
  return norm !== '..' && !norm.startsWith('..' + path.sep) && !path.isAbsolute(norm);
}
/* A symlink may be restored only when its target is relative and stays
   inside the restore root after resolution from the link's directory. */
function symlinkStaysInside(root, linkRel, target) {
  if (typeof target !== 'string' || !target || target.includes('\u0000')) return false;
  if (path.isAbsolute(target)) return false;
  if (!isSafeRelPath(linkRel)) return false;
  const resolved = path.resolve(path.dirname(path.join(root, linkRel)), target);
  return isInside(root, resolved);
}
function entryKey(e) { return `${e.src}:${e.rel}`; }
function compareManifests(a, b) {
  const mapA = new Map((a.entries || []).filter(e => e.type !== 'dir').map(e => [entryKey(e), e]));
  const mapB = new Map((b.entries || []).filter(e => e.type !== 'dir').map(e => [entryKey(e), e]));
  const added = [], removed = [], changed = [];
  let unchanged = 0;
  for (const [k, e] of mapB) {
    const old = mapA.get(k);
    if (!old) added.push(e);
    else if (old.type !== e.type || old.sha256 !== e.sha256 ||
        old.linkTarget !== e.linkTarget || old.mode !== e.mode) {
      changed.push({ before: old, after: e });
    } else unchanged++;
  }
  for (const [k, e] of mapA) if (!mapB.has(k)) removed.push(e);
  const byRel = (x, y) => entryKey(x).localeCompare(entryKey(y), 'en-US');
  added.sort(byRel); removed.sort(byRel);
  changed.sort((x, y) => byRel(x.after, y.after));
  return { added, removed, changed, unchanged };
}
/* Prune preview: snapshots (newest first) that fall outside the policy.
   The newest snapshot is always kept, whatever the policy says. */
function pruneCandidates(snapshots, { keepNewest = 5, olderThanDays = 0, now = Date.now() } = {}) {
  const sorted = [...snapshots].sort((a, b) => String(b.id).localeCompare(String(a.id)));
  const keep = Math.max(1, Math.floor(Number(keepNewest) || 1));
  const cutoff = olderThanDays > 0 ? now - Number(olderThanDays) * 86400000 : null;
  return sorted.filter((s, i) => {
    if (i === 0) return false;
    if (i >= keep) return true;
    if (cutoff !== null && new Date(s.createdAt).getTime() < cutoff) return true;
    return false;
  });
}

/* ---- Exclude patterns (per backup job, shown in the dry-run) ----
   Glob rules, case-sensitive (Linux filenames are):
   - "*.log" or "node_modules" (no slash) matches that name at any depth.
   - "build/" + "**", "src/" + "*.tmp" match the path relative
     to the source root; "*" and "?" never cross "/", "**" as a whole
     segment crosses folders. A pattern matching a folder excludes its
     whole subtree. A trailing "/" matches folders only.
   Patterns can never be absolute or contain "..": they only ever remove
   entries from a scan, they never point anywhere. */
const MAX_EXCLUDES = 100;
function normalizeExcludes(input) {
  let list = input;
  if (typeof input === 'string') list = input.split(/\r?\n/);
  if (list == null) list = [];
  if (!Array.isArray(list)) throw new Error('Exclude patterns must be a list of text lines.');
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') throw new Error('Each exclude pattern must be text.');
    const pat = raw.trim();
    if (!pat || pat.startsWith('#')) continue;
    if (pat.length > 512) throw new Error(`Exclude pattern is too long (512 characters max): ${pat.slice(0, 60)}…`);
    if (/[\u0000-\u001f\u007f]/.test(pat)) throw new Error('Exclude patterns must not contain control characters.');
    if (path.isAbsolute(pat)) throw new Error(`Exclude pattern must be relative to the source folder, not absolute: ${pat}`);
    const body = pat.endsWith('/') ? pat.slice(0, -1) : pat;
    if (!body || body.split('/').some(seg => seg === '..' || seg === '' || seg === '.')) {
      throw new Error(`Invalid exclude pattern: ${pat}`);
    }
    if (!out.includes(pat)) out.push(pat);
    if (out.length > MAX_EXCLUDES) throw new Error(`At most ${MAX_EXCLUDES} exclude patterns per backup job.`);
  }
  return out;
}
function globSegmentRegex(seg) {
  let re = '';
  for (const ch of seg) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.*+^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}
function compileExclude(pat) {
  const dirOnly = pat.endsWith('/');
  const body = dirOnly ? pat.slice(0, -1) : pat;
  const segs = body.split('/');
  let re;
  if (segs.length === 1) {
    // No slash: match the name at any depth.
    re = new RegExp(`(^|/)${globSegmentRegex(segs[0])}$`);
  } else {
    let src = '^';
    let needSlash = false;
    segs.forEach((seg, i) => {
      const last = i === segs.length - 1;
      if (seg === '**') {
        if (last) src += i === 0 ? '.*' : '(?:/.*)?';
        else if (i === 0) { src += '(?:[^/]+/)*'; needSlash = false; return; }
        else src += '(?:/[^/]+)*';
        needSlash = true;
      } else {
        if (needSlash) src += '/';
        src += globSegmentRegex(seg);
        needSlash = true;
      }
    });
    re = new RegExp(src + '$');
  }
  return { pat, dirOnly, re };
}
function matchExclude(compiled, rel, isDir) {
  if (!compiled || !compiled.length || rel === '.') return null;
  // A pattern matching any ancestor folder excludes the whole subtree.
  const parts = rel.split('/');
  for (const c of compiled) {
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const prefixIsDir = i < parts.length || isDir;
      if (c.dirOnly && !prefixIsDir) continue;
      if (c.re.test(prefix)) return c.pat;
    }
  }
  return null;
}

/* ---- Retention tiers (daily / weekly / monthly) ----
   Keep the newest snapshot overall, the keepNewest newest, plus the
   newest snapshot of each of the last N calendar days / weeks (weeks
   start Monday, UTC) / months that have one. Everything else is a
   prune candidate. Pure and deterministic for a given `now`. */
function tierBuckets(date) {
  const d = new Date(date);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dow = (new Date(day).getUTCDay() + 6) % 7; // Monday = 0
  return {
    day,
    week: day - dow * 86400000,
    month: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
  };
}
/* One set of retention limits for the UI, saved profiles/settings, and
   the prune calculation, so a policy can never be silently clamped to
   a smaller value than the preview the user confirmed. */
const RETENTION_LIMITS = { keepNewest: 100000, daily: 3660, weekly: 520, monthly: 240 };
function pruneCandidatesTiered(snapshots, { keepNewest = 1, daily = 0, weekly = 0, monthly = 0,
    olderThanDays = 0, now = Date.now() } = {}) {
  const sorted = [...snapshots].sort((a, b) => String(b.id).localeCompare(String(a.id)));
  const cap = (v, max) => Math.min(max, Math.max(0, Math.floor(Number(v) || 0)));
  const keepN = Math.max(1, cap(keepNewest, RETENTION_LIMITS.keepNewest));
  const tiers = [
    ['day', cap(daily, RETENTION_LIMITS.daily), 86400000],
    ['week', cap(weekly, RETENTION_LIMITS.weekly), 7 * 86400000],
    ['month', cap(monthly, RETENTION_LIMITS.monthly), null],
  ];
  const nowB = tierBuckets(now);
  const kept = new Set();
  sorted.forEach((s, i) => { if (i < keepN) kept.add(s.id); });
  for (const [kind, count, step] of tiers) {
    if (!count) continue;
    const seenBuckets = new Set();
    for (const s of sorted) { // newest first: first in a bucket wins it
      const b = tierBuckets(s.createdAt)[kind];
      let age;
      if (kind === 'month') {
        const a = new Date(nowB.month), c = new Date(b);
        age = (a.getUTCFullYear() - c.getUTCFullYear()) * 12 + a.getUTCMonth() - c.getUTCMonth();
      } else age = Math.round((nowB[kind] - b) / step);
      if (age < 0 || age >= count || seenBuckets.has(b)) continue;
      seenBuckets.add(b);
      kept.add(s.id);
    }
  }
  const cutoff = olderThanDays > 0 ? now - Number(olderThanDays) * 86400000 : null;
  return sorted.filter((s, i) => {
    if (i === 0 || kept.has(s.id)) return false;
    if (cutoff !== null && new Date(s.createdAt).getTime() >= cutoff) return false;
    return true;
  });
}

/* ---- Saved backup jobs / profiles ---- */
const MAX_PROFILES = 50;
function cleanProfile(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid backup profile.');
  const name = cleanLabel(raw.name, '');
  if (!name) throw new Error('A backup profile needs a name.');
  if (!Array.isArray(raw.sources) || raw.sources.length > 32 ||
      raw.sources.some(x => typeof x !== 'string' || !path.isAbsolute(x) || x.length > 4096 || x.includes('\u0000'))) {
    throw new Error(`Profile "${name}" has invalid source folders.`);
  }
  if (typeof raw.dest !== 'string' || (raw.dest !== '' && !path.isAbsolute(raw.dest)) ||
      raw.dest.length > 4096 || raw.dest.includes('\u0000')) {
    throw new Error(`Profile "${name}" has an invalid destination folder.`);
  }
  const retention = raw.retention && typeof raw.retention === 'object' ? raw.retention : {};
  const num = (v, max, dflt) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : dflt;
  };
  return {
    name,
    sources: [...raw.sources],
    dest: raw.dest,
    label: typeof raw.label === 'string' ? raw.label.slice(0, 120) : '',
    notes: cleanNotes(raw.notes),
    excludes: normalizeExcludes(raw.excludes || []),
    retention: {
      keepNewest: Math.max(1, num(retention.keepNewest, RETENTION_LIMITS.keepNewest, 5)),
      daily: num(retention.daily, RETENTION_LIMITS.daily, 0),
      weekly: num(retention.weekly, RETENTION_LIMITS.weekly, 0),
      monthly: num(retention.monthly, RETENTION_LIMITS.monthly, 0),
    },
  };
}
function cleanProfiles(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('Saved backup profiles are invalid.');
  if (list.length > MAX_PROFILES) throw new Error(`At most ${MAX_PROFILES} saved backup profiles.`);
  const out = list.map(cleanProfile);
  const names = new Set();
  for (const p of out) {
    const key = p.name.toLowerCase();
    if (names.has(key)) throw new Error(`Duplicate backup profile name: ${p.name}`);
    names.add(key);
  }
  return out;
}

const FS_MAGIC = new Map([
  [0x9123683e, 'btrfs'], [0xef53, 'ext4'], [0x01021994, 'tmpfs'],
  [0x58465342, 'xfs'], [0x2fc12fc1, 'zfs'], [0xf2f52010, 'f2fs'],
  [0x6969, 'nfs'], [0x517b, 'smb'], [0xff534d42, 'cifs'],
  [0x794c7630, 'overlayfs'], [0x65735546, 'fuse'], [0x4d44, 'vfat'],
  [0x5346544e, 'ntfs'], [0x73636673, 'squashfs'],
]);
function fsTypeFromMagic(type) {
  if (typeof type === 'bigint') type = Number(type & 0xffffffffn);
  return FS_MAGIC.get(Number(type) >>> 0) || 'unknown';
}
/* Longest-prefix match in /proc/mounts text for a given absolute path. */
function fsTypeFromMounts(mountsText, target) {
  let best = null;
  for (const line of String(mountsText || '').split('\n')) {
    const parts = line.split(' ');
    if (parts.length < 3) continue;
    const mount = parts[1].replace(/\\040/g, ' ').replace(/\\011/g, '\t');
    if (isInside(mount, target) && (!best || mount.length > best.mount.length)) {
      best = { mount, type: parts[2] };
    }
  }
  return best;
}
function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
function scheduleSnippets({ sources = [], dest = '', label = 'Scheduled snapshot', hour = 2, minute = 30, excludes = [] } = {}) {
  const cleanExcludes = normalizeExcludes(excludes);
  const h = Math.min(23, Math.max(0, Math.floor(Number(hour) || 0)));
  const m = Math.min(59, Math.max(0, Math.floor(Number(minute) || 0)));
  for (const value of [...sources, dest, label, ...cleanExcludes]) {
    if (/[\u0000-\u001f\u007f]/.test(String(value))) {
      throw new Error('Schedule paths and label must not contain control characters or newlines.');
    }
  }
  const srcArgs = sources.map(s => `--source ${shellQuote(s)}`).join(' ') +
    cleanExcludes.map(x => ` --exclude ${shellQuote(x)}`).join('');
  /* The shipped command is the Electron binary: without a display (cron,
     systemd user timer) its UI stack aborts with "Missing X server or
     $DISPLAY" before main.js runs. --ozone-platform=headless (consumed by
     Electron, filtered out in main.js) makes the scheduled run work. */
  const cmd = `snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot ${srcArgs} --dest ${shellQuote(dest)} --label ${shellQuote(label)}`;
  // In a crontab, an unescaped % becomes a newline before the shell runs.
  const cron = `# SnapshotForge schedule (review, then add with: crontab -e)\n${m} ${h} * * * ${cmd.replace(/%/g, '\\%')}\n`;
  const p = v => String(v).padStart(2, '0');
  const systemd = [
    '# ~/.config/systemd/user/snapshotforge.service',
    '[Unit]', 'Description=SnapshotForge scheduled snapshot', '',
    '[Service]', 'Type=oneshot',
    // In systemd units % starts a specifier; %% is a literal percent.
    (`ExecStart=/usr/bin/snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot ` +
      (sources.map(s => `--source ${shellQuote(s)}`).join(' ') +
        cleanExcludes.map(x => ` --exclude ${shellQuote(x)}`).join('')) +
      ` --dest ${shellQuote(dest)} --label ${shellQuote(label)}`).replace(/%/g, '%%'), '',
    '# ~/.config/systemd/user/snapshotforge.timer',
    '[Unit]', 'Description=Run SnapshotForge daily', '',
    '[Timer]', `OnCalendar=*-*-* ${p(h)}:${p(m)}:00`, 'Persistent=true', '',
    '[Install]', 'WantedBy=timers.target', '',
    '# Enable yourself after review:',
    '#   systemctl --user daemon-reload',
    '#   systemctl --user enable --now snapshotforge.timer', '',
  ].join('\n');
  return { cron, systemd, command: cmd };
}
function storageSummary(snapshots) {
  const list = snapshots || [];
  return {
    count: list.length,
    apparentBytes: list.reduce((a, s) => a + (s.totals?.bytes || 0), 0),
    estimatedUniqueBytes: list.reduce((a, s) => a + (s.totals?.copiedBytes || 0), 0),
    linkedBytes: list.reduce((a, s) => a + (s.totals?.linkedBytes || 0), 0),
    files: list.reduce((a, s) => a + (s.totals?.files || 0), 0),
  };
}
module.exports = {
  formatNumber, formatBytes, formatDate, snapshotId, isValidSnapshotId,
  cleanLabel, cleanNotes, isInside, isSafeRelPath, symlinkStaysInside,
  entryKey, compareManifests, pruneCandidates, fsTypeFromMagic,
  fsTypeFromMounts, shellQuote, scheduleSnippets, storageSummary,
  MAX_EXCLUDES, normalizeExcludes, compileExclude, matchExclude,
  pruneCandidatesTiered, RETENTION_LIMITS, MAX_PROFILES, cleanProfile, cleanProfiles,
};
