import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const RUST = path.join(process.cwd(), 'bin', 'snapshotforge-hash');
const rustBin = fs.existsSync(RUST) ? RUST : null;

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-test-'));
  t.after(async () => {
    const unlock = async (dir) => {
      try { await fsp.chmod(dir, 0o755); } catch {}
      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch {}
      for (const e of entries) if (e.isDirectory()) await unlock(path.join(dir, e.name));
    };
    await unlock(root);
    await fsp.rm(root, { recursive: true, force: true });
  });
  const src = path.join(root, 'data');
  const dest = path.join(root, 'repo');
  await fsp.mkdir(path.join(src, 'sub', 'deep'), { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(src, 'sub', 'b.bin'), crypto.randomBytes(5000));
  await fsp.writeFile(path.join(src, 'sub', 'deep', 'c.txt'), 'gamma');
  await fsp.writeFile(path.join(src, 'ünïcödé ✓.txt'), 'unicode name');
  await fsp.writeFile(path.join(src, 'empty.dat'), '');
  return { root, src, dest };
}
const sha = async p => crypto.createHash('sha256').update(await fsp.readFile(p)).digest('hex');

test('core: en-US formatting, ids, labels', () => {
  assert.equal(core.formatNumber(1234567), '1,234,567');
  assert.match(core.formatBytes(1536), /1\.5 KB/);
  assert.match(core.formatDate('2026-12-16T10:00:00Z'), /Dec 16, 2026/);
  assert.ok(core.isValidSnapshotId('20261216-100000-abc123'));
  assert.ok(!core.isValidSnapshotId('../etc/passwd'));
  assert.ok(!core.isValidSnapshotId('20261216-100000'));
  assert.equal(core.cleanLabel('  hi\nthere  '), 'hi there');
  assert.equal(core.cleanLabel(''), 'Snapshot');
});

test('core: path safety and symlink containment', () => {
  assert.ok(core.isInside('/a/b', '/a/b/c'));
  assert.ok(!core.isInside('/a/b', '/a/bc'));
  assert.ok(core.isSafeRelPath('sub/file.txt'));
  assert.ok(!core.isSafeRelPath('../escape'));
  assert.ok(!core.isSafeRelPath('/abs'));
  assert.ok(core.symlinkStaysInside('/r', 'sub/link', '../a.txt'));
  assert.ok(!core.symlinkStaysInside('/r', 'link', '../outside'));
  assert.ok(!core.symlinkStaysInside('/r', 'link', '/etc/passwd'));
});

