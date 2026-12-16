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

async function hashFile(file, signal) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream) { checkCancel(signal); hash.update(chunk); }
  return hash.digest('hex');
}
/* Batch hash with the optional Rust helper; null means "use JS fallback". */
function hashBatchRust(bin, files, signal) {
  return new Promise(resolve => {
    if (!bin || !files.length) return resolve(null);
    let child;
    try { child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { return resolve(null); }
    let out = '', done = false;
    const timer = setInterval(() => {
      if (signal && signal.cancelled) { try { child.kill('SIGKILL'); } catch {} }
    }, 100);
    const finish = value => { if (!done) { done = true; clearInterval(timer); resolve(value); } };
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => finish(null));
    child.on('close', code => {
      if (signal && signal.cancelled) return finish(null);
      if (code !== 0) return finish(null);
      const map = new Map();
      for (const line of out.split('\n').filter(Boolean)) {
        try {
          const row = JSON.parse(line);
          if (row.path && /^[0-9a-f]{64}$/.test(row.hash || '')) map.set(row.path, row.hash);
          else if (row.path && row.error) map.set(row.path, null);
        } catch { return finish(null); }
      }
      finish(map.size === files.length ? map : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(files.join('\u0000'));
  });
}
async function hashFiles(files, { rustBin = null, signal = null, onProgress = null } = {}) {
  const rust = await hashBatchRust(rustBin, files, signal);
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
    checkCancel(signal);
    const relDir = stack.pop();
    const absDir = relDir === '.' ? root : path.join(root, relDir);
    let names;
    try { names = await fsp.readdir(absDir); }
    catch (e) { throw new Error(`Cannot read folder ${absDir}: ${e.message}`); }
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

function validatePaths(sources, dest) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Choose at least one source folder.');
  if (sources.length > 32) throw new Error('At most 32 source folders per snapshot.');
  const cleanSources = sources.map(s => {
    if (typeof s !== 'string' || !path.isAbsolute(s) || s.includes('\u0000')) {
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
  if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.includes('\u0000')) {
    throw new Error('Destination must be an absolute path.');
  }
  const cleanDest = path.resolve(dest);
  if (cleanDest === path.parse(cleanDest).root) throw new Error('Destination cannot be the filesystem root.');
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
  const text = await fsp.readFile(path.join(snapDir, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(text);
  if (!manifest || manifest.version !== 1 || !core.isValidSnapshotId(manifest.id) ||
      !Array.isArray(manifest.entries) || !Array.isArray(manifest.sources)) {
    throw new Error('Invalid snapshot manifest');
  }
  return manifest;
}
async function listSnapshots(dest) {
  const dir = path.join(dest, 'snapshots');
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
  const clean = validatePaths(sources, dest);
  const allEntries = [];
  const skipped = [];
  for (let i = 0; i < clean.sources.length; i++) {
    const r = await scanSource(clean.sources[i], i, signal);
    allEntries.push(...r.entries);
    skipped.push(...r.skipped.map(s => ({ ...s, src: i })));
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
    if (old && old.sha256 === e.sha256 && old.size === e.size) {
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
    enoughSpace: free === null ? null : free >= copiedBytes + 16 * 1024 * 1024,
    destExists: fs.existsSync(clean.dest),
    fs: await fsInfo(clean.dest),
  };
}

async function copyVerified(srcFile, dstFile, expectedHash, signal) {
  const hash = crypto.createHash('sha256');
  const input = fs.createReadStream(srcFile, { highWaterMark: 1024 * 1024 });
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
  await fsp.mkdir(snapshotsDir, { recursive: true });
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
        }
        await fsp.chmod(target, e.mode).catch(() => {});
        const when = new Date(e.mtimeMs);
        await fsp.utimes(target, when, when).catch(() => {});
        doneFiles++;
        if (onProgress) onProgress(doneFiles, totalFiles, e.rel);
      }
    }
    // Directory metadata last so child writes do not disturb mtimes.
    for (const e of [...dirs].reverse()) {
      const target = path.join(partialDir, 'data', sourceDirName(e.src, sources[e.src]),
        e.rel === '.' ? '' : e.rel);
      await fsp.chmod(target, e.mode).catch(() => {});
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
    await fsp.rm(partialDir, { recursive: true, force: true }).catch(() => {});
    if (e && e.code === 'ENOSPC') {
      throw new Error('The destination disk filled up during the snapshot. ' +
        'The partial snapshot was removed; no snapshot was published.');
    }
    throw e;
  }
}

async function verifySnapshot(dest, id, { rustBin = null, signal = null, onProgress = null } = {}) {
  if (!core.isValidSnapshotId(id)) throw new Error('Invalid snapshot id.');
  const snapDir = path.join(dest, 'snapshots', id);
  const manifest = await readManifest(snapDir);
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
      else present.push({ entry: e, target });
    } else if (e.type === 'symlink') {
      if (!st.isSymbolicLink()) problems.push({ rel: e.rel, problem: 'Symlink replaced' });
      else if ((await fsp.readlink(target)) !== e.linkTarget) {
        problems.push({ rel: e.rel, problem: 'Symlink target changed' });
      }
    } else if (e.type === 'dir' && !st.isDirectory()) {
      problems.push({ rel: e.rel, problem: 'Directory replaced' });
    }
  }
  const { hashes, engine } = await hashFiles(present.map(p => p.target), { rustBin, signal, onProgress });
  for (const p of present) {
    if (hashes.get(p.target) !== p.entry.sha256) {
      problems.push({ rel: p.entry.rel, problem: 'Content changed (SHA-256 mismatch)' });
    }
  }
  // Extra files inside data/ that the manifest does not know about.
  const dataRoot = path.join(snapDir, 'data');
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
        if (!expected.has(path.resolve(full))) { /* container dirs are expected below */ }
        stack.push(full);
      } else if (!expected.has(path.resolve(full))) {
        extra++;
        if (problems.length < 200) {
          problems.push({ rel: path.relative(dataRoot, full), problem: 'Unexpected extra file' });
        }
      }
    }
  }
  return {
    id, ok: problems.length === 0, problems: problems.slice(0, 200),
    problemCount: problems.length, checkedFiles: files.length, hashEngine: engine,
  };
}

