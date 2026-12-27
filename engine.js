'use strict';
/* SnapshotForge snapshot engine. Owner: A.R.J.
   File-level snapshots: hardlinked incremental copies + SHA-256 manifest.
   Never follows symlinks. Never deletes existing files on restore.
   Writes go to a .partial directory, then an atomic rename publishes. */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('./core');

class CancelledError extends Error { constructor() { super('Cancelled by user'); this.code = 'CANCELLED'; } }
function checkCancel(signal) { if (signal && signal.cancelled) throw new CancelledError(); }

async function openRegularFile(file) {
  // O_NONBLOCK so a path swapped for a FIFO after lstat cannot hang
  // hashing/copying (and cancellation) forever on open/read.
  const handle = await fsp.open(file,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`Not a regular file: ${file}`);
  } catch (e) { await handle.close().catch(() => {}); throw e; }
  return handle;
}
async function hashFile(file, signal) {
  const hash = crypto.createHash('sha256');
  const handle = await openRegularFile(file);
  const stream = handle.createReadStream({ highWaterMark: 1024 * 1024 });
  for await (const chunk of stream) { checkCancel(signal); hash.update(chunk); }
  return hash.digest('hex');
}
/* Batch hash with the optional Rust helper; null means "use JS fallback". */
function killTree(child, signal = 'SIGKILL') {
  if (!child) return;
  if (child.pid != null) {
    try { process.kill(-child.pid, signal); return; } catch { /* group gone */ }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}
function hashBatchRust(bin, files, signal, { idleTimeoutMs = 60000, onProgress = null } = {}) {
  return new Promise(resolve => {
    if (!bin || !files.length) return resolve(null);
    let child;
    try {
      child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch { return resolve(null); }
    /* Incremental line parsing: results stream in as files finish and
       the helper heartbeats while one huge file hashes, so a long but
       healthy hash is never idle-killed and progress stays live.
       Only a silent (frozen/dead) helper hits the idle timeout and
       falls back to JS hashing. Buffering all output first froze
       progress and memory on huge batches. */
    const map = new Map();
    let buf = '', totalBytes = 0, bad = false, done = false;
    let idleTimer = null, graceTimer = null;
    const finish = value => {
      if (done) return; done = true;
      clearInterval(timer); clearTimeout(idleTimer); clearTimeout(graceTimer);
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      resolve(value);
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => { killTree(child); finish(null); }, idleTimeoutMs);
      }
    };
    armIdle();
    const timer = setInterval(() => {
      if (signal && signal.cancelled) { killTree(child); finish(null); }
    }, 100);
    const takeLine = line => {
      if (!line) return;
      let row;
      try { row = JSON.parse(line); } catch { bad = true; return; }
      if (row.heartbeat) return;
      if (row.path && /^[0-9a-f]{64}$/.test(row.hash || '')) map.set(row.path, row.hash);
      else if (row.path && row.error) map.set(row.path, null);
      else { bad = true; return; }
      if (onProgress) onProgress(Math.min(map.size, files.length), files.length);
    };
    child.stdout.on('data', d => {
      armIdle();
      totalBytes += d.length;
      // A hostile/broken helper must not grow memory without bound;
      // falling back to JS hashing keeps the result correct.
      if (totalBytes > 64 * 1024 * 1024) { killTree(child); finish(null); return; }
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        takeLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
      if (buf.length > 1024 * 1024) { killTree(child); finish(null); }
    });
    child.stderr.on('data', () => armIdle());
    child.on('error', () => finish(null));
    const settle = code => {
      if ((signal && signal.cancelled) || code !== 0 || bad) return finish(null);
      if (buf.trim()) takeLine(buf.trim());
      finish(!bad && map.size === files.length ? map : null);
    };
    /* Settle on 'exit' after a short drain grace: a grandchild holding
       the pipes must not hang hashing forever, and the whole group is
       killed so no orphan remains. Falling back to JS hashing (null)
       keeps the result correct. */
    child.on('exit', code => {
      graceTimer = setTimeout(() => { killTree(child); settle(code); }, 400);
    });
    child.on('close', code => settle(code));
    child.stdin.on('error', () => {});
    child.stdin.end(files.join('\u0000'));
  });
}
async function hashFiles(files, { rustBin = null, signal = null, onProgress = null, idleTimeoutMs } = {}) {
  const rust = await hashBatchRust(rustBin, files, signal, { idleTimeoutMs, onProgress });
  checkCancel(signal);
  if (rust) {
    for (const [p, h] of rust) if (!h) throw new Error(`Cannot read file for hashing: ${p}`);
    // Progress already streamed per finished file from hashBatchRust.
    return { hashes: rust, engine: 'Rust helper' };
  }
  const hashes = new Map();
  let done = 0;
  const queue = [...files];
  const workers = Array.from({ length: Math.min(4, Math.max(1, queue.length)) }, async () => {
    while (queue.length) {
      checkCancel(signal);
      const file = queue.shift();
      hashes.set(file, await hashFile(file, signal));
      if (onProgress) onProgress(++done, files.length);
    }
  });
  await Promise.all(workers);
  return { hashes, engine: 'JavaScript fallback' };
}

/* Walk one source without following symlinks. Entries use paths relative
   to the source root; the root itself is rel ".". */
async function scanSource(root, srcIndex, signal, compiledExcludes = []) {
  const entries = [];
  const skipped = [];
  const excluded = [];
  const rootStat = await fsp.lstat(root);
  if (rootStat.isSymbolicLink()) throw new Error(`Source is a symbolic link and will not be followed: ${root}`);
  if (!rootStat.isDirectory()) throw new Error(`Source is not a folder: ${root}`);
  entries.push({ src: srcIndex, rel: '.', type: 'dir', mode: rootStat.mode & 0o7777, mtimeMs: rootStat.mtimeMs, ino: rootStat.ino, ctimeMs: rootStat.ctimeMs });
  const stack = ['.'];
  while (stack.length) {
    if (entries.length + skipped.length > 2000000) {
      throw new Error('Source has more than 2,000,000 entries; split it into smaller source folders.');
    }
    checkCancel(signal);
    const relDir = stack.pop();
    const absDir = relDir === '.' ? root : path.join(root, relDir);
    let names;
    try { names = await fsp.readdir(absDir); }
    catch (e) {
      if (relDir === '.') throw new Error(`Cannot read folder ${absDir}: ${e.message}`);
      // An unreadable subfolder is reported in the preview skipped
      // count instead of aborting the whole snapshot.
      skipped.push({ rel: relDir, reason: `Cannot read folder: ${e.message}` });
      continue;
    }
    names.sort((a, b) => a.localeCompare(b, 'en-US'));
    for (const name of names) {
      const rel = relDir === '.' ? name : `${relDir}/${name}`;
      const abs = path.join(root, rel);
      let st;
      try { st = await fsp.lstat(abs); }
      catch (e) { skipped.push({ rel, reason: e.message }); continue; }
      const hit = core.matchExclude(compiledExcludes, rel, st.isDirectory());
      if (hit) { excluded.push({ rel, pattern: hit }); continue; }
      if (st.isSymbolicLink()) {
        entries.push({ src: srcIndex, rel, type: 'symlink', linkTarget: await fsp.readlink(abs),
          mode: 0o777, mtimeMs: st.mtimeMs, size: 0, ino: st.ino, ctimeMs: st.ctimeMs });
      } else if (st.isDirectory()) {
        entries.push({ src: srcIndex, rel, type: 'dir', mode: st.mode & 0o7777, mtimeMs: st.mtimeMs, ino: st.ino, ctimeMs: st.ctimeMs });
        stack.push(rel);
      } else if (st.isFile()) {
        entries.push({ src: srcIndex, rel, type: 'file', size: st.size,
          mode: st.mode & 0o7777, mtimeMs: st.mtimeMs, ino: st.ino, ctimeMs: st.ctimeMs });
      } else {
        skipped.push({ rel, reason: 'Special file (socket, device, or pipe) is not snapshotted' });
      }
    }
  }
  entries.sort((a, b) => a.src - b.src || a.rel.localeCompare(b.rel, 'en-US'));
  return { entries, skipped, excluded };
}

const PSEUDO_ROOTS = ['/proc', '/sys', '/dev'];
function isPseudoPath(p) {
  const r = path.resolve(String(p || ''));
  return PSEUDO_ROOTS.some(root => r === root || r.startsWith(root + path.sep));
}
/* Canonical form of a path that may not exist yet: realpath the deepest
   existing ancestor, then re-append the remaining segments. This is what
   defeats '..' and symlink components that a lexical check cannot see. */