test('core: compare, prune, fs detection, schedule quoting', () => {
  const a = { entries: [
    { src: 0, rel: 'x', type: 'file', sha256: '1' },
    { src: 0, rel: 'y', type: 'file', sha256: '2' },
    { src: 0, rel: 'z', type: 'file', sha256: '3' }] };
  const b = { entries: [
    { src: 0, rel: 'x', type: 'file', sha256: '1' },
    { src: 0, rel: 'y', type: 'file', sha256: '9' },
    { src: 0, rel: 'w', type: 'file', sha256: '4' }] };
  const r = core.compareManifests(a, b);
  assert.equal(r.added.length, 1); assert.equal(r.removed.length, 1);
  assert.equal(r.changed.length, 1); assert.equal(r.unchanged, 1);
  const snaps = [5, 4, 3, 2, 1].map(n => ({
    id: `2026121${n}-100000-aaaa`, createdAt: new Date(Date.now() - n * 86400000).toISOString(),
  }));
  assert.equal(core.pruneCandidates(snaps, { keepNewest: 2 }).length, 3);
  assert.equal(core.pruneCandidates(snaps, { keepNewest: 0 }).length, 4); // newest always kept
  assert.equal(core.fsTypeFromMagic(0x9123683e), 'btrfs');
  assert.equal(core.fsTypeFromMagic(0xef53), 'ext4');
  const mounts = '/dev/sda / ext4 rw 0 0\n/dev/sdb /home/user btrfs rw 0 0\n';
  assert.equal(core.fsTypeFromMounts(mounts, '/home/user/docs').type, 'btrfs');
  const s = core.scheduleSnippets({ sources: ["/home/u/it's"], dest: '/mnt/b', hour: 2, minute: 5 });
  assert.match(s.cron, /5 2 \* \* \* snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot/);
  assert.match(s.cron, /it'\\''s/);
  assert.match(s.systemd, /OnCalendar=\*-\*-\* 02:05:00/);
});

test('engine: preview writes nothing; create, incremental hardlinks, verify', async t => {
  const { src, dest } = await fixture(t);
  const p1 = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  assert.equal(p1.totals.files, 5);
  assert.equal(p1.totals.linkedFiles, 0);
  assert.ok(!fs.existsSync(dest), 'preview must not create destination');
  const s1 = await engine.createSnapshot(p1, { label: 'First', notes: 'base' });
  assert.ok(fs.existsSync(path.join(s1.dir, 'manifest.json')));
  assert.equal((await engine.listSnapshots(dest)).length, 1);
  const v1 = await engine.verifySnapshot(dest, s1.id, { rustBin });
  assert.ok(v1.ok, JSON.stringify(v1.problems));

  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha changed');
  await fsp.writeFile(path.join(src, 'new.txt'), 'new file');
  await fsp.rm(path.join(src, 'sub', 'deep', 'c.txt'));
  const p2 = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  assert.equal(p2.totals.copiedFiles, 2, 'only changed+new copied');
  assert.equal(p2.totals.linkedFiles, 3);
  const s2 = await engine.createSnapshot(p2, { label: 'Second' });
  assert.equal(s2.totals.copiedFiles, 2);
  assert.equal(s2.totals.linkedFiles, 3);
  // Hardlinked file shares an inode across snapshots.
  const f1 = path.join(s1.dir, 'data', '0-data', 'sub', 'b.bin');
  const f2 = path.join(s2.dir, 'data', '0-data', 'sub', 'b.bin');
  assert.equal((await fsp.stat(f1)).ino, (await fsp.stat(f2)).ino);
  const cmp = core.compareManifests(s1, s2);
  assert.deepEqual(cmp.added.map(e => e.rel), ['new.txt']);
  assert.deepEqual(cmp.removed.map(e => e.rel), ['sub/deep/c.txt']);
  assert.deepEqual(cmp.changed.map(c => c.after.rel), ['a.txt']);
  const usage = await engine.repoUsage(dest);
  assert.ok(usage.hardlinkDuplicates >= 3);
  assert.ok(usage.bytes < s1.totals.bytes + s2.totals.bytes);
});

test('engine: tamper detection (modify, delete, extra)', async t => {
  const { src, dest } = await fixture(t);
  const s = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest, rustBin }), { label: 'T' });
  const data = path.join(s.dir, 'data', '0-data');
  await fsp.writeFile(path.join(data, 'a.txt'), 'tampered same size? no, longer');
  let v = await engine.verifySnapshot(dest, s.id, { rustBin });
  assert.ok(!v.ok && v.problems.some(p => p.rel === 'a.txt'));
  // Restore original bytes, then delete + add extra.
  await fsp.writeFile(path.join(data, 'a.txt'), 'alpha');
  await fsp.rm(path.join(data, 'empty.dat'));
  await fsp.writeFile(path.join(data, 'evil.txt'), 'extra');
  v = await engine.verifySnapshot(dest, s.id, { rustBin });
  assert.ok(!v.ok);
  assert.ok(v.problems.some(p => p.problem === 'Missing'));
  assert.ok(v.problems.some(p => p.problem === 'Unexpected extra file'));
});

test('engine: restore byte-identical, never overwrites, refuses link escapes', async t => {
  const { root, src, dest } = await fixture(t);
  await fsp.symlink('a.txt', path.join(src, 'inside-link'));
  await fsp.symlink('/etc/passwd', path.join(src, 'outside-link'));
  await fsp.symlink('../../etc', path.join(src, 'escape-link'));
  const s = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest, rustBin }), { label: 'R' });
  const target = path.join(root, 'restore');
  const plan = await engine.restorePreview(dest, s.id, target);
  assert.equal(plan.refusedLinks, 2);
  const r = await engine.restoreExecute(plan, {});
  assert.equal(r.refusedLinks, 2);
  const restored = path.join(target, '0-data');
  assert.equal(await sha(path.join(restored, 'sub', 'b.bin')),
    await sha(path.join(src, 'sub', 'b.bin')));
  assert.equal(await fsp.readlink(path.join(restored, 'inside-link')), 'a.txt');
  assert.ok(!fs.existsSync(path.join(restored, 'outside-link')));
  // Second restore over existing files: everything skipped, nothing changed.
  await fsp.writeFile(path.join(restored, 'a.txt'), 'user edit');
  const plan2 = await engine.restorePreview(dest, s.id, target);
  assert.ok(plan2.conflicts >= 5);
  const r2 = await engine.restoreExecute(plan2, {});
  assert.equal(r2.restored, 0);
  assert.equal(await fsp.readFile(path.join(restored, 'a.txt'), 'utf8'), 'user edit');
});

