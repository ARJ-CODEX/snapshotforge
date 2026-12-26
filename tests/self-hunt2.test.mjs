import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');
const root = path.join(import.meta.dirname, '..');

async function fixture(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-hunt2-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'data');
  const dest = path.join(dir, 'repo');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(src, 'sub', 'b.txt'), 'beta');
  return { dir, src, dest };
}
const snap = async (src, dest, label = 'One') =>
  engine.createSnapshot(await engine.previewSnapshot({ sources: [src], dest }), { label });

test('crafted manifest: missing roots, duplicates, lying totals all refused', async t => {
  const { dir, src, dest } = await fixture(t);
  const s = await snap(src, dest);
  const mp = path.join(s.dir, 'manifest.json');
  const orig = await fsp.readFile(mp, 'utf8');
  const variants = [
    m => { m.entries = m.entries.filter(e => e.type === 'file'); },
    m => { m.entries.push({ ...m.entries.find(e => e.rel === 'a.txt') }); },
    m => { m.totals = { files: 999, dirs: 0, symlinks: 0, bytes: 999999, copiedBytes: 1, linkedBytes: 0 }; },
    m => { m.entries = m.entries.filter(e => e.rel !== 'sub'); },
    m => { m.createdAt = 'not-a-date'; },
  ];
  for (const mutate of variants) {
    const man = JSON.parse(orig);
    mutate(man);
    await fsp.writeFile(mp, JSON.stringify(man));
    assert.equal((await engine.listSnapshots(dest)).length, 0, 'not listed');
    await assert.rejects(engine.verifySnapshot(dest, s.id), /Invalid snapshot manifest/);
    await assert.rejects(
      engine.restorePreview(dest, s.id, path.join(dir, 'restore')),
      /Invalid snapshot manifest/);
  }
  await fsp.writeFile(mp, orig);
  assert.equal((await engine.listSnapshots(dest)).length, 1);
});

