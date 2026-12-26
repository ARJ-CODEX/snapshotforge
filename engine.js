'use strict';
/* SnapshotForge snapshot engine by A.R.J.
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
function hashBatchRust(bin, files, signal, { idleTimeoutMs = 60000 } = {}) {
  return new Promise(resolve => {
    if (!bin || !files.length) return resolve(null);
    let child;
    try {
      child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch { return resolve(null); }
    let out = '', done = false, idleTimer = null, graceTimer = null;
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
    child.stdout.on('data', d => {
      out += d; armIdle();
      // A hostile/broken helper must not grow memory without bound;
      // falling back to JS hashing keeps the result correct.
      if (out.length > 64 * 1024 * 1024) { killTree(child); finish(null); }
    });
    child.stderr.on('data', () => armIdle());
    child.on('error', () => finish(null));
    /* Settle on 'exit' after a short drain grace: a grandchild holding
       the pipes must not hang hashing forever, and the whole group is
       killed so no orphan remains. Falling back to JS hashing (null)
       keeps the result correct. */
    child.on('exit', code => {
      graceTimer = setTimeout(() => {
        killTree(child);
        if ((signal && signal.cancelled) || code !== 0) return finish(null);
        finish(parseHashOutput(out, files));
      }, 400);
    });
    child.on('close', code => {
      if ((signal && signal.cancelled) || code !== 0) return finish(null);
      finish(parseHashOutput(out, files));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(files.join('\u0000'));
  });
}
function parseHashOutput(out, files) {
  const map = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    try {
      const row = JSON.parse(line);
      if (row.path && /^[0-9a-f]{64}$/.test(row.hash || '')) map.set(row.path, row.hash);
      else if (row.path && row.error) map.set(row.path, null);
      else return null;
    } catch { return null; }
  }
  return map.size === files.length ? map : null;
}
async function hashFiles(files, { rustBin = null, signal = null, onProgress = null, idleTimeoutMs } = {}) {
  const rust = await hashBatchRust(rustBin, files, signal, { idleTimeoutMs });
  checkCancel(signal);
  if (rust) {
    for (const [p, h] of rust) if (!h) throw new Error(`Cannot read file for hashing: ${p}`);
    if (onProgress) onProgress(files.length, files.length);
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
async function scanSource(root, srcIndex, signal) {
  const entries = [];
  const skipped = [];
  const rootStat = await fsp.lstat(root);
  if (rootStat.isSymbolicLink()) throw new Error(`Source is a symbolic link and will not be followed: ${root}`);
  if (!rootStat.isDirectory()) throw new Error(`Source is not a folder: ${root}`);
  entries.push({ src: srcIndex, rel: '.', type: 'dir', mode: rootStat.mode & 0o7777, mtimeMs: rootStat.mtimeMs });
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
      if (st.isSymbolicLink()) {
        entries.push({ src: srcIndex, rel, type: 'symlink', linkTarget: await fsp.readlink(abs),
          mode: 0o777, mtimeMs: st.mtimeMs, size: 0 });
      } else if (st.isDirectory()) {
        entries.push({ src: srcIndex, rel, type: 'dir', mode: st.mode & 0o7777, mtimeMs: st.mtimeMs });
        stack.push(rel);
      } else if (st.isFile()) {
        entries.push({ src: srcIndex, rel, type: 'file', size: st.size,
          mode: st.mode & 0o7777, mtimeMs: st.mtimeMs });
      } else {
        skipped.push({ rel, reason: 'Special file (socket, device, or pipe) is not snapshotted' });
      }
    }
  }
  entries.sort((a, b) => a.src - b.src || a.rel.localeCompare(b.rel, 'en-US'));
  return { entries, skipped };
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
async function previewSnapshot({ sources, dest, rustBin = null, signal = null, onProgress = null }) {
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
  for (let i = 0; i < clean.sources.length; i++) {
    const r = await scanSource(clean.sources[i], i, signal);
    allEntries.push(...r.entries);
    skipped.push(...r.skipped.map(s => ({ ...s, src: i })));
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
  };
  const free = await freeBytes(clean.dest);
  return {
    sources: clean.sources, dest: clean.dest, entries: allEntries, skipped,
    totals, previousId: prev ? prev.id : null, previousDir: prev ? prev.dir : null,
    hashEngine: engine, freeBytes: free,
    enoughSpace: free === null ? null
      : free >= copiedBytes + 16 * 1024 * 1024 + allEntries.length * 256,
    destExists: fs.existsSync(clean.dest),
    fs: await fsInfo(clean.dest),
  };
}

async function copyVerified(srcFile, dstFile, expectedHash, signal) {
  const hash = crypto.createHash('sha256');
  const inHandle = await openRegularFile(srcFile);
  const input = inHandle.createReadStream({ highWaterMark: 1024 * 1024 });
  const output = fs.createWriteStream(dstFile, { flags: 'wx' });
  // A write error (for example ENOSPC mid-copy) must surface as a normal
  // rejection, never as an unhandled stream 'error' crash.
  let outputError = null;
  output.on('error', e => { outputError = e; });
  try {
    for await (const chunk of input) {
      checkCancel(signal);
      if (outputError) throw outputError;
      hash.update(chunk);
      if (!output.write(chunk)) {
        await new Promise((resolve, reject) => {
          output.once('drain', resolve);
          output.once('error', reject);
        });
      }
    }
    if (outputError) throw outputError;
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.end(() => (outputError ? reject(outputError) : resolve()));
    });
  } catch (e) {
    output.destroy();
    input.destroy();
    throw e;
  }
  if (hash.digest('hex') !== expectedHash) {
    throw new Error(`File changed while it was being snapshotted: ${srcFile}. Run the preview again.`);
  }
  const handle = await fsp.open(dstFile, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}