async function restorePreview(dest, id, targetRoot) {
  if (!core.isValidSnapshotId(id)) throw new Error('Invalid snapshot id.');
  if (typeof targetRoot !== 'string' || !path.isAbsolute(targetRoot)) {
    throw new Error('Restore location must be an absolute path.');
  }
  const target = path.resolve(targetRoot);
  if (target === path.parse(target).root) throw new Error('Restore location cannot be the filesystem root.');
  if (core.isInside(dest, target) || core.isInside(target, dest)) {
    throw new Error('Restore location must not overlap the snapshot destination.');
  }
  const snapDir = path.join(dest, 'snapshots', id);
  const manifest = await readManifest(snapDir);
  let restoreFiles = 0, restoreBytes = 0, conflicts = 0, refusedLinks = 0;
  const conflictSamples = [];
  for (const e of manifest.entries) {
    if (e.rel === '.') continue;
    if (!core.isSafeRelPath(e.rel)) throw new Error(`Unsafe path in manifest: ${e.rel}`);
    const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]), e.rel);
    if (e.type === 'symlink' && !core.symlinkStaysInside(
        path.join(target, sourceDirName(e.src, manifest.sources[e.src])), e.rel, e.linkTarget)) {
      refusedLinks++;
      continue;
    }
    if (e.type === 'file' || e.type === 'symlink') {
      if (fs.existsSync(out) || await fsp.lstat(out).catch(() => null)) {
        conflicts++;
        if (conflictSamples.length < 20) conflictSamples.push(e.rel);
      } else if (e.type === 'file') { restoreFiles++; restoreBytes += e.size; }
    }
  }
  return { id, dest, target, manifest, restoreFiles, restoreBytes, conflicts, conflictSamples, refusedLinks };
}

