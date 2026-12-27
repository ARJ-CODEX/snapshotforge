import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');

/* Regression tests for the four fresh2 review findings:
   B1 create dialog stale numbers, B2 restore missing false success,
   B3 encrypted export overwrite, B4 retention tiny/inconsistent cap. */

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-fresh2-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'data');
  const dest = path.join(root, 'repo');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(src, 'keep.txt'), 'hello');
  await fsp.writeFile(path.join(src, 'sub', 'a.txt'), 'AAAA');
  await fsp.symlink('keep.txt', path.join(src, 'link.txt'));
  return { root, src, dest };
}
async function makeSnap(src, dest, label = 'one') {
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  return engine.createSnapshot(preview, { label });
}

test('B1: same-size edit after preview (mtime restored) refuses, writes nothing', async t => {
  const { src, dest } = await fixture(t);
  await makeSnap(src, dest);
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  assert.equal(preview.totals.linkedFiles, 2); // dialog would promise hardlinks
  const file = path.join(src, 'sub', 'a.txt');
  const before = await fsp.stat(file);
  await fsp.writeFile(file, 'BBBB'); // same size
  await fsp.utimes(file, before.atime, before.mtime); // hide it from mtime
  await assert.rejects(engine.createSnapshot(preview, { label: 'stale' }),
    /changed since the preview/);
  assert.equal((await engine.listSnapshots(dest)).length, 1);
  assert.ok(!(await fsp.readdir(dest)).some(n => n.startsWith('.partial')));
});

test('B1: symlink retarget, added file, deleted file after preview all refuse', async t => {
  const { src, dest } = await fixture(t);
  await makeSnap(src, dest);
  let preview = await engine.previewSnapshot({ sources: [src], dest });
  await fsp.rm(path.join(src, 'link.txt'));
  await fsp.symlink('sub/a.txt', path.join(src, 'link.txt'));
  await assert.rejects(engine.createSnapshot(preview, { label: 'x' }),
    /changed since the preview/);

  preview = await engine.previewSnapshot({ sources: [src], dest });
  await fsp.writeFile(path.join(src, 'new.txt'), 'surprise');
  await assert.rejects(engine.createSnapshot(preview, { label: 'x' }),
    /changed since the preview/);
  await fsp.rm(path.join(src, 'new.txt'));

  preview = await engine.previewSnapshot({ sources: [src], dest });
  await fsp.rm(path.join(src, 'keep.txt'));
  await assert.rejects(engine.createSnapshot(preview, { label: 'x' }),
    /changed since the preview/);
  assert.equal((await engine.listSnapshots(dest)).length, 1);
});

test('B1: previous snapshot gone after preview refuses instead of copying more', async t => {
  const { src, dest } = await fixture(t);
  const first = await makeSnap(src, dest);
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  assert.equal(preview.totals.copiedFiles, 0);
  assert.equal(preview.totals.linkedFiles, 2);
  await fsp.rm(first.dir, { recursive: true, force: true });
  await assert.rejects(engine.createSnapshot(preview, { label: 'x' }),
    /previous snapshot.*no longer available/i);
  assert.deepEqual(await engine.listSnapshots(dest), []);
});

test('B1: unchanged preview still creates with exactly the promised counts', async t => {
  const { src, dest } = await fixture(t);
  await makeSnap(src, dest);
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  const snap = await engine.createSnapshot(preview, { label: 'two' });
  assert.equal(snap.totals.copiedFiles, preview.totals.copiedFiles);
  assert.equal(snap.totals.linkedFiles, preview.totals.linkedFiles);
  // Preview-only identity fields never leak into the manifest.
  assert.ok(snap.entries.every(e => !('ino' in e) && !('ctimeMs' in e) && !('action' in e)));
  assert.equal((await engine.verifySnapshot(dest, snap.id)).ok, true);
});

test('B2: restore of snapshot with missing entries refuses before writing', async t => {
  const { root, src, dest } = await fixture(t);
  const snap = await makeSnap(src, dest);
  await fsp.rm(path.join(snap.dir, 'data', '0-data', 'sub', 'a.txt'));
  await fsp.rm(path.join(snap.dir, 'data', '0-data', 'link.txt'));
  const target = path.join(root, 'restore');
  await assert.rejects(engine.restorePreview(dest, snap.id, target),
    /snapshot is damaged: 2 stored entr/);
  assert.ok(!fs.existsSync(target)); // nothing partially restored
});

test('B2: missing symlink selective restore is not a false success', async t => {
  const { root, src, dest } = await fixture(t);
  const snap = await makeSnap(src, dest);
  await fsp.rm(path.join(snap.dir, 'data', '0-data', 'link.txt'));
  await assert.rejects(
    engine.restorePreview(dest, snap.id, path.join(root, 'r'), ['0:link.txt']),
    /snapshot is damaged/);
  // An intact selection from the same damaged snapshot still restores.
  const target = path.join(root, 'r2');
  const plan = await engine.restorePreview(dest, snap.id, target, ['0:keep.txt']);
  const r = await engine.restoreExecute(plan);
  assert.equal(r.restored, 1);
  assert.equal(await fsp.readFile(path.join(target, '0-data', 'keep.txt'), 'utf8'), 'hello');
});