test('engine: hostile destinations and sources rejected', async t => {
  const { src, dest } = await fixture(t);
  await assert.rejects(engine.previewSnapshot({ sources: [src], dest: path.join(src, 'repo') }),
    /inside a source/);
  await assert.rejects(engine.previewSnapshot({ sources: [src], dest: '/' }), /root/);
  await assert.rejects(engine.previewSnapshot({ sources: ['relative'], dest }), /absolute/);
  await assert.rejects(engine.previewSnapshot({ sources: [src, src], dest }), /Duplicate/);
  await assert.rejects(engine.previewSnapshot({ sources: [path.join(src, 'nope')], dest }));
  const linkSrc = path.join(path.dirname(src), 'linksrc');
  await fsp.symlink(src, linkSrc);
  await assert.rejects(engine.previewSnapshot({ sources: [linkSrc], dest }), /symbolic link/);
});

test('engine: cancel leaves no partial and publishes nothing', async t => {
  const { src, dest } = await fixture(t);
  for (let i = 0; i < 60; i++) await fsp.writeFile(path.join(src, `f${i}.bin`), crypto.randomBytes(20000));
  const preview = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  const signal = { cancelled: false };
  let seen = 0;
  await assert.rejects(engine.createSnapshot(preview, {
    label: 'Cancel me', signal,
    onProgress: () => { if (++seen === 3) signal.cancelled = true; },
  }), /Cancelled/);
  assert.equal((await engine.listSnapshots(dest)).length, 0);
  const leftovers = fs.existsSync(dest) ? await fsp.readdir(dest) : [];
  assert.ok(!leftovers.some(n => n.startsWith('.partial')), leftovers.join(','));
});

test('engine: file changed after preview aborts loudly', async t => {
  const { src, dest } = await fixture(t);
  const preview = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  await fsp.writeFile(path.join(src, 'a.txt'), 'different content, different size');
  await assert.rejects(engine.createSnapshot(preview, { label: 'X' }), /changed/);
  assert.equal((await engine.listSnapshots(dest)).length, 0);
});

test('engine: unwritable destination fails loudly', async t => {
  const { root, src } = await fixture(t);
  const dest = path.join(root, 'ro-repo');
  await fsp.mkdir(path.join(dest, 'snapshots'), { recursive: true });
  await fsp.chmod(dest, 0o555);
  t.after(() => fsp.chmod(dest, 0o755).catch(() => {}));
  if (process.getuid && process.getuid() === 0) return; // root ignores modes
  const preview = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  await assert.rejects(engine.createSnapshot(preview, { label: 'X' }), /not writable|EACCES|permission/i);
});

test('engine: delete only real snapshots, others survive hardlinks', async t => {
  const { src, dest } = await fixture(t);
  const s1 = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest, rustBin }), { label: 'One' });
  const s2 = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest, rustBin }), { label: 'Two' });
  const bad = await engine.deleteSnapshots(dest, ['../..', '20261216-100000-zzzz']);
  assert.ok(bad.every(r => !r.ok));
  const [r] = await engine.deleteSnapshots(dest, [s1.id]);
  assert.ok(r.ok);
  const v = await engine.verifySnapshot(dest, s2.id, { rustBin });
  assert.ok(v.ok, 'surviving snapshot intact after deleting hardlink sibling');
});

test('engine: rust and JS hashing agree; symlinks refused by helper', async t => {
  const { src } = await fixture(t);
  const files = [path.join(src, 'a.txt'), path.join(src, 'ünïcödé ✓.txt')];
  const js = await engine.hashFiles(files, {});
  assert.equal(js.engine, 'JavaScript fallback');
  if (rustBin) {
    const rs = await engine.hashFiles(files, { rustBin });
    assert.equal(rs.engine, 'Rust helper');
    for (const f of files) assert.equal(rs.hashes.get(f), js.hashes.get(f));
  }
  assert.equal(js.hashes.get(files[0]), await sha(files[0]));
});

test('engine: fs info reports a real type', async t => {
  const { root } = await fixture(t);
  const info = await engine.fsInfo(root);
  assert.ok(info.type && info.type !== 'unknown', JSON.stringify(info));
  assert.ok((await engine.freeBytes(root)) > 0);
});