async function canonicalPath(p) {
  let cur = path.resolve(String(p));
  const rest = [];
  for (;;) {
    try {
      const real = await fsp.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(String(p));
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}
function validatePaths(sources, dest) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Choose at least one source folder.');
  if (sources.length > 32) throw new Error('At most 32 source folders per snapshot.');
  const cleanSources = sources.map(s => {
    if (typeof s !== 'string' || !path.isAbsolute(s) || s.length > 4096 || s.includes('\u0000')) {
      throw new Error(`Source must be an absolute path: ${s}`);
    }
    return path.resolve(s);
  });
  if (new Set(cleanSources).size !== cleanSources.length) throw new Error('Duplicate source folders.');
  for (let i = 0; i < cleanSources.length; i++) {
    for (let j = 0; j < cleanSources.length; j++) {
      if (i !== j && core.isInside(cleanSources[i], cleanSources[j])) {
        throw new Error('Source folders must not contain one another.');
      }
    }
  }
  if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.length > 4096 || dest.includes('\u0000')) {
    throw new Error('Destination must be an absolute path.');
  }
  const cleanDest = path.resolve(dest);
  if (cleanDest === path.parse(cleanDest).root) throw new Error('Destination cannot be the filesystem root.');
  if (isPseudoPath(cleanDest)) throw new Error('Destination cannot be inside /proc, /sys or /dev.');
  for (const s of cleanSources) {
    if (isPseudoPath(s)) throw new Error(`Source cannot be inside /proc, /sys or /dev: ${s}`);
  }
  for (const s of cleanSources) {
    if (core.isInside(s, cleanDest)) throw new Error('Destination must not be inside a source folder.');
    if (core.isInside(cleanDest, s)) throw new Error('A source folder must not be inside the destination.');
  }
  return { sources: cleanSources, dest: cleanDest };
}
function sourceDirName(index, source) {
  const base = path.basename(source).replace(/[^\w.-]+/g, '_') || 'root';
  return `${index}-${base}`;
}
function snapshotDataPath(snapDir, manifest, entry) {
  return path.join(snapDir, 'data', sourceDirName(entry.src, manifest.sources[entry.src]),
    entry.rel === '.' ? '' : entry.rel);
}
async function readManifest(snapDir) {
  const manifestPath = path.join(snapDir, 'manifest.json');
  const st = await fsp.lstat(manifestPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024 * 1024) {
    throw new Error('Invalid snapshot manifest');
  }
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  return validateManifest(manifest);
}
function validateManifest(manifest) {
  // A crafted/corrupt manifest must be refused here, not crash verify or
  // restore later (out-of-range src, unsafe rel, setuid mode, huge lists).
  if (!manifest || manifest.version !== 1 || !core.isValidSnapshotId(manifest.id) ||
      !Array.isArray(manifest.entries) || manifest.entries.length > 2000000 ||
      !Array.isArray(manifest.sources) || !manifest.sources.length ||
      manifest.sources.length > 32 ||
      !manifest.sources.every(x => typeof x === 'string' && path.isAbsolute(x) &&
        x.length <= 4096 && !x.includes('\u0000')) ||
      typeof manifest.label !== 'string' || manifest.label.length > 1000 ||
      (manifest.notes != null && (typeof manifest.notes !== 'string' ||
        manifest.notes.length > 10000)) ||
      !manifest.totals || typeof manifest.totals !== 'object') {
    throw new Error('Invalid snapshot manifest');
  }
  for (const key of ['files', 'dirs', 'symlinks', 'bytes', 'copiedBytes', 'linkedBytes']) {
    if (!Number.isFinite(manifest.totals[key]) || manifest.totals[key] < 0) {
      throw new Error('Invalid snapshot manifest');
    }
  }
  if (typeof manifest.createdAt !== 'string' ||
      Number.isNaN(new Date(manifest.createdAt).getTime()) ||
      (manifest.previousId != null && !core.isValidSnapshotId(manifest.previousId)) ||
      (manifest.fsType != null && (typeof manifest.fsType !== 'string' ||
        manifest.fsType.length > 64)) ||
      (manifest.unencrypted != null && typeof manifest.unencrypted !== 'boolean')) {
    throw new Error('Invalid snapshot manifest');
  }
  if (manifest.excludes != null) {
    try {
      const clean = core.normalizeExcludes(manifest.excludes);
      if (JSON.stringify(clean) !== JSON.stringify(manifest.excludes)) {
        throw new Error('Invalid snapshot manifest');
      }
    } catch { throw new Error('Invalid snapshot manifest'); }
  }
  for (const e of manifest.entries) {
    if (!e || !Number.isInteger(e.src) || e.src < 0 ||
        e.src >= manifest.sources.length ||
        typeof e.rel !== 'string' || e.rel.length > 4096 ||
        (e.rel !== '.' && (!core.isSafeRelPath(e.rel) ||
          path.posix.normalize(e.rel) !== e.rel)) ||
        !['file', 'dir', 'symlink'].includes(e.type) ||
        !Number.isInteger(e.mode) || e.mode < 0 || e.mode > 0o7777 ||
        !Number.isFinite(e.mtimeMs) ||
        (e.type === 'file' && (!Number.isInteger(e.size) || e.size < 0 ||
          !/^[0-9a-f]{64}$/.test(e.sha256 || ''))) ||
        (e.type === 'symlink' && (typeof e.linkTarget !== 'string' ||
          !e.linkTarget || e.linkTarget.length > 4096 ||
          e.linkTarget.includes('\u0000')))) {
      throw new Error('Invalid snapshot manifest');
    }
  }
  /* Structural invariants a real scan always produces. Without them a
     crafted manifest could omit root/parent dirs (restore then writes
     through a planted base symlink), duplicate entries, or lie in the
     totals the UI and prune screens trust. */
  const seen = new Set();
  const dirKeys = new Set();
  let files = 0, dirs = 0, symlinks = 0, bytes = 0;
  for (const e of manifest.entries) {
    const key = core.entryKey(e);
    if (seen.has(key)) throw new Error('Invalid snapshot manifest');
    seen.add(key);
    if (e.type === 'dir') { dirs++; dirKeys.add(key); }
    else if (e.type === 'file') { files++; bytes += e.size; }
    else symlinks++;
  }
  for (let i = 0; i < manifest.sources.length; i++) {
    if (!dirKeys.has(`${i}:.`)) throw new Error('Invalid snapshot manifest');
  }
  for (const e of manifest.entries) {
    if (e.rel === '.') {
      if (e.type !== 'dir') throw new Error('Invalid snapshot manifest');
      continue;
    }
    const parent = e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/')) : '.';
    if (!dirKeys.has(`${e.src}:${parent}`)) throw new Error('Invalid snapshot manifest');
  }
  const t = manifest.totals;
  if (t.files !== files || t.dirs !== dirs || t.symlinks !== symlinks ||
      t.bytes !== bytes || t.copiedBytes + t.linkedBytes !== bytes ||
      (t.copiedFiles != null && t.linkedFiles != null &&
        t.copiedFiles + t.linkedFiles !== files)) {
    throw new Error('Invalid snapshot manifest');
  }
  return manifest;
}
/* The data/ tree itself must be a real folder inside the snapshot: a
   symlinked data/ would make verify hash, and restore copy, files
   outside the snapshot while reporting integrity OK. */
async function guardedDataRoot(snapDir) {
  const dataRoot = path.join(snapDir, 'data');
  const st = await fsp.lstat(dataRoot).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory() ||
      (await fsp.realpath(dataRoot)) !== dataRoot) {
    throw new Error('Snapshot data folder is a symbolic link or missing; refusing to follow it.');
  }
  return dataRoot;
}
async function assertInsideDataRoot(dataRoot, file) {
  const real = await fsp.realpath(file);
  if (!core.isInside(dataRoot, real)) {
    throw new Error(`Snapshot entry escapes the snapshot folder: ${file}`);
  }
  return real;
}
/* The snapshots folder and each snapshot folder must really live inside
   the chosen destination: a symlinked 'snapshots' component would
   otherwise redirect verify/restore/delete outside it. */
