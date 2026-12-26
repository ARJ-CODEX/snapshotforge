import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const engine = require('../engine.js');
const root = path.join(import.meta.dirname, '..');

async function fixture(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-hunt-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'data');
  const dest = path.join(dir, 'repo');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  return { dir, src, dest };
}

test('hardlink: mode/mtime-only change copies, previous snapshot untouched', async t => {
  const { src, dest } = await fixture(t);
  await fsp.chmod(path.join(src, 'a.txt'), 0o644);
  const s1 = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest }), { label: 'One' });
  const oldFile = path.join(s1.dir, 'data', '0-data', 'a.txt');
  const oldMtime = (await fsp.stat(oldFile)).mtimeMs;
  await fsp.chmod(path.join(src, 'a.txt'), 0o600);
  const past = new Date('2020-01-01T00:00:00Z');
  await fsp.utimes(path.join(src, 'a.txt'), past, past);
  const p2 = await engine.previewSnapshot({ sources: [src], dest });
  assert.equal(p2.totals.copiedFiles, 1, 'metadata change must not hardlink');
  assert.equal(p2.totals.linkedFiles, 0);
  const s2 = await engine.createSnapshot(p2, { label: 'Two' });
  assert.equal((await fsp.stat(oldFile)).mode & 0o777, 0o644,
    'previous snapshot mode must not be mutated through a hardlink');
  assert.equal((await fsp.stat(oldFile)).mtimeMs, oldMtime);
  assert.notEqual((await fsp.stat(oldFile)).ino,
    (await fsp.stat(path.join(s2.dir, 'data', '0-data', 'a.txt'))).ino);
  assert.equal((await fsp.stat(path.join(s2.dir, 'data', '0-data', 'a.txt'))).mode & 0o777, 0o600);
  assert.ok((await engine.verifySnapshot(dest, s1.id)).ok);
});

test('restore: failed copy leaves no partial file at the final path', async t => {
  const { dir, src, dest } = await fixture(t);
  const s = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest }), { label: 'R' });
  await fsp.writeFile(path.join(s.dir, 'data', '0-data', 'a.txt'), 'ALPHA');
  const target = path.join(dir, 'restore');
  await assert.rejects(
    engine.restoreExecute(await engine.restorePreview(dest, s.id, target), {}),
    /changed/);
  assert.ok(!fs.existsSync(path.join(target, '0-data', 'a.txt')),
    'corrupt partial must not masquerade as a restored file');
  const leftovers = await fsp.readdir(path.join(target, '0-data'));
  assert.ok(!leftovers.some(n => n.startsWith('.sf-restore-')), leftovers.join(','));
});

test('restore: target swapped to the destination after preview is refused', async t => {
  const { dir, src, dest } = await fixture(t);
  const s = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest }), { label: 'R' });
  const target = path.join(dir, 'restore');
  await fsp.mkdir(target);
  const plan = await engine.restorePreview(dest, s.id, target);
  await fsp.rm(target, { recursive: true });
  await fsp.symlink(dest, target);
  await assert.rejects(engine.restoreExecute(plan, {}), /changed|overlap/);
  assert.ok(!fs.existsSync(path.join(dest, '0-data')),
    'nothing may be restored into the snapshot destination');
});

test('create: destination swapped to a symlink after preview writes nothing outside', async t => {
  const { dir, src } = await fixture(t);
  const dest = path.join(dir, 'repo');
  const outside = path.join(dir, 'outside');
  await fsp.mkdir(outside);
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  await fsp.symlink(outside, dest);
  await assert.rejects(engine.createSnapshot(preview, { label: 'X' }),
    /changed|symbolic link/);
  assert.deepEqual(await fsp.readdir(outside), [],
    'guard must run before mkdir creates snapshots/ through the link');
});

test('verify: extra empty folder reported; crafted manifest refused cleanly', async t => {
  const { src, dest } = await fixture(t);
  const s = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest }), { label: 'V' });
  await fsp.mkdir(path.join(s.dir, 'data', '0-data', 'extra-dir'));
  const v = await engine.verifySnapshot(dest, s.id);
  assert.equal(v.ok, false);
  assert.ok(v.problems.some(p => p.problem === 'Unexpected extra folder'));
  assert.equal(v.problemCount, 1);
  const mp = path.join(s.dir, 'manifest.json');
  const man = JSON.parse(await fsp.readFile(mp, 'utf8'));
  man.entries.push({ src: 99, rel: 'evil.txt', type: 'file', size: 1,
    mode: 0o4755, mtimeMs: 0, sha256: '0'.repeat(64) });
  await fsp.writeFile(mp, JSON.stringify(man));
  await assert.rejects(engine.verifySnapshot(dest, s.id), /Invalid snapshot manifest/);
  await assert.rejects(engine.restorePreview(dest, s.id, '/tmp/sf-restore-x'),
    /Invalid snapshot manifest/);
});

test('paths: relative destination and nested canonical sources refused', async t => {
  const { dir, src, dest } = await fixture(t);
  await assert.rejects(engine.verifySnapshot('relative-dest', '20261216-100000-abc123'),
    /absolute/);
  await assert.rejects(engine.repoUsage('/'), /system location/);
  const inner = path.join(src, 'inner');
  await fsp.mkdir(inner);
  const linkParent = path.join(dir, 'linkparent');
  await fsp.symlink(dir, linkParent);
  await assert.rejects(
    engine.previewSnapshot({ sources: [src, path.join(linkParent, 'data', 'inner')], dest }),
    /contain one another/);
});

test('schedule: percent escaped for cron and systemd, newlines refused', () => {
  const s = core.scheduleSnippets({
    sources: ['/home/u/100%data'], dest: '/mnt/b%k', label: 'x%y', hour: 2, minute: 5,
  });
  assert.match(s.cron, /100\\%data/);
  assert.match(s.systemd, /100%%data/);
  assert.throws(
    () => core.scheduleSnippets({ sources: ['/a\nb'], dest: '/d', label: 'l' }),
    /control characters/);
});

test('compare: mode-only change counts as changed', () => {
  const a = { entries: [{ src: 0, rel: 'x', type: 'file', sha256: '1', mode: 0o644 }] };
  const b = { entries: [{ src: 0, rel: 'x', type: 'file', sha256: '1', mode: 0o600 }] };
  assert.equal(core.compareManifests(a, b).changed.length, 1);
});

test('renderer/main pins: modal dismiss settles, preview invalidated, no swallowed settings save, exact IPC guard', () => {
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /modalDismiss/);
  assert.match(app, /Form changed — run the dry-run preview again/);
  assert.doesNotMatch(app, /saveSettings\(state\.settings\)\.catch/);
  assert.match(app, /Settings could not be saved/);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /path\.basename\(filePath\) === 'index\.html'/);
  assert.match(main, /guardSender: guard/);
  assert.match(main, /setPermissionRequestHandler/);
});