/* Restore copy that never leaves a partial file at the final path: copy
   to a temp name in the same folder, verify, then hardlink-publish
   (link fails if the destination appeared meanwhile, so an existing
   file is still never overwritten). Any failure removes the temp. */
async function copyVerifiedAtomic(srcFile, dstFile, expectedHash, signal) {
  const tmp = path.join(path.dirname(dstFile),
    `.sf-restore-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await copyVerified(srcFile, tmp, expectedHash, signal);
    try { await fsp.link(tmp, dstFile); }
    catch (e) {
      if (e.code === 'EEXIST') return false;
      if (e.code !== 'EPERM' && e.code !== 'EXDEV' && e.code !== 'ENOTSUP') throw e;
      /* No-hardlink filesystem (FAT/exFAT, some network mounts): never
         rename() over the destination — a file created between a check
         and the rename would be silently overwritten. Copy again with
         exclusive create ('wx' inside copyVerified): if the destination
         appeared meanwhile the open fails EEXIST and nothing is touched.
         On failure the partial file is ours alone (exclusively created),
         so removing it cannot delete anyone else's file. */
      if (await fsp.lstat(dstFile).catch(() => null)) return false;
      try {
        await copyVerified(srcFile, dstFile, expectedHash, signal);
      } catch (e2) {
        if (e2.code === 'EEXIST') return false;
        await fsp.rm(dstFile, { force: true }).catch(() => {});
        throw e2;
      }
      return true;
    }
    return true;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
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
      freeNow < preview.totals.copiedBytes + 16 * 1024 * 1024 + entries.length * 256) {
    throw new Error('Not enough free space at the destination any more. ' +
      'Free space or prune old snapshots, then run the preview again. Nothing was written.');
  }
  const destStat0 = await fsp.lstat(dest).catch(() => null);
  if (destStat0 && (destStat0.isSymbolicLink() || !destStat0.isDirectory())) {
    throw new Error('Destination is a symbolic link or not a folder; refusing to write through it.');
  }
  await guardedSnapshotsDir(dest);
  await fsp.mkdir(snapshotsDir, { recursive: true });
  await guardedSnapshotsDir(dest);
  const destStat = await fsp.lstat(dest);
  if (destStat.isSymbolicLink()) throw new Error('Destination is a symbolic link; refusing to write through it.');
  try { await fsp.access(dest, fs.constants.W_OK); }
  catch { throw new Error(`Destination is not writable: ${dest}`); }
  await fsp.mkdir(partialDir, { recursive: false });
  const prevManifest = preview.previousDir
    ? await readManifest(preview.previousDir).catch(() => null) : null;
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
        await fsp.symlink(e.linkTarget, target);
      } else if (e.type === 'file') {
        const srcFile = path.join(sources[e.src], e.rel);
        const st = await fsp.lstat(srcFile);
        if (st.isSymbolicLink() || !st.isFile() || st.size !== e.size) {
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
            }
          } catch (err) {
            if (err.code === 'ENOSPC') throw err;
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
      unencrypted: true,
      fsType: preview.fs ? preview.fs.type : 'unknown',
      totals: { ...preview.totals, copiedBytes, linkedBytes, copiedFiles, linkedFiles, linkFallbacks },
      entries: entries.map(({ action, ...rest }) => rest),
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

async function restorePreview(dest, id, targetRoot) {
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
  const snapDir = await guardedSnapDir(dest, id);
  const manifest = await readManifest(snapDir);
  if (manifest.id !== id) throw new Error('Snapshot manifest id does not match its folder.');
  await guardedDataRoot(snapDir);
  let restoreFiles = 0, restoreBytes = 0, conflicts = 0, refusedLinks = 0;
  const conflictSamples = [];
  const blocked = [];
  const isBlocked = (src, rel) => blocked.some(b => b.src === src &&
    (b.rel === '.' || rel === b.rel || rel.startsWith(b.rel + '/')));
  // Dirs first so blocked subtrees are known before counting files.
  const ordered = [...manifest.entries.filter(e => e.type === 'dir'),
    ...manifest.entries.filter(e => e.type !== 'dir')];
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
  return { id, dest: realDest, target, manifest, restoreFiles, restoreBytes, conflicts, conflictSamples, refusedLinks };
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
  const snapDir = await guardedSnapDir(dest, id);
  if (manifest.id !== id) throw new Error('Snapshot manifest id does not match its folder.');
  const dataRoot = await guardedDataRoot(snapDir);
  for (const e of manifest.entries) {
    if (e.rel !== '.' && !core.isSafeRelPath(e.rel)) {
      throw new Error(`Unsafe path in manifest: ${e.rel}`);
    }
  }
  let restored = 0, restoredBytes = 0, skippedExisting = 0, refusedLinks = 0;
  const blocked = [];
  const isBlocked = (src, rel) => blocked.some(b => b.src === src &&
    (b.rel === '.' || rel === b.rel || rel.startsWith(b.rel + '/')));
  const dirs = manifest.entries.filter(e => e.type === 'dir')
    .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
  /* Folders that already existed at the target keep their own mode and
     mtime: the final metadata pass must only touch folders this restore
     created, never silently chmod/utimes the user's existing folders. */
  const preExistingDirs = new Set();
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
  const files = manifest.entries.filter(e => e.type === 'file');
  let done = 0;
  for (const e of manifest.entries) {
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

async function deleteSnapshots(dest, ids) {
  const results = [];
  for (const id of ids) {
    if (!core.isValidSnapshotId(id)) { results.push({ id, ok: false, error: 'Invalid id' }); continue; }
    let snapDir;
    try {
      snapDir = await guardedSnapDir(dest, id);
      const st = await fsp.lstat(snapDir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('Refused: not a real snapshot folder');
      const manifest = await readManifest(snapDir); // only real snapshots
      if (manifest.id !== id) throw new Error('Refused: manifest id does not match its folder');
      await fsp.rm(snapDir, { recursive: true, force: false });
      results.push({ id, ok: true });
    } catch (e) { results.push({ id, ok: false, error: e.message }); }
  }
  return results;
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

module.exports = {
  CancelledError, hashFile, hashFiles, scanSource, validatePaths,
  canonicalPath, isPseudoPath, guardedSnapDir,
  sourceDirName, readManifest, listSnapshots, previewSnapshot,
  createSnapshot, verifySnapshot, restorePreview, restoreExecute,
  deleteSnapshots, repoUsage, fsInfo, freeBytes, copyVerifiedAtomic,
};