async function guardedSnapshotsDir(dest) {
  if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.includes('\u0000')) {
    throw new Error('Destination must be an absolute path.');
  }
  const realDest = await canonicalPath(dest);
  if (realDest === path.parse(realDest).root) {
    throw new Error('Destination cannot be the filesystem root.');
  }
  if (isPseudoPath(realDest)) throw new Error('Destination resolves inside /proc, /sys or /dev.');
  const dir = path.join(realDest, 'snapshots');
  const st = await fsp.lstat(dir).catch(() => null);
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('The snapshots folder is a symbolic link or not a folder; refusing to follow it.');
    }
    if ((await fsp.realpath(dir)) !== dir) {
      throw new Error('The snapshots folder resolves outside the destination; refusing to follow it.');
    }
  }
  return { realDest, dir };
}
async function guardedSnapDir(dest, id) {
  if (!core.isValidSnapshotId(id)) throw new Error('Invalid snapshot id.');
  const { dir } = await guardedSnapshotsDir(dest);
  const snapDir = path.join(dir, id);
  const st = await fsp.lstat(snapDir).catch(() => null);
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    throw new Error('Snapshot folder is a symbolic link or not a folder; refusing to follow it.');
  }
  if (st && (await fsp.realpath(snapDir)) !== snapDir) {
    throw new Error('Snapshot folder resolves outside the destination; refusing to follow it.');
  }
  return snapDir;
}
async function listSnapshots(dest) {
  const { dir } = await guardedSnapshotsDir(dest);
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!core.isValidSnapshotId(name)) continue;
    const snapDir = path.join(dir, name);
    try {
      const st = await fsp.lstat(snapDir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const manifest = await readManifest(snapDir);
      if (manifest.id !== name) continue;
      const dataStat = await fsp.lstat(path.join(snapDir, 'data')).catch(() => null);
      if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) continue;
      out.push({ ...manifest, dir: snapDir });
    } catch { /* incomplete or foreign folder: not listed as a snapshot */ }
  }
  return out.sort((a, b) => String(b.id).localeCompare(String(a.id)));
}
async function latestMatching(dest, sources) {
  const all = await listSnapshots(dest);
  const key = JSON.stringify(sources);
  return all.find(s => JSON.stringify(s.sources) === key) || null;
}
async function freeBytes(dest) {
  let probe = dest;
  for (;;) {
    try {
      const st = await fsp.statfs(probe);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
  }
}
async function fsInfo(target) {
  let magicType = 'unknown';
  try {
    let probe = target;
    for (;;) {
      try { magicType = core.fsTypeFromMagic((await fsp.statfs(probe)).type); break; }
      catch {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  } catch {}
  let mounts = null;
  try { mounts = core.fsTypeFromMounts(await fsp.readFile('/proc/mounts', 'utf8'), target); } catch {}
  return { path: target, type: (mounts && mounts.type) || magicType, mount: mounts ? mounts.mount : null };
}

/* Dry-run: scan + hash everything, compare with the previous snapshot,
   and report exactly what creation would copy versus hardlink. */
async function previewSnapshot({ sources, dest, excludes = [], rustBin = null, signal = null, onProgress = null }) {
  const cleanExcludes = core.normalizeExcludes(excludes);
  const compiledExcludes = cleanExcludes.map(core.compileExclude);
  const lexical = validatePaths(sources, dest);
  for (const s of lexical.sources) {
    const st = await fsp.lstat(s).catch(() => null);
    if (st && st.isSymbolicLink()) {
      throw new Error(`Source is a symbolic link and will not be followed: ${s}`);
    }
  }
  const clean = {
    sources: await Promise.all(lexical.sources.map(canonicalPath)),
    dest: await canonicalPath(lexical.dest),
  };
  if (clean.dest === path.parse(clean.dest).root || isPseudoPath(clean.dest)) {
    throw new Error('Destination resolves to a system location SnapshotForge will not write to.');
  }
  for (const s of clean.sources) {
    if (isPseudoPath(s)) throw new Error(`Source resolves inside /proc, /sys or /dev: ${s}`);
    if (core.isInside(s, clean.dest)) throw new Error('Destination must not be inside a source folder.');
    if (core.isInside(clean.dest, s)) throw new Error('A source folder must not be inside the destination.');
  }
  if (new Set(clean.sources).size !== clean.sources.length) {
    throw new Error('Source folders resolve to the same folder through symbolic links.');
  }
  for (let i = 0; i < clean.sources.length; i++) {
    for (let j = 0; j < clean.sources.length; j++) {
      if (i !== j && core.isInside(clean.sources[i], clean.sources[j])) {
        throw new Error('Source folders must not contain one another.');
      }
    }
  }
  const allEntries = [];
  const skipped = [];
  const excluded = [];
  for (let i = 0; i < clean.sources.length; i++) {
    const r = await scanSource(clean.sources[i], i, signal, compiledExcludes);
    allEntries.push(...r.entries);
    skipped.push(...r.skipped.map(s => ({ ...s, src: i })));
    excluded.push(...r.excluded.map(s => ({ ...s, src: i })));
  }
  if (allEntries.length > 2000000 ||
      allEntries.some(e => e.rel.length > 4096)) {
    throw new Error('Source tree is too large or too deeply nested for one snapshot (2,000,000 entries, 4096-character paths). Split it into smaller source folders.');
  }
  const files = allEntries.filter(e => e.type === 'file');
  const absFiles = files.map(e => path.join(clean.sources[e.src], e.rel));
  const { hashes, engine } = await hashFiles(absFiles, { rustBin, signal, onProgress });
  files.forEach((e, i) => { e.sha256 = hashes.get(absFiles[i]); });
  const prev = await latestMatching(clean.dest, clean.sources);
  const prevMap = new Map();
  if (prev) for (const e of prev.entries) if (e.type === 'file') prevMap.set(core.entryKey(e), e);
  let copiedBytes = 0, linkedBytes = 0, copiedFiles = 0, linkedFiles = 0;
  for (const e of files) {
    const old = prevMap.get(core.entryKey(e));
    if (old && old.sha256 === e.sha256 && old.size === e.size &&
        old.mode === e.mode && old.mtimeMs === e.mtimeMs) {
      e.action = 'link'; linkedBytes += e.size; linkedFiles++;
    } else {
      e.action = 'copy'; copiedBytes += e.size; copiedFiles++;
    }
  }
  const totals = {
    files: files.length,
    dirs: allEntries.filter(e => e.type === 'dir').length,
    symlinks: allEntries.filter(e => e.type === 'symlink').length,
    bytes: files.reduce((a, e) => a + e.size, 0),
    copiedBytes, linkedBytes, copiedFiles, linkedFiles,
    skipped: skipped.length,
    excluded: excluded.length,
  };
  const free = await freeBytes(clean.dest);
  return {
    sources: clean.sources, dest: clean.dest, entries: allEntries, skipped,
    excludes: cleanExcludes, excludedSamples: excluded.slice(0, 100),
    totals, previousId: prev ? prev.id : null, previousDir: prev ? prev.dir : null,
    hashEngine: engine, freeBytes: free,
    enoughSpace: free === null ? null
      : free >= copiedBytes + 16 * 1024 * 1024 + allEntries.length * 4096,
    destExists: fs.existsSync(clean.dest),
    fs: await fsInfo(clean.dest),
  };
}

/* Exclusive copy with ownership proof. The destination is created
   with 'wx' and its dev+inode recorded from the open handle; after
   writing, the path must still be that exact inode or the copy is
   refused as changed-under-us. A partial file is removed ONLY when
   the path still names our inode — exclusive creation alone does
   not prove ownership at cleanup time, because another file can be
   renamed over the path mid-copy (no-hardlink filesystems are
   exactly where this path runs), and removing by name would then
   delete someone else's file while reporting our copy. */
async function exclusiveCopy(srcFile, dstFile, signal) {
  const hash = crypto.createHash('sha256');
  const inHandle = await openRegularFile(srcFile);
  let outHandle = null, identity = null, bytes = 0;
  const ownedAtPath = async () => {
    if (!identity) return false;
    const st = await fsp.lstat(dstFile).catch(() => null);
    return !!st && st.dev === identity.dev && st.ino === identity.ino;
  };
  try {
    outHandle = await fsp.open(dstFile, 'wx');
    const st = await outHandle.stat();
    identity = { dev: st.dev, ino: st.ino };
    const input = inHandle.createReadStream({ highWaterMark: 1024 * 1024 });
    for await (const chunk of input) {
      checkCancel(signal);
      hash.update(chunk);
      let off = 0;
      while (off < chunk.length) {
        const { bytesWritten } = await outHandle.write(chunk, off);
        if (!bytesWritten) throw new Error(`Write made no progress: ${dstFile}`);
        off += bytesWritten;
      }
      bytes += chunk.length;
    }
    await outHandle.sync();
    const finalStat = await outHandle.stat();
    await outHandle.close(); outHandle = null;
    await inHandle.close().catch(() => {});
    const atPath = await fsp.lstat(dstFile).catch(() => null);
    if (!atPath || atPath.dev !== identity.dev || atPath.ino !== identity.ino ||
        atPath.size !== finalStat.size || finalStat.size !== bytes) {
      const e = new Error(`Destination changed while it was being written: ${dstFile}. ` +
        'The file now there was not touched.');
      e.code = 'OWNERSHIP_LOST';
      throw e;
    }
    return { identity, bytes, sha256: hash.digest('hex') };
  } catch (e) {
    if (outHandle) await outHandle.close().catch(() => {});
    await inHandle.close().catch(() => {});
    if (identity && e.code !== 'OWNERSHIP_LOST' && await ownedAtPath()) {
      const cleaned = await fsp.rm(dstFile, { force: true })
        .then(() => true).catch(() => false);
      if (!cleaned) {
        throw new Error(`${e.message} (Also, the partial file ${dstFile} ` +
          'could not be removed; delete it manually.)');
      }
    }
    throw e;
  }
}
async function copyVerified(srcFile, dstFile, expectedHash, signal) {
  const copied = await exclusiveCopy(srcFile, dstFile, signal);
  if (copied.sha256 !== expectedHash) {
    const st = await fsp.lstat(dstFile).catch(() => null);
    if (st && st.dev === copied.identity.dev && st.ino === copied.identity.ino) {
      await fsp.rm(dstFile, { force: true }).catch(() => {});
    }
    throw new Error(`File changed while it was being snapshotted: ${srcFile}. Run the preview again.`);
  }
  return copied;
}
/* Restore copy that never leaves a partial file at the final path: copy
   to a temp name in the same folder, verify, then hardlink-publish
   (link fails if the destination appeared meanwhile, so an existing
   file is still never overwritten). Any failure removes the temp. */
async function copyVerifiedAtomic(srcFile, dstFile, expectedHash, signal) {
  const tmp = path.join(path.dirname(dstFile),
    `.sf-restore-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let published;
  try {
    await copyVerified(srcFile, tmp, expectedHash, signal);
    try { await fsp.link(tmp, dstFile); published = true; }
    catch (e) {
      if (e.code === 'EEXIST') published = false;
      else if (e.code !== 'EPERM' && e.code !== 'EXDEV' && e.code !== 'ENOTSUP') throw e;
      else {
        /* No-hardlink filesystem (FAT/exFAT, some network mounts): never
           rename() over the destination — a file created between a check
           and the rename would be silently overwritten. Copy again with
           exclusive create ('wx' inside copyVerified): if the destination
           appeared meanwhile the open fails EEXIST and nothing is touched.
           Ownership is proven by dev+inode (see exclusiveCopy): a file
           renamed over the destination mid-copy is never removed by
           name and never reported as our restored copy. */
        if (await fsp.lstat(dstFile).catch(() => null)) published = false;
        else {
          try {
            await copyVerified(srcFile, dstFile, expectedHash, signal);
            published = true;
          } catch (e2) {
            // EEXIST: destination appeared, untouched. OWNERSHIP_LOST:
            // another file now sits at the destination, also untouched
            // — both are the honest "skipped existing" outcome, and
            // exclusiveCopy already removed only its own partial.
            if (e2.code === 'EEXIST' || e2.code === 'OWNERSHIP_LOST') published = false;
            else throw e2;
          }
        }
      }
    }
  } catch (e) {
    const cleaned = await fsp.rm(tmp, { force: true })
      .then(() => true).catch(() => false);
    if (!cleaned) {
      throw new Error(`${e.message} (Also, the temporary restore file ${tmp} ` +
        'could not be removed; delete it manually.)');
    }
    throw e;
  }
  const cleaned = await fsp.rm(tmp, { force: true })
    .then(() => true).catch(() => false);
  if (!cleaned) {
    throw new Error(`Restore copy was handled, but the temporary file ${tmp} ` +
      'could not be removed; delete it manually.');
  }
  return published;
}


/* Repository lock: the GUI is single-instance, but a headless scheduled
   run can race the GUI (or another schedule) on the same destination.
   Mutating jobs (create, delete, archive import) hold this lock file;
   a second mutating job fails loudly instead of interleaving writes.
   A lock left by a dead process (or older than six hours) is reclaimed. */
async function acquireRepoLock(dest) {
  const lockPath = path.join(dest, '.sf-lock');
  const token = crypto.randomBytes(12).toString('hex');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const handle = await fsp.open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify(
          { pid: process.pid, token, at: new Date().toISOString() }));
        await handle.sync();
      } finally { await handle.close(); }
      return async () => {
        try {
          const cur = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
          if (cur.token === token) await fsp.rm(lockPath, { force: true });
        } catch { /* already reclaimed or removed */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const cur = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
        const age = Date.now() - new Date(cur.at).getTime();
        let alive = false;
        if (Number.isInteger(cur.pid) && cur.pid > 0) {
          try { process.kill(cur.pid, 0); alive = true; }
          catch (err) { alive = err.code === 'EPERM'; }
        }
        stale = !alive || !(age >= 0) || age > 6 * 3600 * 1000;
      } catch { stale = true; }
      if (!stale) {
        throw new Error('Another SnapshotForge job is already writing to this ' +
          'destination (for example a scheduled run). Wait for it to finish, then retry.');
      }
      await fsp.rm(lockPath, { force: true }).catch(() => {});
    }
  }
  throw new Error('Could not lock the snapshot destination; another job may be starting. Retry in a moment.');
}

/* The numbers in the create confirmation come from the preview plan.
   Before anything is written, prove the plan is still exact: every
   source entry unchanged since the preview (inode + ctime catch even
   a same-size edit with its mtime restored, and a changed folder
   ctime catches files added or removed since the preview), and the
   previous snapshot the hardlink counts rely on still present with
   every file to be linked. Otherwise refuse and ask for a fresh
   preview instead of silently snapshotting stale content or copying
   far more than the dialog promised. */
async function assertPreviewFresh(preview, prevManifest, signal) {
  const { sources, entries } = preview;
  const stale = what => new Error(
    `The source changed since the preview: ${what}. Nothing was written. Run the preview again.`);
  let copiedFiles = 0, linkedFiles = 0;
  for (const e of entries) {
    checkCancel(signal);
    const abs = e.rel === '.' ? sources[e.src] : path.join(sources[e.src], e.rel);
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st) throw stale(abs);
    const typeOk = e.type === 'dir' ? st.isDirectory() && !st.isSymbolicLink()
      : e.type === 'file' ? st.isFile() && !st.isSymbolicLink()
      : st.isSymbolicLink();
    if (!typeOk) throw stale(abs);
    if (e.ino != null && st.ino !== e.ino) throw stale(abs);
    if (e.ctimeMs != null && st.ctimeMs !== e.ctimeMs) throw stale(abs);
    if (e.type !== 'symlink' &&
        ((st.mode & 0o7777) !== e.mode || st.mtimeMs !== e.mtimeMs)) throw stale(abs);
    if (e.type === 'file') {
      if (st.size !== e.size) throw stale(abs);
      if (e.action === 'link') linkedFiles++; else copiedFiles++;
    }
    if (e.type === 'symlink' && (await fsp.readlink(abs)) !== e.linkTarget) {
      throw stale(abs);
    }
  }
  if (preview.totals &&
      (preview.totals.copiedFiles !== copiedFiles ||
       preview.totals.linkedFiles !== linkedFiles)) {
    throw stale('the copy/hardlink counts');
  }
  if (linkedFiles) {
    if (!prevManifest || !preview.previousDir) {
      throw stale('the previous snapshot used for hardlinks is no longer available');
    }
    const prevData = await guardedDataRoot(preview.previousDir);
    const prevMap = new Map(prevManifest.entries.map(e => [core.entryKey(e), e]));
    for (const e of entries) {
      if (e.type !== 'file' || e.action !== 'link') continue;
      checkCancel(signal);
      const old = prevMap.get(core.entryKey(e));
      const prevFile = snapshotDataPath(preview.previousDir, prevManifest, e);
      const pst = await fsp.lstat(prevFile).catch(() => null);
      if (!old || old.sha256 !== e.sha256 || !pst || pst.isSymbolicLink() ||
          !pst.isFile() || pst.size !== e.size) {
        throw stale(`the previous snapshot file for ${e.rel} is missing or changed`);
      }
      await assertInsideDataRoot(prevData, prevFile);
    }
  }
}

async function createSnapshot(preview, { label, notes, signal = null, onProgress = null } = {}) {
  const { sources, dest, entries } = preview;
  if (preview.enoughSpace === false) {
    throw new Error(`Not enough free space at the destination: need about ` +
      `${core.formatBytes(preview.totals.copiedBytes)} plus margin, ` +
      `only ${core.formatBytes(preview.freeBytes)} available. Nothing was written.`);
  }
  const id = core.snapshotId(new Date(), crypto.randomBytes(3).toString('hex'));
  const snapshotsDir = path.join(dest, 'snapshots');
  const partialDir = path.join(dest, `.partial-${id}`);
  const finalDir = path.join(snapshotsDir, id);
  // Re-validate at execute time and guard BEFORE any mkdir: creating
  // snapshots/ first would write through a swapped-in symlink before
  // the guard could refuse it.
  validatePaths(sources, dest);
  if ((await canonicalPath(dest)) !== dest) {
    throw new Error('Destination changed since the preview. Run the preview again.');
  }
  for (const s of sources) {
    const st = await fsp.lstat(s).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory() ||
        (await canonicalPath(s)) !== s) {
      throw new Error(`Source changed since the preview: ${s}. Run the preview again.`);
    }
  }
  const freeNow = await freeBytes(dest);
  if (freeNow !== null &&
      freeNow < preview.totals.copiedBytes + 16 * 1024 * 1024 + entries.length * 4096) {
    throw new Error('Not enough free space at the destination any more. ' +
      'Free space or prune old snapshots, then run the preview again. Nothing was written.');
  }
  const destStat0 = await fsp.lstat(dest).catch(() => null);
  if (destStat0 && (destStat0.isSymbolicLink() || !destStat0.isDirectory())) {
    throw new Error('Destination is a symbolic link or not a folder; refusing to write through it.');
  }
  await guardedSnapshotsDir(dest);
  let prevManifest = null;
  if (preview.previousId) {
    prevManifest = preview.previousDir
      ? await readManifest(preview.previousDir).catch(() => null) : null;
    if (!prevManifest || prevManifest.id !== preview.previousId) {
      throw new Error('The previous snapshot used for hardlinks is no longer ' +
        'available. Nothing was written. Run the preview again.');
    }
  }
  await assertPreviewFresh(preview, prevManifest, signal);
  await fsp.mkdir(snapshotsDir, { recursive: true });
  await guardedSnapshotsDir(dest);
  const destStat = await fsp.lstat(dest);
  if (destStat.isSymbolicLink()) throw new Error('Destination is a symbolic link; refusing to write through it.');
  try { await fsp.access(dest, fs.constants.W_OK); }
  catch { throw new Error(`Destination is not writable: ${dest}`); }
  const releaseLock = await acquireRepoLock(dest);
  try {
  await fsp.mkdir(partialDir, { recursive: false });
  const prevMap = new Map();
  if (prevManifest) for (const e of prevManifest.entries) prevMap.set(core.entryKey(e), e);
  let copiedBytes = 0, linkedBytes = 0, copiedFiles = 0, linkedFiles = 0, linkFallbacks = 0;
  const totalFiles = entries.filter(e => e.type === 'file').length;
  let doneFiles = 0;
  try {
    // Directories first (parents before children by path depth).
    const dirs = entries.filter(e => e.type === 'dir')
      .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
    for (const e of dirs) {
      checkCancel(signal);
      await fsp.mkdir(path.join(partialDir, 'data', sourceDirName(e.src, sources[e.src]),
        e.rel === '.' ? '' : e.rel), { recursive: true });
    }
    for (const e of entries) {
      checkCancel(signal);
      const target = path.join(partialDir, 'data', sourceDirName(e.src, sources[e.src]),
        e.rel === '.' ? '' : e.rel);
      if (e.type === 'symlink') {
        const srcLink = path.join(sources[e.src], e.rel);
        const lst = await fsp.lstat(srcLink).catch(() => null);
        if (!lst || !lst.isSymbolicLink() ||
            (e.ino != null && lst.ino !== e.ino) ||
            (await fsp.readlink(srcLink).catch(() => null)) !== e.linkTarget) {
          throw new Error(`Symbolic link changed since the preview: ${srcLink}. Run the preview again.`);
        }
        await fsp.symlink(e.linkTarget, target);
      } else if (e.type === 'file') {
        const srcFile = path.join(sources[e.src], e.rel);
        const st = await fsp.lstat(srcFile);
        if (st.isSymbolicLink() || !st.isFile() || st.size !== e.size ||
            (e.ino != null && st.ino !== e.ino) ||
            (e.ctimeMs != null && st.ctimeMs !== e.ctimeMs) ||
            st.mtimeMs !== e.mtimeMs || (st.mode & 0o7777) !== e.mode) {
          throw new Error(`File changed since the preview: ${srcFile}. Run the preview again.`);
        }
        let linked = false;
        if (e.action === 'link' && prevManifest) {
          const prevFile = snapshotDataPath(preview.previousDir, prevManifest, e);
          try {
            const pst = await fsp.lstat(prevFile);
            const prevData = await guardedDataRoot(preview.previousDir);
            await assertInsideDataRoot(prevData, prevFile);
            if (pst.isFile() && !pst.isSymbolicLink() && pst.size === e.size) {
              await fsp.link(prevFile, target);
              linked = true;
            } else {
              throw new Error(`Previous snapshot file for ${e.rel} is no longer ` +
                'available. Nothing was published. Run the preview again.');
            }
          } catch (err) {
            if (err.code === 'ENOSPC') throw err;
            // A vanished previous file means the confirmed copy/hardlink
            // numbers are stale: refuse instead of silently copying.
            // Only a filesystem that cannot hardlink falls back.
            if (!['EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(err.code)) {
              throw new Error(`Previous snapshot file for ${e.rel} is no longer ` +
                'available. Nothing was published. Run the preview again.');
            }
            linkFallbacks++;
          }
        }
        if (linked) { linkedBytes += e.size; linkedFiles++; }
        else {
          await copyVerified(srcFile, target, e.sha256, signal);
          copiedBytes += e.size; copiedFiles++;
          // Only a copied file gets metadata applied: chmod/utimes on a
          // hardlink would mutate the previous snapshot's shared inode.
          // Setuid/setgid bits are never preserved.
          /* Stored copy keeps owner-read so verify can always read it;
             the manifest keeps the true mode and restore applies that. */
          await fsp.chmod(target, (e.mode & ~0o6000) | 0o400).catch(() => {});
          const when = new Date(e.mtimeMs);
          await fsp.utimes(target, when, when).catch(() => {});
        }
        doneFiles++;
        if (onProgress) onProgress(doneFiles, totalFiles, e.rel);
      }
    }
    // Directory metadata last so child writes do not disturb mtimes.
    for (const e of [...dirs].reverse()) {
      const target = path.join(partialDir, 'data', sourceDirName(e.src, sources[e.src]),
        e.rel === '.' ? '' : e.rel);
      /* Stored folders keep owner rwx so verify/restore/delete can
         always traverse and remove them; restore applies true mode. */
      await fsp.chmod(target, (e.mode & ~0o6000) | 0o700).catch(() => {});
      const when = new Date(e.mtimeMs);
      await fsp.utimes(target, when, when).catch(() => {});
    }
    const manifest = {
      version: 1, id,
      label: core.cleanLabel(label),
      notes: core.cleanNotes(notes),
      createdAt: new Date().toISOString(),
      sources, previousId: preview.previousId,
      excludes: preview.excludes || [],
      unencrypted: true,
      fsType: preview.fs ? preview.fs.type : 'unknown',
      totals: { ...preview.totals, copiedBytes, linkedBytes, copiedFiles, linkedFiles, linkFallbacks },
      entries: entries.map(({ action, ino, ctimeMs, ...rest }) => rest),
    };
    const manifestPath = path.join(partialDir, 'manifest.json');
    const handle = await fsp.open(manifestPath, 'wx');
    try { await handle.writeFile(JSON.stringify(manifest, null, 1)); await handle.sync(); }
    finally { await handle.close(); }
    checkCancel(signal);
    await fsp.rename(partialDir, finalDir); // atomic publish on the same filesystem
    return { ...manifest, dir: finalDir };
  } catch (e) {
    const cleaned = await fsp.rm(partialDir, { recursive: true, force: true })
      .then(() => true).catch(() => false);
    if (!cleaned) {
      throw new Error(`${e.message} (Also, the partial folder ${partialDir} ` +
        'could not be removed; delete it manually. No snapshot was published.)');
    }
    if (e && e.code === 'ENOSPC') {
      throw new Error('The destination disk filled up during the snapshot. ' +
        'The partial snapshot was removed; no snapshot was published.');
    }
    throw e;
  }
  } finally { await releaseLock(); }
}

async function verifySnapshot(dest, id, { rustBin = null, signal = null, onProgress = null } = {}) {
  const snapDir = await guardedSnapDir(dest, id);
  const manifest = await readManifest(snapDir);
  if (manifest.id !== id) throw new Error('Snapshot manifest id does not match its folder.');
  const dataRoot = await guardedDataRoot(snapDir);
  const problems = [];
  const expected = new Set();
  const files = manifest.entries.filter(e => e.type === 'file');
  const present = [];
  for (const e of manifest.entries) {
    if (!core.isSafeRelPath(e.rel) && e.rel !== '.') {
      problems.push({ rel: e.rel, problem: 'Unsafe path in manifest' });
      continue;
    }
    const target = snapshotDataPath(snapDir, manifest, e);
    expected.add(path.resolve(target));
    let st;
    try { st = await fsp.lstat(target); }
    catch { problems.push({ rel: e.rel, problem: 'Missing' }); continue; }
    if (e.type === 'file') {
      if (!st.isFile() || st.isSymbolicLink()) problems.push({ rel: e.rel, problem: 'Replaced by a non-file' });
      else if (st.size !== e.size) problems.push({ rel: e.rel, problem: 'Size changed' });
      else if (!core.isInside(dataRoot, await fsp.realpath(target).catch(() => ''))) {
        problems.push({ rel: e.rel, problem: 'Escapes the snapshot folder through a symbolic link' });
      } else present.push({ entry: e, target });
    } else if (e.type === 'symlink') {
      if (!st.isSymbolicLink()) problems.push({ rel: e.rel, problem: 'Symlink replaced' });
      else if ((await fsp.readlink(target)) !== e.linkTarget) {
        problems.push({ rel: e.rel, problem: 'Symlink target changed' });
      }
    } else if (e.type === 'dir' && !st.isDirectory()) {
      problems.push({ rel: e.rel, problem: 'Directory replaced' });
    }
  }
  let hashes = new Map(), engine = 'JavaScript fallback';
  try {
    ({ hashes, engine } = await hashFiles(present.map(p => p.target),
      { rustBin, signal, onProgress }));
  } catch (e) {
    if (e && e.code === 'CANCELLED') throw e;
    // One unreadable/vanished file is an integrity problem to report,
    // not a reason to abort the whole verification.
    for (const p of present) {
      try { hashes.set(p.target, await hashFile(p.target, signal)); }
      catch (err) {
        if (err && err.code === 'CANCELLED') throw err;
        problems.push({ rel: p.entry.rel, problem: `Unreadable: ${err.message}` });
      }
    }
  }
  for (const p of present) {
    const got = hashes.get(p.target);
    if (got && got !== p.entry.sha256) {
      problems.push({ rel: p.entry.rel, problem: 'Content changed (SHA-256 mismatch)' });
    }
  }
  // Extra files inside data/ that the manifest does not know about.
  const stack = [dataRoot];
  let extra = 0;
  while (stack.length) {
    const dir = stack.pop();
    let names = [];
    try { names = await fsp.readdir(dir); } catch { continue; }
    for (const name of names) {
      const full = path.join(dir, name);
      const st = await fsp.lstat(full).catch(() => null);
      if (!st) continue;
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!expected.has(path.resolve(full))) {
          extra++;
          if (problems.length < 200) {
            problems.push({ rel: path.relative(dataRoot, full), problem: 'Unexpected extra folder' });
          }
        }
        stack.push(full);
      } else if (!expected.has(path.resolve(full))) {
        extra++;
        if (problems.length < 200) {
          problems.push({ rel: path.relative(dataRoot, full), problem: 'Unexpected extra file' });
        }
      }
    }
  }
  const nonExtra = problems.filter(p => !p.problem.startsWith('Unexpected extra')).length;
  return {
    id, ok: problems.length === 0 && extra === 0, problems: problems.slice(0, 200),
    problemCount: nonExtra + extra, checkedFiles: files.length, hashEngine: engine,
  };
}


/* File search across every snapshot at a destination: substring match
   (case-insensitive) on the stored relative path. Exact total count,
   capped result list so a broad query cannot flood the UI. */
async function searchSnapshots(dest, query, { limit = 500 } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(query)) {
    throw new Error('Enter a search text of 1 to 200 characters.');
  }
  const cap = Math.min(500, Math.max(1, Math.floor(Number(limit) || 500)));
  const needle = query.trim().toLowerCase();
  const all = await listSnapshots(dest);
  const results = [];
  let total = 0;
  for (const snap of all) {
    for (const e of snap.entries) {
      if (e.rel === '.') continue;
      if (!e.rel.toLowerCase().includes(needle)) continue;
      total++;
      if (results.length < cap) {
        results.push({
          snapshotId: snap.id, label: snap.label, createdAt: snap.createdAt,
          src: e.src, rel: e.rel, type: e.type, size: e.size || 0,
          key: core.entryKey(e),
        });
      }
    }
  }
  return { query: query.trim(), results, total, truncated: total > results.length,
    snapshotsSearched: all.length };
}

/* Selective restore: expand chosen entry keys ("src:rel") to the exact
   entry set to restore. Choosing a folder includes its whole subtree;
   ancestor folders are always included so paths can be recreated.
   Unknown keys are refused, never silently dropped. */
function expandSelection(manifest, selection) {
  if (!Array.isArray(selection) || !selection.length) {
    throw new Error('Select at least one file or folder to restore.');
  }
  if (selection.length > 10000) throw new Error('Select at most 10,000 entries at a time.');
  const byKey = new Map(manifest.entries.map(e => [core.entryKey(e), e]));
  const chosen = new Set();
  for (const raw of selection) {
    if (typeof raw !== 'string' || raw.length > 4100) {
      throw new Error('Invalid restore selection.');
    }
    const entry = byKey.get(raw);
    if (!entry) throw new Error(`Selected entry is not in this snapshot: ${raw.slice(0, 120)}`);
    chosen.add(raw);
    if (entry.type === 'dir' && entry.rel !== '.') {
      for (const e of manifest.entries) {
        if (e.src === entry.src && e.rel.startsWith(entry.rel + '/')) {
          chosen.add(core.entryKey(e));
        }
      }
    }
    // Ancestor folders (including the source root ".").
    let rel = entry.rel;
    for (;;) {
      const parent = rel === '.' ? null
        : rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.';
      if (parent === null) break;
      chosen.add(`${entry.src}:${parent}`);
      rel = parent;
    }
  }
  return manifest.entries.filter(e => chosen.has(core.entryKey(e)));
}

/* A snapshot whose stored entries are missing or replaced is damaged:
   restore must refuse before counting or writing anything, never
   report success for entries that are not there (a missing symlink
   or folder was previously recreated from the manifest alone and
   counted as restored). Only the entries in scope are checked, so an
   intact selective restore from a damaged snapshot still works. */
async function assertSnapshotEntriesPresent(snapDir, manifest, entries) {
  const missing = [];
  for (const e of entries) {
    const stored = snapshotDataPath(snapDir, manifest, e);
    const st = await fsp.lstat(stored).catch(() => null);
    const ok = st && (e.type === 'dir'
      ? st.isDirectory() && !st.isSymbolicLink()
      : e.type === 'file'
        ? st.isFile() && !st.isSymbolicLink() && st.size === e.size
        : st.isSymbolicLink() &&
          (await fsp.readlink(stored).catch(() => null)) === e.linkTarget);
    if (!ok) missing.push(e.rel);
  }
  if (missing.length) {
    throw new Error(`This snapshot is damaged: ${missing.length} stored ` +
      `entr(ies) are missing or replaced (${missing.slice(0, 10).join(', ')}` +
      `${missing.length > 10 ? ', and more' : ''}). Restore was refused and ` +
      'nothing was restored. Verify the snapshot to see the full damage.');
  }
}
async function readSnapshotManifest(dest, id) {
  const snapDir = await guardedSnapDir(dest, id);
  let manifest;
  try { manifest = await readManifest(snapDir); }
  catch (e) {
    if (e && e.code === 'ENOENT') {
      throw new Error(`Snapshot ${id} no longer exists at this destination. ` +
        'Refresh the snapshot list and try again.');
    }
    throw e;
  }
  if (manifest.id !== id) throw new Error('Snapshot manifest id does not match its folder.');
  return { snapDir, manifest };
}

async function restorePreview(dest, id, targetRoot, selection = null) {
  if (!core.isValidSnapshotId(id)) throw new Error('Invalid snapshot id.');
  if (typeof targetRoot !== 'string' || !path.isAbsolute(targetRoot)) {
    throw new Error('Restore location must be an absolute path.');
  }
  const target = await canonicalPath(targetRoot);
  const realDest = await canonicalPath(dest);
  if (target === path.parse(target).root) throw new Error('Restore location cannot be the filesystem root.');
  if (isPseudoPath(target)) throw new Error('Restore location cannot be inside /proc, /sys or /dev.');
  if (core.isInside(realDest, target) || core.isInside(target, realDest)) {
    throw new Error('Restore location must not overlap the snapshot destination.');
  }
  const { snapDir, manifest } = await readSnapshotManifest(dest, id);
  await guardedDataRoot(snapDir);
  const selectedEntries = selection ? expandSelection(manifest, selection) : null;
  await assertSnapshotEntriesPresent(snapDir, manifest,
    selectedEntries || manifest.entries);
  let restoreFiles = 0, restoreBytes = 0, conflicts = 0, refusedLinks = 0;
  const conflictSamples = [];
  const blocked = [];
  const isBlocked = (src, rel) => blocked.some(b => b.src === src &&
    (b.rel === '.' || rel === b.rel || rel.startsWith(b.rel + '/')));
  // Dirs first so blocked subtrees are known before counting files.
  const inScope = selectedEntries || manifest.entries;
  const ordered = [...inScope.filter(e => e.type === 'dir'),
    ...inScope.filter(e => e.type !== 'dir')];
  for (const e of ordered) {
    const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]),
      e.rel === '.' ? '' : e.rel);
    if (e.type === 'dir') {
      const st = await fsp.lstat(out).catch(() => null);
      if (st && (st.isSymbolicLink() || !st.isDirectory())) {
        blocked.push({ src: e.src, rel: e.rel });
        if (e.rel !== '.') {
          conflicts++;
          if (conflictSamples.length < 20) conflictSamples.push(e.rel);
        }
      }
      continue;
    }
    if (!core.isSafeRelPath(e.rel)) throw new Error(`Unsafe path in manifest: ${e.rel}`);
    if (e.type === 'symlink' && !core.symlinkStaysInside(
        path.join(target, sourceDirName(e.src, manifest.sources[e.src])), e.rel, e.linkTarget)) {
      refusedLinks++;
      continue;
    }
    if (e.type === 'file' || e.type === 'symlink') {
      if (isBlocked(e.src, e.rel) ||
          fs.existsSync(out) || await fsp.lstat(out).catch(() => null)) {
        conflicts++;
        if (conflictSamples.length < 20) conflictSamples.push(e.rel);
      } else if (e.type === 'file') { restoreFiles++; restoreBytes += e.size; }
    }
  }
  const free = await freeBytes(target);
  const neededBytes = restoreBytes + inScope.length * 4096 + 1024 * 1024;
  return { id, dest: realDest, target, manifest, selection: selection || null,
    selectedCount: selectedEntries ? selectedEntries.filter(e => e.rel !== '.').length : null,
    restoreFiles, restoreBytes, conflicts, conflictSamples, refusedLinks,
    freeBytes: free, neededBytes,
    enoughSpace: free === null ? null : free >= neededBytes };
}

async function restoreExecute(plan, { signal = null, onProgress = null } = {}) {
  const { dest, id, manifest } = plan;
  /* Re-check at execute time: links may have been swapped since preview. */
  const target = await canonicalPath(plan.target);
  if (isPseudoPath(target) || target === path.parse(target).root) {
    throw new Error('Restore location resolves to a system location; refusing to write there.');
  }
  if (target !== plan.target) {
    throw new Error('Restore location changed since the preview. Run the restore preview again.');
  }
  const realDest = await canonicalPath(dest);
  if (core.isInside(realDest, target) || core.isInside(target, realDest)) {
    throw new Error('Restore location must not overlap the snapshot destination.');
  }
  const { snapDir, manifest: freshManifest } = await readSnapshotManifest(dest, id);
  if (JSON.stringify(freshManifest.entries) !== JSON.stringify(manifest.entries) ||
      JSON.stringify(freshManifest.sources) !== JSON.stringify(manifest.sources)) {
    throw new Error('This snapshot changed since the restore preview. ' +
      'Nothing was restored. Run the restore preview again.');
  }
  const dataRoot = await guardedDataRoot(snapDir);
  for (const e of manifest.entries) {
    if (e.rel !== '.' && !core.isSafeRelPath(e.rel)) {
      throw new Error(`Unsafe path in manifest: ${e.rel}`);
    }
  }
  const inScope = plan.selection ? expandSelection(manifest, plan.selection)
    : manifest.entries;
  await assertSnapshotEntriesPresent(snapDir, manifest, inScope);
  let restored = 0, restoredBytes = 0, skippedExisting = 0, refusedLinks = 0;
  const blocked = [];
  const isBlocked = (src, rel) => blocked.some(b => b.src === src &&
    (b.rel === '.' || rel === b.rel || rel.startsWith(b.rel + '/')));
  const dirs = inScope.filter(e => e.type === 'dir')
    .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
  /* Folders that already existed at the target keep their own mode and
     mtime: the final metadata pass must only touch folders this restore
     created, never silently chmod/utimes the user's existing folders. */
  const preExistingDirs = new Set();
  /* Space precheck at execute time, before anything is written: count
     only files that would actually be copied (not existing conflicts),
     plus per-entry block allocation and margin. */
  {
    let needed = inScope.length * 4096 + 1024 * 1024;
    for (const e of inScope) {
      if (e.type !== 'file') continue;
      const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]), e.rel);
      if (!await fsp.lstat(out).catch(() => null)) needed += e.size;
    }
    const freeNow = await freeBytes(target);
    if (freeNow !== null && freeNow < needed) {
      throw new Error('Not enough free space at the restore location: need about ' +
        `${core.formatBytes(needed)}, only ${core.formatBytes(freeNow)} available. ` +
        'Nothing was restored. Free space, then run the restore preview again.');
    }
  }
  try {
  for (const e of dirs) {
    if (e.rel !== '.' && isBlocked(e.src, e.rel)) continue;
    checkCancel(signal);
    const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]),
      e.rel === '.' ? '' : e.rel);
    // Every existing ancestor below the target must be a real folder:
    // mkdir recursive would otherwise follow a planted symlink.
    let cursor = target;
    for (const part of path.relative(target, out).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      const ast = await fsp.lstat(cursor).catch(() => null);
      if (!ast) break;
      if (ast.isSymbolicLink()) {
        throw new Error(`Refusing to restore through a symbolic link: ${cursor}`);
      }
      if (!ast.isDirectory()) break;
    }
    const st = await fsp.lstat(out).catch(() => null);
    if (st && st.isSymbolicLink()) throw new Error(`Refusing to restore through a symbolic link: ${out}`);
    if (st && !st.isDirectory()) {
      // A file where a folder belongs blocks only that subtree; the
      // rest of the restore still proceeds and the skip is counted.
      blocked.push({ src: e.src, rel: e.rel });
      if (e.rel !== '.') skippedExisting++;
      continue;
    }
    if (st) preExistingDirs.add(out);
    await fsp.mkdir(out, { recursive: true });
  }
  const files = inScope.filter(e => e.type === 'file');
  let done = 0;
  for (const e of inScope) {
    checkCancel(signal);
    if (e.type === 'dir' || e.rel === '.') continue;
    if (isBlocked(e.src, e.rel)) { skippedExisting++; continue; }
    const base = path.join(target, sourceDirName(e.src, manifest.sources[e.src]));
    const out = path.join(base, e.rel);
    // Refuse if the base or any existing parent component is a symlink
    // escape (base included: a crafted manifest may lack root dirs in
    // older snapshots, and links can be planted after the preview).
    const baseStat = await fsp.lstat(base).catch(() => null);
    if (baseStat && baseStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink escape during restore: ${base}`);
    }
    if (baseStat && !baseStat.isDirectory()) { skippedExisting++; continue; }
    let cursor = base;
    for (const part of e.rel.split('/').slice(0, -1)) {
      cursor = path.join(cursor, part);
      const st = await fsp.lstat(cursor).catch(() => null);
      if (st && st.isSymbolicLink()) throw new Error(`Refusing symlink escape during restore: ${cursor}`);
      if (st && !st.isDirectory()) { cursor = null; break; }
    }
    if (!cursor) { skippedExisting++; continue; }
    await fsp.mkdir(path.dirname(out), { recursive: true });
    if (await fsp.lstat(out).catch(() => null)) { skippedExisting++; continue; }
    if (e.type === 'symlink') {
      if (!core.symlinkStaysInside(base, e.rel, e.linkTarget)) { refusedLinks++; continue; }
      await fsp.symlink(e.linkTarget, out);
      restored++;
    } else if (e.type === 'file') {
      const srcFile = snapshotDataPath(snapDir, manifest, e);
      const srcStat = await fsp.lstat(srcFile).catch(() => null);
      if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error(`Snapshot file is missing or replaced: ${e.rel}`);
      }
      await assertInsideDataRoot(dataRoot, srcFile);
      const published = await copyVerifiedAtomic(srcFile, out, e.sha256, signal);
      if (!published) { skippedExisting++; continue; }
      await fsp.chmod(out, e.mode & ~0o6000).catch(() => {});
      const when = new Date(e.mtimeMs);
      await fsp.utimes(out, when, when).catch(() => {});
      restored++; restoredBytes += e.size;
      done++;
      if (onProgress) onProgress(done, files.length, e.rel);
    }
  }
  for (const e of [...dirs].reverse()) {
    if (isBlocked(e.src, e.rel)) continue;
    const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]),
      e.rel === '.' ? '' : e.rel);
    if (preExistingDirs.has(out)) continue;
    const st = await fsp.lstat(out).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      await fsp.chmod(out, e.mode & ~0o6000).catch(() => {});
      const when = new Date(e.mtimeMs);
      await fsp.utimes(out, when, when).catch(() => {});
    }
  }
  } catch (e) {
    // Partial restore is reported as such, never as success: what was
    // already restored stays, nothing existing was overwritten.
    throw new Error(`Restore stopped after ${restored} item(s) restored ` +
      `(${skippedExisting} existing skipped). Already-restored files remain ` +
      `in place; nothing was overwritten. Cause: ${e.message}`);
  }
  return { restored, restoredBytes, skippedExisting, refusedLinks, target };
}

