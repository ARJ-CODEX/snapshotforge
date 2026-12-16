/* SnapshotForge heavy real-usage simulation by A.R.J.
   Thousands of files, unicode names, symlinks, incremental correctness,
   tamper detection, byte-identical restore, cancel, disk-full on tmpfs,
   Rust vs JS hashing benchmark, and the headless schedule command. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');
const core = require('../core.js');
const run = promisify(execFile);
const RUST = path.join(process.cwd(), 'bin', 'snapshotforge-hash');
const rustBin = fs.existsSync(RUST) ? RUST : null;
const results = {};
const check = (name, cond, extra = '') => {
  results[name] = cond ? 'pass' : `FAIL ${extra}`;
  if (!cond) process.exitCode = 1;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
};
await fsp.mkdir(path.join(process.cwd(), '.sim'), { recursive: true });
const root = await fsp.mkdtemp(path.join(process.cwd(), '.sim', 'sf-sim-'));
try {
  const src = path.join(root, 'home-data');
  const dest = path.join(root, 'repo');
  // 3,000 files across nested folders, unicode + spaces + quotes in names.
  let totalBytes = 0;
  for (let d = 0; d < 30; d++) {
    const dir = path.join(src, `folder ${d}`, 'ünïcödé');
    await fsp.mkdir(dir, { recursive: true });
    for (let f = 0; f < 100; f++) {
      const data = crypto.randomBytes(1024 + ((d * 100 + f) % 50) * 977);
      totalBytes += data.length;
      await fsp.writeFile(path.join(dir, `file ${f} ✓.bin`), data);
    }
  }
  await fsp.writeFile(path.join(src, "quote's file.txt"), 'quotes');
  await fsp.symlink('folder 0', path.join(src, 'dir-link'));
  await fsp.symlink('/etc/hostname', path.join(src, 'abs-link'));
  results.filesCreated = 3001;

  const t0 = Date.now();
  const p1 = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  results.previewMs = Date.now() - t0;
  check('preview counts', p1.totals.files === 3001 && p1.totals.symlinks === 2,
    JSON.stringify(p1.totals));
  check('preview wrote nothing', !fs.existsSync(dest));
  const s1 = await engine.createSnapshot(p1, { label: 'Simulation base', notes: '3k files' });
  check('first snapshot copies all', s1.totals.copiedFiles === 3001 && s1.totals.linkedFiles === 0);
  check('verify base', (await engine.verifySnapshot(dest, s1.id, { rustBin })).ok);

  // Change 10, add 5, remove 5 -> incremental must copy exactly 15.
  for (let i = 0; i < 10; i++) {
    await fsp.appendFile(path.join(src, 'folder 1', 'ünïcödé', `file ${i} ✓.bin`), 'changed');
  }
  for (let i = 0; i < 5; i++) await fsp.writeFile(path.join(src, `added ${i}.txt`), `new ${i}`);
  for (let i = 0; i < 5; i++) {
    await fsp.rm(path.join(src, 'folder 2', 'ünïcödé', `file ${i} ✓.bin`));
  }
  const p2 = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  check('incremental preview exact', p2.totals.copiedFiles === 15 &&
    p2.totals.linkedFiles === 3001 - 5 - 10, JSON.stringify(p2.totals));
  const s2 = await engine.createSnapshot(p2, { label: 'Simulation incremental' });
  check('incremental create exact', s2.totals.copiedFiles === 15);
  const cmp = core.compareManifests(s1, s2);
  check('compare exact', cmp.added.length === 5 && cmp.removed.length === 5 &&
    cmp.changed.length === 10, JSON.stringify({
      a: cmp.added.length, r: cmp.removed.length, c: cmp.changed.length }));
  check('verify incremental', (await engine.verifySnapshot(dest, s2.id, { rustBin })).ok);
  const usage = await engine.repoUsage(dest);
  check('hardlink savings real', usage.bytes < (s1.totals.bytes + s2.totals.bytes) * 0.6,
    `repo=${usage.bytes} apparent=${s1.totals.bytes + s2.totals.bytes}`);

  // Tamper: flip bytes in a copied (non-linked) file of s2.
  const victim = path.join(s2.dir, 'data', '0-home-data', 'added 0.txt');
  await fsp.writeFile(victim, 'tampered!');
  const vt = await engine.verifySnapshot(dest, s2.id, { rustBin });
  check('tamper detected', !vt.ok && vt.problems.some(p => p.rel === 'added 0.txt'));
  await fsp.writeFile(victim, 'new 0');
  check('verify clean again', (await engine.verifySnapshot(dest, s2.id, { rustBin })).ok);

  // Byte-identical restore of every file.
  const target = path.join(root, 'restored');
  const plan = await engine.restorePreview(dest, s2.id, target);
  check('restore plan refuses abs link', plan.refusedLinks >= 1, `refused=${plan.refusedLinks}`);
  const rr = await engine.restoreExecute(plan, {});
  let identical = 0, mismatched = 0;
  for (const e of s2.entries.filter(e => e.type === 'file')) {
    const a = crypto.createHash('sha256')
      .update(await fsp.readFile(path.join(target, '0-home-data', e.rel))).digest('hex');
    if (a === e.sha256) identical++; else mismatched++;
  }
  check('restore byte-identical', mismatched === 0 && identical === s2.totals.files,
    `${identical} identical, ${mismatched} mismatched, restored=${rr.restored}`);

  // Cancel mid-create.
  const signal = { cancelled: false };
  let seen = 0;
  const p3 = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  let cancelled = false;
  try {
    await engine.createSnapshot(p3, {
      label: 'cancel', signal,
      onProgress: () => { if (++seen === 5) signal.cancelled = true; },
    });
  } catch (e) { cancelled = /Cancelled/.test(e.message); }
  const leftovers = (await fsp.readdir(dest)).filter(n => n.startsWith('.partial'));
  check('cancel clean', cancelled && leftovers.length === 0 &&
    (await engine.listSnapshots(dest)).length === 2);

  // Headless schedule command (what cron/systemd snippets run).
  const cli = await run(process.execPath,
    ['main.js', '--create-snapshot', '--source', src, '--dest', dest,
     '--label', 'Headless scheduled'], { cwd: process.cwd() });
  check('headless command', /Snapshot .* created/.test(cli.stdout), cli.stdout.trim().split('\n').pop());
  check('three snapshots listed', (await engine.listSnapshots(dest)).length === 3);

  // Rust vs JS hashing benchmark on the same 3,001 files, 3 runs each.
  const files = s2.entries.filter(e => e.type === 'file')
    .map(e => path.join(src, e.rel)).filter(f => fs.existsSync(f));
  const bench = async opts => {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const start = Date.now();
      await engine.hashFiles(files, opts);
      times.push(Date.now() - start);
    }
    return times;
  };
  results.benchFiles = files.length;
  results.benchBytes = files.reduce((a, f) => a + fs.statSync(f).size, 0);
  results.jsHashMs = await bench({});
  if (rustBin) results.rustHashMs = await bench({ rustBin });
  console.log('BENCH', JSON.stringify(results));

  // Disk-full on tmpfs: preview with space, fill the fs, creation must
  // fail loudly and publish nothing. Cleaned up in finally.
  const dfRoot = await fsp.mkdtemp('/tmp/sf-diskfull-');
  let filler = null;
  try {
    const dfSrc = path.join(dfRoot, 'src');
    const dfDest = path.join(dfRoot, 'repo');
    await fsp.mkdir(dfSrc, { recursive: true });
    for (let i = 0; i < 4; i++) {
      await fsp.writeFile(path.join(dfSrc, `big${i}.bin`), crypto.randomBytes(5 * 1024 * 1024));
    }
    const preview = await engine.previewSnapshot({ sources: [dfSrc], dest: dfDest, rustBin });
    check('diskfull preview had space', preview.enoughSpace === true,
      `free=${preview.freeBytes}`);
    const free = await engine.freeBytes(dfRoot);
    filler = path.join(dfRoot, 'filler.bin');
    const fillBytes = Math.max(0, free - 8 * 1024 * 1024);
    const handle = await fsp.open(filler, 'w');
    const chunk = crypto.randomBytes(1024 * 1024);
    for (let written = 0; written < fillBytes; written += chunk.length) {
      await handle.write(chunk);
    }
    await handle.close();
    let loud = false;
    try { await engine.createSnapshot(preview, { label: 'disk full' }); }
    catch (e) { loud = /filled up|ENOSPC|space/i.test(e.message); results.diskFullError = e.message; }
    check('disk-full fails loudly', loud, results.diskFullError || '');
    check('disk-full publishes nothing',
      (await engine.listSnapshots(dfDest)).length === 0 &&
      !(await fsp.readdir(dfDest).catch(() => [])).some(n => n.startsWith('.partial')));
  } finally {
    if (filler) await fsp.rm(filler, { force: true });
    await fsp.rm(dfRoot, { recursive: true, force: true });
  }
} finally {
  await fsp.rm(root, { recursive: true, force: true });
}
console.log('SIMULATION', JSON.stringify(results, null, 1));
if (process.exitCode) console.error('SIMULATION FAILURES PRESENT');