test('snapshot data/ symlink: verify and restore refuse, list hides it', async t => {
  const { dir, src, dest } = await fixture(t);
  const s = await snap(src, dest);
  const outside = path.join(dir, 'outside-data');
  await fsp.mkdir(path.join(outside, '0-data', 'sub'), { recursive: true });
  await fsp.writeFile(path.join(outside, '0-data', 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(outside, '0-data', 'sub', 'b.txt'), 'beta');
  await fsp.rm(path.join(s.dir, 'data'), { recursive: true });
  await fsp.symlink(outside, path.join(s.dir, 'data'));
  await assert.rejects(engine.verifySnapshot(dest, s.id), /symbolic link/);
  await assert.rejects(
    engine.restorePreview(dest, s.id, path.join(dir, 'restore')), /symbolic link/);
  assert.equal((await engine.listSnapshots(dest)).length, 0);
  // Deleting the broken snapshot removes only the link, never the target.
  const [r] = await engine.deleteSnapshots(dest, [s.id]);
  assert.ok(r.ok);
  assert.equal(await fsp.readFile(path.join(outside, '0-data', 'a.txt'), 'utf8'), 'alpha');
});

test('restore: file where a folder belongs blocks only that subtree', async t => {
  const { dir, src, dest } = await fixture(t);
  const s = await snap(src, dest);
  const target = path.join(dir, 'restore');
  await fsp.mkdir(path.join(target, '0-data'), { recursive: true });
  await fsp.writeFile(path.join(target, '0-data', 'sub'), 'i am a file');
  const plan = await engine.restorePreview(dest, s.id, target);
  assert.equal(plan.restoreFiles, 1, 'preview counts only restorable files');
  assert.ok(plan.conflicts >= 2, 'blocked folder and its file are conflicts');
  const r = await engine.restoreExecute(plan, {});
  assert.equal(r.restored, 1);
  assert.ok(r.skippedExisting >= 2);
  assert.equal(await fsp.readFile(path.join(target, '0-data', 'a.txt'), 'utf8'), 'alpha');
  assert.equal(await fsp.readFile(path.join(target, '0-data', 'sub'), 'utf8'), 'i am a file');
});

test('restore: partial failure reports how far it got, keeps restored files', async t => {
  const { dir, src, dest } = await fixture(t);
  const s = await snap(src, dest);
  await fsp.writeFile(path.join(s.dir, 'data', '0-data', 'sub', 'b.txt'), 'BETA');
  const target = path.join(dir, 'restore');
  await assert.rejects(
    engine.restoreExecute(await engine.restorePreview(dest, s.id, target), {}),
    /Restore stopped after 1 item\(s\) restored/);
  assert.equal(await fsp.readFile(path.join(target, '0-data', 'a.txt'), 'utf8'), 'alpha');
  assert.ok(!fs.existsSync(path.join(target, '0-data', 'sub', 'b.txt')));
});

test('stored modes keep owner access; restore applies the true mode', async t => {
  const { dir, src, dest } = await fixture(t);
  await fsp.chmod(path.join(src, 'sub'), 0o500);
  const s = await snap(src, dest);
  const stored = (await fsp.stat(path.join(s.dir, 'data', '0-data', 'sub'))).mode & 0o777;
  assert.equal(stored & 0o700, 0o700, 'stored folder stays traversable/removable');
  assert.ok((await engine.verifySnapshot(dest, s.id)).ok);
  const target = path.join(dir, 'restore');
  await engine.restoreExecute(await engine.restorePreview(dest, s.id, target), {});
  const restored = (await fsp.stat(path.join(target, '0-data', 'sub'))).mode & 0o777;
  assert.equal(restored, 0o500, 'restored folder gets the recorded mode');
  await fsp.chmod(path.join(target, '0-data', 'sub'), 0o755);
  await fsp.chmod(path.join(src, 'sub'), 0o755);
  const [r] = await engine.deleteSnapshots(dest, [s.id]);
  assert.ok(r.ok, 'snapshot with read-only source folder deletes cleanly');
});

test('delete: symlink to an outside folder inside a snapshot is unlinked only', async t => {
  const { dir, src, dest } = await fixture(t);
  const victim = path.join(dir, 'victim');
  await fsp.mkdir(victim);
  await fsp.writeFile(path.join(victim, 'keep.txt'), 'keep');
  await fsp.symlink(victim, path.join(src, 'linkdir'));
  const s = await snap(src, dest);
  const [r] = await engine.deleteSnapshots(dest, [s.id]);
  assert.ok(r.ok);
  assert.equal(await fsp.readFile(path.join(victim, 'keep.txt'), 'utf8'), 'keep');
});

test('hashing a FIFO rejects promptly instead of hanging', async t => {
  const { dir } = await fixture(t);
  const fifo = path.join(dir, 'pipe');
  const made = spawnSync('mkfifo', [fifo]);
  if (made.status !== 0) return; // mkfifo unavailable: nothing to prove
  const result = await Promise.race([
    engine.hashFile(fifo).then(() => 'resolved', e => `rejected: ${e.message}`),
    new Promise(r => setTimeout(() => r('hung'), 5000)),
  ]);
  assert.match(result, /^rejected:/);
});

test('path caps: over-long source and destination refused, not truncated', () => {
  const long = '/' + 'a'.repeat(5000);
  assert.throws(() => engine.validatePaths([long], '/tmp/repo'), /absolute path/);
  assert.throws(() => engine.validatePaths(['/tmp/data'], long), /absolute path/);
});

test('main/renderer pins: caps, busy state, settings honesty, headless argv', () => {
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /counts: \{/);
  assert.match(main, /candidates\.slice\(0, 500\)/);
  assert.match(main, /Delete at most 500 snapshots at a time/);
  assert.match(main, /settingsWarning/);
  assert.match(main, /Never silently truncate a path/);
  assert.match(main, /rawArgs\[0\]\.startsWith\('-'\)/);
  assert.match(main, /entries were skipped/);
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /async function doVerify[\s\S]*?setBusy\(true\)/);
  assert.match(app, /async function doDelete[\s\S]*?setBusy\(true\)/);
  assert.match(app, /totalCandidates/);
  assert.match(app, /Copy failed; select the snippet/);
  assert.match(app, /cb\.disabled = busy/, 'Create re-enabled after preview job');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(lock.version, pkg.version, 'lockfile root version matches package.json');
  assert.equal(lock.packages[''].version, pkg.version);
  assert.ok(fs.existsSync(path.join(root, '.github/workflows/ci.yml')), 'CI workflow exists');
});