/* Cancellable recursive delete of one already-renamed snapshot
   folder. Entries are removed bottom-up, checking cancellation
   between entries and reporting progress; symlinks are unlinked,
   never followed. Returns the number of entries removed. */
async function deleteTreeCancellable(root, signal, onEntry) {
  let removed = 0;
  const dirs = [root];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    await fsp.chmod(dir, 0o700).catch(() => {});
    let names;
    try { names = await fsp.readdir(dir); }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    for (const name of names) {
      checkCancel(signal);
      const full = path.join(dir, name);
      const st = await fsp.lstat(full).catch(() => null);
      if (!st) continue;
      if (st.isDirectory() && !st.isSymbolicLink()) {
        dirs.push(full); stack.push(full);
      } else {
        await fsp.unlink(full);
        removed++;
        if (onEntry) onEntry(removed);
      }
    }
  }
  dirs.sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    checkCancel(signal);
    await fsp.rmdir(dir).catch(async e => {
      if (e.code === 'ENOENT') return;
      // A file appeared inside meanwhile: remove only known-empty
      // dirs, otherwise surface it instead of recursing blindly.
      throw e;
    });
    removed++;
    if (onEntry) onEntry(removed);
  }
  return removed;
}

async function deleteSnapshots(dest, ids, { signal = null, onProgress = null } = {}) {
  let releaseLock, snapshotsDir;
  try {
    const guarded = await guardedSnapshotsDir(dest);
    snapshotsDir = guarded.dir;
    const { realDest } = guarded;
    releaseLock = await fsp.lstat(realDest).catch(() => null)
      ? await acquireRepoLock(realDest) : async () => {};
  } catch (e) {
    // Keep the per-id results contract: a guarded/locked destination
    // fails every requested id loudly instead of throwing past the UI.
    return ids.map(id => ({ id, ok: false, error: e.message }));
  }
  try {
  const results = [];
  let doneEntries = 0;
  for (const id of ids) {
    if (signal && signal.cancelled) {
      results.push({ id, ok: false, cancelled: true,
        error: 'Not attempted: deletion was cancelled.' });
      continue;
    }
    if (!core.isValidSnapshotId(id)) { results.push({ id, ok: false, error: 'Invalid id' }); continue; }
    let deletingDir = null;
    try {
      const snapDir = await guardedSnapDir(dest, id);
      const st = await fsp.lstat(snapDir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('Refused: not a real snapshot folder');
      const manifest = await readManifest(snapDir); // only real snapshots
      if (manifest.id !== id) throw new Error('Refused: manifest id does not match its folder');
      /* Rename out of the snapshot namespace first: a cancelled or
         failed delete then leaves the remainder in a clearly named
         .deleting-* folder instead of a half-deleted snapshot that
         still lists (or fails) as if it were whole. Cancel is
         checked between entries, so the Cancel button is real. */
      deletingDir = path.join(snapshotsDir,
        `.deleting-${id}-${crypto.randomBytes(6).toString('hex')}`);
      await fsp.rename(snapDir, deletingDir);
      const total = Math.max(1, (manifest.entries ? manifest.entries.length : 0) + 2);
      const removed = await deleteTreeCancellable(deletingDir, signal,
        n => { if (onProgress) onProgress(Math.min(n, total), total, id); });
      doneEntries += removed;
      if (onProgress) onProgress(total, total, id);
      results.push({ id, ok: true, removedEntries: removed });
    } catch (e) {
      const cancelled = e && e.code === 'CANCELLED';
      results.push({ id, ok: false, cancelled: !!cancelled,
        error: deletingDir
          ? `${cancelled ? 'Deletion cancelled' : 'Deletion stopped'} partway; ` +
            `the remainder is preserved at ${deletingDir} and is no longer ` +
            'listed as a snapshot. Delete that folder manually to finish.'
          : e.message });
    }
  }
  return results;
  } finally { await releaseLock(); }
}

/* Actual disk usage of the repository, counting each inode once so
   hardlinked files are not double-counted. */
async function repoUsage(dest) {
  if (typeof dest !== 'string' || !path.isAbsolute(dest)) {
    throw new Error('Destination must be an absolute path.');
  }
  const realDest = await canonicalPath(dest);
  if (realDest === path.parse(realDest).root || isPseudoPath(realDest)) {
    throw new Error('Refusing to scan a system location as a snapshot repository.');
  }
  const seen = new Set();
  let bytes = 0, files = 0, links = 0, visited = 0;
  const stack = [realDest];
  let guard = 0;
  while (stack.length && guard++ < 2000000 && visited < 2000000) {
    const dir = stack.pop();
    let names;
    try { names = await fsp.readdir(dir); } catch { continue; }
    for (const name of names) {
      if (++visited >= 2000000) break;
      const full = path.join(dir, name);
      const st = await fsp.lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(full);
      else if (st.isFile()) {
        files++;
        const key = `${st.dev}:${st.ino}`;
        if (seen.has(key)) links++;
        else { seen.add(key); bytes += st.size; }
      }
    }
  }
  return { bytes, files, hardlinkDuplicates: links };
}

/* ---- Optional encrypted archive (.sfvault) ----
   A snapshot can be exported as one password-encrypted archive file and
   imported back into a repository later (another disk, another machine).
   Format: magic line, JSON header line (scrypt salt + AES-256-GCM iv),
   then the encrypted manifest + file contents, then the GCM tag.
   The password is never stored. Export re-decrypts and hash-verifies the
   archive before publishing it; import publishes nothing until the GCM
   tag, every file hash, and the manifest structure all verify, and any
   failure removes the partial folder. Snapshots themselves stay
   unencrypted; only this archive is encrypted. */
const VAULT_MAGIC = 'SFVAULT1';
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
function checkPassword(password, forExport) {
  if (typeof password !== 'string' || password.includes('\u0000') ||
      password.length > 1024 || (forExport ? password.length < 8 : !password.length)) {
    throw new Error(forExport
      ? 'Choose an archive password of at least 8 characters (12 or more is strongly recommended). It cannot be recovered if forgotten.'
      : 'Enter the archive password.');
  }
}
function deriveKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, SCRYPT, (e, key) => e ? reject(e) : resolve(key));
  });
}
async function writeAll(stream, buf) {
  if (stream.destroyed && stream.errored) throw stream.errored;
  if (!stream.write(buf)) {
    await new Promise((resolve, reject) => {
      stream.once('drain', resolve); stream.once('error', reject);
    });
  }
}
async function exportEncryptedArchive(dest, id, outPath, password,
    { overwrite = false, signal = null, onProgress = null } = {}) {
  checkPassword(password, true);
  if (typeof outPath !== 'string' || !path.isAbsolute(outPath) ||
      outPath.includes('\u0000') || outPath.length > 4096) {
    throw new Error('Archive location must be an absolute path.');
  }
  const snapDir = await guardedSnapDir(dest, id);
  const manifest = await readManifest(snapDir);
  if (manifest.id !== id) throw new Error('Snapshot manifest id does not match its folder.');
  const dataRoot = await guardedDataRoot(snapDir);
  const parentReal = await canonicalPath(path.dirname(outPath));
  const parentStat = await fsp.lstat(parentReal).catch(() => null);
  if (!parentStat || !parentStat.isDirectory()) {
    throw new Error('Archive folder does not exist. Choose an existing folder.');
  }
  const out = path.join(parentReal, path.basename(outPath));
  const { dir: snapshotsDir } = await guardedSnapshotsDir(dest);
  if (core.isInside(snapshotsDir, out)) {
    throw new Error('Do not store the archive inside the snapshots folder; choose a folder outside it.');
  }
  /* Capture the identity of the file the user confirmed replacing.
     A different file appearing at this path during encryption was
     never confirmed and must never be overwritten by the publish. */
  const existingStat = await fsp.lstat(out).catch(() => null);
  if (!overwrite && existingStat) {
    throw new Error(`Archive already exists and will not be overwritten: ${out}`);
  }
  if (existingStat && !existingStat.isFile() && !existingStat.isSymbolicLink()) {
    throw new Error('Archive location is a folder or special file; choose a file location.');
  }
  const confirmedIdentity = existingStat ? {
    dev: existingStat.dev, ino: existingStat.ino, size: existingStat.size,
    mtimeMs: existingStat.mtimeMs,
  } : null;
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const free = await freeBytes(parentReal);
  if (free !== null &&
      free < manifest.totals.bytes + manifestBuf.length + 16 * 1024 * 1024) {
    throw new Error('Not enough free space for the encrypted archive. Nothing was written.');
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(password, salt);
  const header = `${VAULT_MAGIC}\n${JSON.stringify({
    version: 1, kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    snapshotId: id, createdAt: new Date().toISOString(),
  })}\n`;
  const tmp = path.join(parentReal, `.sfvault-${crypto.randomBytes(8).toString('hex')}.tmp`);
  const files = manifest.entries.filter(e => e.type === 'file');
  try {
    const output = fs.createWriteStream(tmp, { flags: 'wx' });
    let outputError = null;
    output.on('error', e => { outputError = e; });
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    try {
      await writeAll(output, Buffer.from(header, 'utf8'));
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32BE(manifestBuf.length, 0);
      for (const buf of [lenBuf, manifestBuf]) {
        checkCancel(signal);
        await writeAll(output, cipher.update(buf));
      }
      let done = 0;
      for (const e of files) {
        checkCancel(signal);
        const srcFile = snapshotDataPath(snapDir, manifest, e);
        const st = await fsp.lstat(srcFile).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile() || st.size !== e.size) {
          throw new Error(`Snapshot file is missing or changed: ${e.rel}. Verify the snapshot first.`);
        }
        await assertInsideDataRoot(dataRoot, srcFile);
        const hash = crypto.createHash('sha256');
        const handle = await openRegularFile(srcFile);
        for await (const chunk of handle.createReadStream({ highWaterMark: 1024 * 1024 })) {
          checkCancel(signal);
          if (outputError) throw outputError;
          hash.update(chunk);
          await writeAll(output, cipher.update(chunk));
        }
        if (hash.digest('hex') !== e.sha256) {
          throw new Error(`Snapshot file content does not match its manifest: ${e.rel}. Verify the snapshot first.`);
        }
        done++;
        if (onProgress) onProgress(done, files.length, e.rel);
      }
      await writeAll(output, cipher.final());
      await writeAll(output, cipher.getAuthTag());
      await new Promise((resolve, reject) => {
        output.once('error', reject);
        output.once('close', () => (outputError ? reject(outputError) : resolve()));
        output.end();
      });
    } catch (e) { output.destroy(); throw e; }
    const fh = await fsp.open(tmp, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    /* Read-back verification: fully decrypt and hash-check the archive
       we just wrote before it is published under its final name. */
    const check = await readEncryptedArchive(tmp, password, {
      signal,
      onProgress: onProgress
        ? (done, total, rel) => onProgress(done, total, `verifying ${rel}`)
        : null,
    });
    checkCancel(signal);
    if (check.manifest.id !== id) throw new Error('Archive read-back verification failed.');
    /* Publish without ever destroying an unconfirmed file. rename()
       over `out` would silently overwrite whatever sits there at
       publish time, including a file created or swapped in during
       encryption. Instead: move the confirmed file aside, verify it
       is still exactly that file, then hardlink-publish exclusively.
       A swapped-in file is moved back and the export refuses. */
    if (!confirmedIdentity) {
      try { await fsp.link(tmp, out); }
      catch (e) {
        if (e.code === 'EEXIST') {
          throw new Error(`Archive already exists and will not be overwritten: ${out}`);
        }
        if (e.code !== 'EPERM' && e.code !== 'EXDEV' && e.code !== 'ENOTSUP') throw e;
        /* No-hardlink filesystem: exclusive copy with ownership
           proof, never rename-over, never remove-by-name. */
        try {
          await exclusiveCopy(tmp, out, signal);
        } catch (e2) {
          if (e2.code === 'EEXIST') {
            throw new Error(`Archive already exists and will not be overwritten: ${out}`);
          }
          throw e2;
        }
      }
    } else {
      const aside = path.join(parentReal,
        `.sfvault-replaced-${crypto.randomBytes(8).toString('hex')}.tmp`);
      try { await fsp.rename(out, aside); }
      catch (e) {
        if (e.code === 'ENOENT') {
          throw new Error('The archive location changed during encryption; ' +
            'nothing was overwritten. Export again to confirm the new location.');
        }
        throw e;
      }
      /* Put the moved-aside file back only by exclusive hardlink, and
         remove the aside copy only after verifying the file at `out`
         is exactly that inode. If the slot was taken by another file
         or the link back fails, the aside copy is the ONLY copy of
         the original: keep it and name it, never delete it. */
      const restoreAside = async identity => {
        try { await fsp.link(aside, out); } catch { /* verified below */ }
        let back = await fsp.lstat(out).catch(() => null);
        if (back && back.dev === identity.dev && back.ino === identity.ino) {
          await fsp.rm(aside, { force: true }).catch(() => {});
          return !await fsp.lstat(aside).catch(() => null);
        }
        if (!back) {
          /* No-hardlink filesystem: exclusive copy back with
             ownership proof. Size alone never proved the file at
             `out` was our copy — a same-size swap would have let
             the aside (only copy of the original) be deleted.
             Remove the aside only while `out` still names the
             exact inode we wrote, at the confirmed size. */
          try {
            const copied = await exclusiveCopy(aside, out, null);
            back = await fsp.lstat(out).catch(() => null);
            if (back && back.dev === copied.identity.dev &&
                back.ino === copied.identity.ino &&
                copied.bytes === identity.size) {
              await fsp.rm(aside, { force: true }).catch(() => {});
              return !await fsp.lstat(aside).catch(() => null);
            }
          } catch { /* aside copy kept and named by the caller */ }
        }
        return false;
      };
      const asideStat = await fsp.lstat(aside).catch(() => null);
      const sameFile = asideStat &&
        asideStat.dev === confirmedIdentity.dev &&
        asideStat.ino === confirmedIdentity.ino &&
        asideStat.size === confirmedIdentity.size &&
        asideStat.mtimeMs === confirmedIdentity.mtimeMs;
      if (!sameFile) {
        /* Not the confirmed file: put it back exclusively and refuse.
           If something else already reappeared at `out`, name the
           moved file instead of destroying either one. */
        if (!asideStat || !await restoreAside(asideStat)) {
          throw new Error('The archive location changed during encryption and ' +
            `the file that was there was moved to ${aside} to protect it; ` +
            'nothing was overwritten. Move it back manually, then export again.');
        }
        throw new Error('The archive location changed during encryption; ' +
          'the new file there was not overwritten. Export again to confirm it.');
      }
      try { await fsp.link(tmp, out); }
      catch (e) {
        if (e.code === 'EPERM' || e.code === 'EXDEV' || e.code === 'ENOTSUP') {
          try {
            await exclusiveCopy(tmp, out, signal);
          } catch (e2) {
            // exclusiveCopy removed only its own proven partial; an
            // EEXIST/OWNERSHIP_LOST file at `out` is someone else's
            // and stays, so restoreAside will keep+name the aside.
            const restored = await restoreAside(confirmedIdentity);
            if (!restored) {
              throw new Error(`${e2.message} (The original file was not ` +
                `destroyed: it is preserved at ${aside}; move it back ` +
                'manually, then export again.)');
            }
            throw e2;
          }
        } else {
          /* Restore the confirmed file if the slot is still free; if
             another file took the slot, the aside copy is the only
             copy of the original and must be kept and named. */
          if (!await restoreAside(confirmedIdentity)) {
            throw new Error(`${e.message} (The original file was not ` +
              `destroyed: it is preserved at ${aside}; move it back ` +
              'manually, then export again.)');
          }
          throw e;
        }
      }
      const asideCleaned = await fsp.rm(aside, { force: true })
        .then(() => true).catch(() => false);
      if (!asideCleaned) {
        const tmpCleaned = await fsp.rm(tmp, { force: true })
          .then(() => true).catch(() => false);
        throw new Error(`Archive was published to ${out}, but the replaced ` +
          `file copy ${aside} could not be removed; delete it manually.` +
          (tmpCleaned ? '' : ` The temporary file ${tmp} also remains.`));
      }
    }
    const tmpCleaned = await fsp.rm(tmp, { force: true })
      .then(() => true).catch(() => false);
    if (!tmpCleaned) {
      throw new Error(`Archive was published to ${out}, but the temporary ` +
        `file ${tmp} could not be removed; delete it manually.`);
    }
    return { path: out, bytes: (await fsp.stat(out)).size, snapshotId: id };
  } catch (e) {
    const cleaned = await fsp.rm(tmp, { force: true })
      .then(() => true).catch(() => false);
    if (!cleaned) {
      throw new Error(`${e.message} (Also, the temporary archive file ${tmp} ` +
        'could not be removed; delete it manually.)');
    }
    if (e && e.code === 'ENOSPC') {
      throw new Error('The disk filled up while writing the encrypted archive. ' +
        'The temporary file was removed; no archive was published.');
    }
    throw e;
  }
}

/* Streaming plaintext reader over the decipher: bounded memory, exact
   byte counts, and the GCM tag is only verified when the stream is
   drained to its end, which readEncryptedArchive always does. */
class PlainReader {
  constructor(stream, signal) {
    this.iter = stream[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
    this.done = false;
    this.signal = signal;
  }
  async pull() {
    if (this.done) return false;
    checkCancel(this.signal);
    const { value, done } = await this.iter.next();
    if (done) { this.done = true; return false; }
    this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    return true;
  }
  async readExact(n) {
    while (this.buf.length < n) {
      if (!await this.pull()) throw new Error('Encrypted archive is truncated or damaged.');
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return Buffer.from(out);
  }
  async streamExact(n, sink, hash) {
    let remaining = n;
    while (remaining > 0) {
      if (!this.buf.length && !await this.pull()) {
        throw new Error('Encrypted archive is truncated or damaged.');
      }
      const take = Math.min(remaining, this.buf.length);
      const chunk = this.buf.subarray(0, take);
      this.buf = this.buf.subarray(take);
      remaining -= take;
      if (hash) hash.update(chunk);
      if (sink) await writeAll(sink, chunk);
    }
  }
  async drainExpectEnd() {
    while (!this.done) await this.pull();
    if (this.buf.length) throw new Error('Encrypted archive has unexpected extra data.');
  }
}

async function readEncryptedArchive(archivePath, password,
    { signal = null, onManifest = null, onFile = null, onProgress = null } = {}) {
  checkPassword(password, false);
  if (typeof archivePath !== 'string' || !path.isAbsolute(archivePath) ||
      archivePath.includes('\u0000') || archivePath.length > 4096) {
    throw new Error('Archive location must be an absolute path.');
  }
  const st = await fsp.lstat(archivePath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Encrypted archive not found, or it is a symbolic link and will not be followed.');
  }
  const handle = await fsp.open(archivePath, 'r');
  let headerLen = 0, header = null;
  try {
    const probe = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    const text = probe.subarray(0, bytesRead).toString('utf8');
    const firstNl = text.indexOf('\n');
    const secondNl = firstNl < 0 ? -1 : text.indexOf('\n', firstNl + 1);
    if (firstNl < 0 || secondNl < 0 || text.slice(0, firstNl) !== VAULT_MAGIC) {
      throw new Error('This is not a SnapshotForge encrypted archive.');
    }
    headerLen = Buffer.byteLength(text.slice(0, secondNl + 1), 'utf8');
    try { header = JSON.parse(text.slice(firstNl + 1, secondNl)); }
    catch { throw new Error('Encrypted archive header is damaged.'); }
  } finally { await handle.close(); }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error('Encrypted archive header is damaged or unsupported.');
  }
  const salt = Buffer.from(String(header.salt || ''), 'base64');
  const iv = Buffer.from(String(header.iv || ''), 'base64');
  if (header.version !== 1 || header.kdf !== 'scrypt' ||
      header.N !== SCRYPT.N || header.r !== SCRYPT.r || header.p !== SCRYPT.p ||
      salt.length !== 16 || iv.length !== 12 ||
      !core.isValidSnapshotId(header.snapshotId)) {
    throw new Error('Encrypted archive header is damaged or unsupported.');
  }
  const cipherLen = st.size - headerLen - 16;
  if (cipherLen <= 4) throw new Error('Encrypted archive is truncated or damaged.');
  const key = await deriveKey(password, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  const tagHandle = await fsp.open(archivePath, 'r');
  try {
    const tag = Buffer.alloc(16);
    const { bytesRead } = await tagHandle.read(tag, 0, 16, st.size - 16);
    if (bytesRead !== 16) throw new Error('Encrypted archive is truncated or damaged.');
    decipher.setAuthTag(tag);
  } finally { await tagHandle.close(); }
  const input = fs.createReadStream(archivePath,
    { start: headerLen, end: headerLen + cipherLen - 1 });
  let inputError = null;
  input.on('error', e => { inputError = e; });
  input.pipe(decipher);
  const reader = new PlainReader(decipher, signal);
  try {
    const manifestLen = (await reader.readExact(4)).readUInt32BE(0);
    if (manifestLen < 2 || manifestLen > 512 * 1024 * 1024) {
      throw new Error('Encrypted archive manifest is damaged.');
    }
    let manifest;
    try { manifest = JSON.parse((await reader.readExact(manifestLen)).toString('utf8')); }
    catch (e) {
      if (e && e.code === 'CANCELLED') throw e;
      throw new Error('Wrong archive password, or the archive is damaged.');
    }
    validateManifest(manifest);
    if (manifest.id !== header.snapshotId) {
      throw new Error('Encrypted archive header does not match its manifest.');
    }
    if (onManifest) await onManifest(manifest);
    const files = manifest.entries.filter(e => e.type === 'file');
    let done = 0;
    for (const e of files) {
      checkCancel(signal);
      const hash = crypto.createHash('sha256');
      const sink = onFile ? await onFile(e) : null;
      /* Track sink errors from the moment the stream exists. A write
         stream whose open/write fails (name too long, disk full, quota)
         emits 'error' asynchronously — possibly while we await the next
         decrypted chunk, or before end() is called. Without a listener
         attached up front that either crashes the process as an
         unhandled 'error' event or is swallowed and the import falsely
         publishes a snapshot whose file was never written. */
      let sinkError = null;
      if (sink) sink.on('error', err => { if (!sinkError) sinkError = err; });
      try {
        await reader.streamExact(e.size, sink, hash);
        if (sinkError) throw sinkError;
        if (sink) {
          // Wait for 'close', not just the end() callback: a buffered
          // write can fail (ENOSPC, name too long) after end() calls
          // back, and only close proves the file really landed.
          await new Promise((resolve, reject) => {
            sink.once('error', reject);
            sink.once('close', () => (sinkError ? reject(sinkError) : resolve()));
            sink.end();
          });
        }
        if (sinkError) throw sinkError;
      } catch (err) {
        if (sink) sink.destroy();
        throw err;
      }
      if (hash.digest('hex') !== e.sha256) {
        throw new Error(`Archive content does not match its manifest: ${e.rel}`);
      }
      done++;
      if (onProgress) onProgress(done, files.length, e.rel);
    }
    await reader.drainExpectEnd(); // verifies the GCM authentication tag
    if (inputError) throw inputError;
    return { manifest, header };
  } catch (e) {
    input.destroy(); decipher.destroy();
    if (e && e.code === 'CANCELLED') throw e;
    if (/unable to authenticate|bad decrypt|Unsupported state/i.test(String(e && e.message))) {
      throw new Error('Wrong archive password, or the archive is damaged. Nothing was imported.');
    }
    throw e;
  }
}

async function importEncryptedArchive(dest, archivePath, password,
    { signal = null, onProgress = null } = {}) {
  checkPassword(password, false);
  const { realDest, dir: snapshotsDir } = await guardedSnapshotsDir(dest);
  const destStat = await fsp.lstat(realDest).catch(() => null);
  if (destStat && (destStat.isSymbolicLink() || !destStat.isDirectory())) {
    throw new Error('Destination is a symbolic link or not a folder; refusing to write through it.');
  }
  await fsp.mkdir(snapshotsDir, { recursive: true });
  await guardedSnapshotsDir(realDest);
  const releaseLock = await acquireRepoLock(realDest);
  const partialDir = path.join(realDest,
    `.partial-import-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.mkdir(partialDir, { recursive: false });
    let manifestRef = null;
    const { manifest } = await readEncryptedArchive(archivePath, password, {
      signal, onProgress,
      onManifest: async manifest => {
        manifestRef = manifest;
        const finalDir = path.join(snapshotsDir, manifest.id);
        if (await fsp.lstat(finalDir).catch(() => null)) {
          throw new Error(`Snapshot ${manifest.id} already exists at this destination; import will not overwrite it.`);
        }
        const free = await freeBytes(realDest);
        if (free !== null && free < manifest.totals.bytes +
            manifest.entries.length * 4096 +
            Buffer.byteLength(JSON.stringify(manifest), 'utf8') +
            16 * 1024 * 1024) {
          throw new Error('Not enough free space to import this archive. Nothing was imported.');
        }
        const dirs = manifest.entries.filter(e => e.type === 'dir')
          .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
        for (const e of dirs) {
          await fsp.mkdir(path.join(partialDir, 'data',
            sourceDirName(e.src, manifest.sources[e.src]),
            e.rel === '.' ? '' : e.rel), { recursive: true });
        }
      },
      onFile: async e => {
        const target = path.join(partialDir, 'data',
          sourceDirName(e.src, manifestRef.sources[e.src]), e.rel);
        return fs.createWriteStream(target, { flags: 'wx' });
      },
    });
    // Metadata and symlinks last, exactly like snapshot creation.
    for (const e of manifest.entries) {
      const target = path.join(partialDir, 'data',
        sourceDirName(e.src, manifest.sources[e.src]), e.rel === '.' ? '' : e.rel);
      if (e.type === 'symlink') await fsp.symlink(e.linkTarget, target);
      else if (e.type === 'file') {
        await fsp.chmod(target, (e.mode & ~0o6000) | 0o400).catch(() => {});
        const when = new Date(e.mtimeMs);
        await fsp.utimes(target, when, when).catch(() => {});
      }
    }
    const dirs = manifest.entries.filter(e => e.type === 'dir')
      .sort((a, b) => b.rel.split('/').length - a.rel.split('/').length);
    for (const e of dirs) {
      const target = path.join(partialDir, 'data',
        sourceDirName(e.src, manifest.sources[e.src]), e.rel === '.' ? '' : e.rel);
      await fsp.chmod(target, (e.mode & ~0o6000) | 0o700).catch(() => {});
      const when = new Date(e.mtimeMs);
      await fsp.utimes(target, when, when).catch(() => {});
    }
    const mh = await fsp.open(path.join(partialDir, 'manifest.json'), 'wx');
    try { await mh.writeFile(JSON.stringify(manifest, null, 1)); await mh.sync(); }
    finally { await mh.close(); }
    // Read-back: the folder we are about to publish must parse and match.
    const readBack = await readManifest(partialDir);
    if (readBack.id !== manifest.id) throw new Error('Imported snapshot read-back verification failed.');
    // Every manifest entry must really exist in the partial folder
    // before publish: a silently failed file write must never become
    // a published snapshot with missing content.
    try {
      await assertSnapshotEntriesPresent(partialDir, manifest, manifest.entries);
    } catch (e) {
      throw new Error(`Imported archive did not produce a complete snapshot: ${e.message} Nothing was published.`);
    }
    checkCancel(signal);
    const finalDir = path.join(snapshotsDir, manifest.id);
    if (await fsp.lstat(finalDir).catch(() => null)) {
      throw new Error(`Snapshot ${manifest.id} already exists at this destination; import will not overwrite it.`);
    }
    await fsp.rename(partialDir, finalDir);
    return { ...manifest, dir: finalDir };
  } catch (e) {
    const cleaned = await fsp.rm(partialDir, { recursive: true, force: true })
      .then(() => true).catch(() => false);
    if (!cleaned) {
      throw new Error(`${e.message} (Also, the partial import folder ${partialDir} ` +
        'could not be removed; delete it manually. No snapshot was published.)');
    }
    if (e && e.code === 'ENOSPC') {
      throw new Error('The destination disk filled up during import. The partial import was removed; no snapshot was published.');
    }
    throw e;
  } finally { await releaseLock(); }
}

module.exports = {
  CancelledError, hashFile, hashFiles, scanSource, validatePaths,
  canonicalPath, isPseudoPath, guardedSnapDir,
  sourceDirName, readManifest, listSnapshots, previewSnapshot,
  createSnapshot, verifySnapshot, restorePreview, restoreExecute,
  deleteSnapshots, repoUsage, fsInfo, freeBytes, copyVerifiedAtomic, exclusiveCopy,
  searchSnapshots, expandSelection, validateManifest, acquireRepoLock,
  assertPreviewFresh, assertSnapshotEntriesPresent,
  exportEncryptedArchive, importEncryptedArchive, readEncryptedArchive,
};