test('B2: entries deleted between restore preview and execute refuse, no partial', async t => {
  const { root, src, dest } = await fixture(t);
  const snap = await makeSnap(src, dest);
  const target = path.join(root, 'restore');
  const plan = await engine.restorePreview(dest, snap.id, target);
  await fsp.rm(path.join(snap.dir, 'data', '0-data', 'sub', 'a.txt'));
  await assert.rejects(engine.restoreExecute(plan), /snapshot is damaged/);
  assert.ok(!fs.existsSync(path.join(target, '0-data', 'keep.txt')));
});

test('B2: missing snapshot and missing-but-conflicting entries refuse clearly', async t => {
  const { root, src, dest } = await fixture(t);
  const snap = await makeSnap(src, dest);
  await assert.rejects(
    engine.restorePreview(dest, '20260101-000000-abcd', path.join(root, 'r')),
    /no longer exists at this destination/);
  await fsp.rm(path.join(snap.dir, 'data', '0-data', 'sub', 'a.txt'));
  const target = path.join(root, 'restore');
  await fsp.mkdir(path.join(target, '0-data', 'sub'), { recursive: true });
  await fsp.writeFile(path.join(target, '0-data', 'sub', 'a.txt'), 'EXISTING');
  await assert.rejects(
    engine.restorePreview(dest, snap.id, target, ['0:sub/a.txt']),
    /snapshot is damaged/);
  assert.equal(await fsp.readFile(
    path.join(target, '0-data', 'sub', 'a.txt'), 'utf8'), 'EXISTING');
});

test('B3: export never overwrites without explicit confirmation', async t => {
  const { root, src, dest } = await fixture(t);
  const snap = await makeSnap(src, dest);
  const arch = path.join(root, 'x.sfvault');
  await fsp.writeFile(arch, 'ORIGINAL');
  await assert.rejects(
    engine.exportEncryptedArchive(dest, snap.id, arch, 'correct horse battery'),
    /already exists and will not be overwritten/);
  assert.equal(await fsp.readFile(arch, 'utf8'), 'ORIGINAL');
  // Explicit overwrite (only after the main-process confirmation) works.
  const out = await engine.exportEncryptedArchive(dest, snap.id, arch,
    'correct horse battery', { overwrite: true });
  assert.ok(out.bytes > 500);
  assert.ok(!(await fsp.readFile(arch, 'utf8')).includes('ORIGINAL'));
  // Main process must ask first and never pass overwrite unconditionally.
  const main = fs.readFileSync(path.join(process.cwd(), 'main.js'), 'utf8');
  assert.ok(!main.includes('overwrite: true'), 'no unconditional overwrite');
  assert.ok(main.includes('Replace existing archive?'));
  assert.ok(main.includes('showMessageBox'));
});

test('B4: retention limits are one consistent, generous set everywhere', async t => {
  assert.deepEqual(core.RETENTION_LIMITS,
    { keepNewest: 100000, daily: 3660, weekly: 520, monthly: 240 });
  const profile = core.cleanProfile({ name: 'x', sources: [], dest: '',
    retention: { keepNewest: 5000, daily: 9999, weekly: 9999, monthly: 9999 } });
  assert.deepEqual(profile.retention,
    { keepNewest: 5000, daily: 3660, weekly: 520, monthly: 240 });
  // The prune calculation honors the same keep-newest the profile saved.
  const many = Array.from({ length: 6000 }, (_, i) => ({
    id: String(6000 - i).padStart(8, '0') + '-120000-aaaa',
    createdAt: new Date(Date.UTC(2026, 0, 1) - i * 3600000).toISOString(),
  }));
  assert.equal(core.pruneCandidatesTiered(many,
    { keepNewest: profile.retention.keepNewest, now: Date.UTC(2026, 0, 1) }).length,
    1000);
  assert.equal(core.pruneCandidatesTiered(many,
    { keepNewest: 100000, now: Date.UTC(2026, 0, 1) }).length, 0);
  // UI input caps match the shared limits; preview uses saved values.
  const app = fs.readFileSync(path.join(process.cwd(), 'app.js'), 'utf8');
  assert.ok(app.includes('id="keepN" min="1" max="100000"'));
  assert.ok(app.includes('id="keepDaily" min="0" max="3660"'));
  assert.ok(app.includes('id="keepWeekly" min="0" max="520"'));
  assert.ok(app.includes('id="keepMonthly" min="0" max="240"'));
  assert.ok(app.includes('keepNewest: saved.keepNewest'));
});