async function restoreExecute(plan, { signal = null, onProgress = null } = {}) {
  const { dest, id, target, manifest } = plan;
  const snapDir = path.join(dest, 'snapshots', id);
  let restored = 0, restoredBytes = 0, skippedExisting = 0, refusedLinks = 0;
  const dirs = manifest.entries.filter(e => e.type === 'dir')
    .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
  for (const e of dirs) {
    checkCancel(signal);
    const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]),
      e.rel === '.' ? '' : e.rel);
    const st = await fsp.lstat(out).catch(() => null);
    if (st && st.isSymbolicLink()) throw new Error(`Refusing to restore through a symbolic link: ${out}`);
    if (st && !st.isDirectory()) { skippedExisting++; continue; }
    await fsp.mkdir(out, { recursive: true });
  }
  const files = manifest.entries.filter(e => e.type === 'file');
  let done = 0;
  for (const e of manifest.entries) {
    checkCancel(signal);
    if (e.type === 'dir' || e.rel === '.') continue;
    const base = path.join(target, sourceDirName(e.src, manifest.sources[e.src]));
    const out = path.join(base, e.rel);
    // Refuse if any existing parent component is a symlink escape.
    let cursor = base;
    for (const part of e.rel.split('/').slice(0, -1)) {
      cursor = path.join(cursor, part);
      const st = await fsp.lstat(cursor).catch(() => null);
      if (st && st.isSymbolicLink()) throw new Error(`Refusing symlink escape during restore: ${cursor}`);
    }
    if (await fsp.lstat(out).catch(() => null)) { skippedExisting++; continue; }
    if (e.type === 'symlink') {
      if (!core.symlinkStaysInside(base, e.rel, e.linkTarget)) { refusedLinks++; continue; }
      await fsp.symlink(e.linkTarget, out);
      restored++;
    } else if (e.type === 'file') {
      const srcFile = snapshotDataPath(snapDir, manifest, e);
      await copyVerified(srcFile, out, e.sha256, signal);
      await fsp.chmod(out, e.mode).catch(() => {});
      const when = new Date(e.mtimeMs);
      await fsp.utimes(out, when, when).catch(() => {});
      restored++; restoredBytes += e.size;
      done++;
      if (onProgress) onProgress(done, files.length, e.rel);
    }
  }
  for (const e of [...dirs].reverse()) {
    const out = path.join(target, sourceDirName(e.src, manifest.sources[e.src]),
      e.rel === '.' ? '' : e.rel);
    const st = await fsp.lstat(out).catch(() => null);
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      await fsp.chmod(out, e.mode).catch(() => {});
      const when = new Date(e.mtimeMs);
      await fsp.utimes(out, when, when).catch(() => {});
    }
  }
  return { restored, restoredBytes, skippedExisting, refusedLinks, target };
}

async function deleteSnapshots(dest, ids) {
  const results = [];
  for (const id of ids) {
    if (!core.isValidSnapshotId(id)) { results.push({ id, ok: false, error: 'Invalid id' }); continue; }
    const snapDir = path.join(dest, 'snapshots', id);
    try {
      const st = await fsp.lstat(snapDir);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('Refused: not a real snapshot folder');
      await readManifest(snapDir); // only delete folders that are real snapshots
      await fsp.rm(snapDir, { recursive: true, force: false });
      results.push({ id, ok: true });
    } catch (e) { results.push({ id, ok: false, error: e.message }); }
  }
  return results;
}

/* Actual disk usage of the repository, counting each inode once so
   hardlinked files are not double-counted. */
async function repoUsage(dest) {
  const seen = new Set();
  let bytes = 0, files = 0, links = 0;
  const stack = [dest];
  let guard = 0;
  while (stack.length && guard++ < 2000000) {
    const dir = stack.pop();
    let names;
    try { names = await fsp.readdir(dir); } catch { continue; }
    for (const name of names) {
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
  sourceDirName, readManifest, listSnapshots, previewSnapshot,
  createSnapshot, verifySnapshot, restorePreview, restoreExecute,
  deleteSnapshots, repoUsage, fsInfo, freeBytes,
};
