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

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-paid-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'data');
  const dest = path.join(root, 'repo');
  await fsp.mkdir(path.join(src, 'sub', 'node_modules'), { recursive: true });
  await fsp.mkdir(path.join(src, 'build', 'out'), { recursive: true });
  await fsp.mkdir(path.join(src, 'cache'), { recursive: true });
  await fsp.writeFile(path.join(src, 'keep.txt'), 'hello');
  await fsp.writeFile(path.join(src, 'debug.log'), 'noise');
  await fsp.writeFile(path.join(src, 'sub', 'report.pdf'), 'PDFDATA');
  await fsp.writeFile(path.join(src, 'sub', 'trace.log'), 'noise2');
  await fsp.writeFile(path.join(src, 'sub', 'node_modules', 'x.js'), 'junk');
  await fsp.writeFile(path.join(src, 'build', 'out', 'app.bin'), 'bin');
  await fsp.writeFile(path.join(src, 'cache', 'c.tmp'), 'tmp');
  await fsp.symlink('keep.txt', path.join(src, 'link.txt'));
  return { root, src, dest };
}
async function makeSnap(src, dest, excludes = ['*.log', 'node_modules', 'build/**']) {
  const preview = await engine.previewSnapshot({ sources: [src], dest, excludes });
  return { preview, snap: await engine.createSnapshot(preview, { label: 'Paid' }) };
}

test('excludes: glob matrix (depth, subtree, dir-only, ** positions)', () => {
  const comp = core.normalizeExcludes(
    ['*.log', 'node_modules', 'build/**', 'src/*.tmp', 'docs/**/draft-?.md',
     'cache/', '**/*.bak', '# comment', '']).map(core.compileExclude);
  const m = (rel, dir = false) => core.matchExclude(comp, rel, dir);
  assert.equal(m('a/b.log'), '*.log');
  assert.equal(m('x/node_modules/pkg/i.js'), 'node_modules');
  assert.equal(m('build', true), 'build/**');
  assert.equal(m('build/out/app.bin'), 'build/**');
  assert.equal(m('src/a.tmp'), 'src/*.tmp');
  assert.equal(m('src/sub/a.tmp'), null);
  assert.equal(m('docs/draft-1.md'), 'docs/**/draft-?.md');
  assert.equal(m('docs/a/b/draft-2.md'), 'docs/**/draft-?.md');
  assert.equal(m('cache', false), null);
  assert.equal(m('cache', true), 'cache/');
  assert.equal(m('x.bak'), '**/*.bak');
  assert.equal(m('a/b/c.bak'), '**/*.bak');
  assert.equal(m('keep.txt'), null);
  assert.equal(m('.', true), null);
  // Case-sensitive, and regex metacharacters are literal.
  const lit = core.normalizeExcludes(['a+b.txt', 'UPPER.log']).map(core.compileExclude);
  assert.equal(core.matchExclude(lit, 'a+b.txt', false), 'a+b.txt');
  assert.equal(core.matchExclude(lit, 'aab.txt', false), null);
  assert.equal(core.matchExclude(lit, 'upper.log', false), null);
});

test('excludes: hostile and over-cap patterns refused', () => {
  for (const bad of [['../x'], ['/abs/path'], ['a//b'], ['a/./b'], ['x'.repeat(513)],
                     ['bad\u0000pat'], [42], 'not-a-list-ok-as-string-is-lines']) {
    if (typeof bad === 'string') continue;
    assert.throws(() => core.normalizeExcludes(bad), /exclude|Invalid/i);
  }
  assert.throws(() => core.normalizeExcludes(
    Array.from({ length: 101 }, (_, i) => `p${i}`)), /At most 100/);
  assert.deepEqual(core.normalizeExcludes('*.log\n\n# note\nbuild/**'),
    ['*.log', 'build/**']);
});

test('excludes: dry-run reports, snapshot omits, manifest records', async t => {
  const { src, dest } = await fixture(t);
  const { preview, snap } = await makeSnap(src, dest);
  assert.equal(preview.totals.excluded, 4); // 2 logs, node_modules, build
  assert.ok(preview.excludedSamples.some(x => x.rel === 'debug.log'));
  const rels = snap.entries.map(e => e.rel);
  assert.ok(!rels.some(r => r.endsWith('.log') || r.includes('node_modules') ||
    r.startsWith('build')));
  assert.ok(rels.includes('keep.txt') && rels.includes('cache/c.tmp'));
  assert.deepEqual(snap.excludes, ['*.log', 'node_modules', 'build/**']);
  assert.equal((await engine.verifySnapshot(dest, snap.id)).ok, true);
  // Search must not find excluded files.
  assert.equal((await engine.searchSnapshots(dest, '.log')).total, 0);
});

test('retention tiers: exact daily/weekly/monthly kept set', () => {
  const now = Date.UTC(2026, 11, 27, 12); // Sunday
  const snaps = [];
  for (let d = 0; d < 90; d++) {
    const dt = new Date(now - d * 86400000);
    snaps.push({ id: dt.toISOString().slice(0, 10).replace(/-/g, '') + '-120000-aaaa',
      createdAt: dt.toISOString() });
  }
  const cand = core.pruneCandidatesTiered(snaps,
    { keepNewest: 1, daily: 7, weekly: 4, monthly: 3, now });
  const kept = snaps.filter(s => !cand.includes(s)).map(s => s.id.slice(0, 8));
  // 7 daily (Dec 21-27) already cover the newest of the last 4 weeks
  // except Dec 14/7 weeks and Nov/Oct month representatives.
  // Exact set: 7 daily (Dec 21-27), weekly representatives Dec 20/13/6
  // (weeks start Monday; Dec 27 is a Sunday), monthly Nov 30 + Oct 31.
  assert.deepEqual(kept, ['20261227', '20261226', '20261225', '20261224',
    '20261223', '20261222', '20261221', '20261220', '20261213', '20261206',
    '20261130', '20261031']);
  assert.equal(kept[0], '20261227'); // newest always kept
  assert.ok(cand.length > 70 && cand.length < 90);
  // Tiers off + keepNewest only behaves like the old policy.
  assert.equal(core.pruneCandidatesTiered(snaps, { keepNewest: 5, now }).length, 85);
  // Future snapshots are never tier-kept away from newest protection.
  const future = [{ id: '20270101-120000-aaaa', createdAt: '2027-01-01T12:00:00Z' },
    ...snaps];
  assert.ok(!core.pruneCandidatesTiered(future,
    { keepNewest: 1, daily: 7, now }).some(s => s.id.startsWith('20270101')));
});

test('profiles: validation, caps, duplicates, retention clamps', () => {
  const ok = core.cleanProfiles([{ name: 'Home', sources: ['/home/x'],
    dest: '/mnt/b', excludes: ['*.log'], retention: { daily: 99999, weekly: -3 } }]);
  assert.equal(ok[0].retention.daily, 3660);
  assert.equal(ok[0].retention.weekly, 0);
  assert.throws(() => core.cleanProfiles([{ name: 'A', sources: [], dest: '' },
    { name: 'a', sources: [], dest: '' }]), /Duplicate/);
  assert.throws(() => core.cleanProfiles(
    Array.from({ length: 51 }, (_, i) => ({ name: `P${i}`, sources: [], dest: '' }))),
    /At most 50/);
  assert.throws(() => core.cleanProfile({ name: 'X', sources: ['relative'], dest: '' }),
    /invalid source/);
  assert.throws(() => core.cleanProfile({ name: '', sources: [], dest: '' }), /needs a name/);
  assert.throws(() => core.cleanProfile({ name: 'X', sources: [], dest: '/b',
    excludes: ['../evil'] }), /Invalid exclude/);
});

test('search across snapshots + selective restore (file, folder, conflicts)', async t => {
  const { root, src, dest } = await fixture(t);
  const { snap } = await makeSnap(src, dest);
  await fsp.writeFile(path.join(src, 'sub', 'report-2026.pdf'), 'NEW');
  const second = await makeSnap(src, dest);
  const found = await engine.searchSnapshots(dest, 'REPORT');
  assert.equal(found.snapshotsSearched, 2);
  assert.equal(found.total, 3); // report.pdf x2 + report-2026.pdf
  await assert.rejects(engine.searchSnapshots(dest, '  '), /search text/);
  await assert.rejects(engine.searchSnapshots(dest, 'x'.repeat(201)), /search text/);

  const target = path.join(root, 'restore');
  const plan = await engine.restorePreview(dest, second.snap.id, target,
    ['0:sub/report.pdf']);
  assert.equal(plan.restoreFiles, 1);
  const r = await engine.restoreExecute(plan);
  assert.equal(r.restored, 1);
  assert.equal(await fsp.readFile(
    path.join(target, '0-data', 'sub', 'report.pdf'), 'utf8'), 'PDFDATA');
  assert.ok(!fs.existsSync(path.join(target, '0-data', 'keep.txt')));

  // Folder selection restores the subtree; existing file is skipped.
  const plan2 = await engine.restorePreview(dest, second.snap.id, target, ['0:sub']);
  const r2 = await engine.restoreExecute(plan2);
  assert.ok(r2.skippedExisting >= 1);
  assert.equal(await fsp.readFile(
    path.join(target, '0-data', 'sub', 'report-2026.pdf'), 'utf8'), 'NEW');
  assert.equal(await fsp.readFile(
    path.join(target, '0-data', 'sub', 'report.pdf'), 'utf8'), 'PDFDATA');

  await assert.rejects(engine.restorePreview(dest, snap.id,
    path.join(root, 'r2'), ['0:nope.txt']), /not in this snapshot/);
  await assert.rejects(engine.restorePreview(dest, snap.id,
    path.join(root, 'r2'), []), /at least one/);
  await assert.rejects(engine.restorePreview(dest, snap.id,
    path.join(root, 'r2'), ['../../etc/passwd']), /not in this snapshot/);
});

test('encrypted archive: round-trip byte-identical, read-back verified', async t => {
  const { root, src, dest } = await fixture(t);
  const { snap } = await makeSnap(src, dest);
  const arch = path.join(root, 'snap.sfvault');
  const out = await engine.exportEncryptedArchive(dest, snap.id, arch,
    'correct horse battery staple');
  assert.ok(out.bytes > 500);
  const raw = await fsp.readFile(arch);
  assert.ok(!raw.includes(Buffer.from('PDFDATA'))); // ciphertext, not plaintext
  assert.ok(!raw.includes(Buffer.from('correct horse')));
  const check = await engine.readEncryptedArchive(arch, 'correct horse battery staple');
  assert.equal(check.manifest.id, snap.id);
  const dest2 = path.join(root, 'repo2');
  const imp = await engine.importEncryptedArchive(dest2, arch,
    'correct horse battery staple');
  assert.equal(imp.id, snap.id);
  assert.equal((await engine.verifySnapshot(dest2, imp.id)).ok, true);
  const restored = path.join(imp.dir, 'data', '0-data', 'sub', 'report.pdf');
  assert.equal(await fsp.readFile(restored, 'utf8'), 'PDFDATA');
  assert.equal(await fsp.readlink(path.join(imp.dir, 'data', '0-data', 'link.txt')),
    'keep.txt');
  assert.ok(!fs.existsSync(path.join(dest2, '.sf-lock')));
});

test('encrypted archive: wrong password, tamper, truncation publish nothing', async t => {
  const { root, src, dest } = await fixture(t);
  const { snap } = await makeSnap(src, dest);
  const arch = path.join(root, 'snap.sfvault');
  await engine.exportEncryptedArchive(dest, snap.id, arch, 'correct horse battery');
  const dest2 = path.join(root, 'repo2');
  await assert.rejects(engine.importEncryptedArchive(dest2, arch, 'wrong password'),
    /Wrong archive password/);
  assert.deepEqual(await fsp.readdir(path.join(dest2, 'snapshots')), []);
  const buf = await fsp.readFile(arch);
  for (const [name, mutate] of [
    ['ciphertext', b => { b[b.length - 20] ^= 0xff; }],
    ['tag', b => { b[b.length - 1] ^= 0xff; }],
    ['header', b => { b[12] ^= 0x01; }],
  ]) {
    const copy = Buffer.from(buf); mutate(copy);
    const p = path.join(root, `${name}.sfvault`);
    await fsp.writeFile(p, copy);
    await assert.rejects(engine.importEncryptedArchive(
      path.join(root, `repo-${name}`), p, 'correct horse battery'),
      /Wrong archive password|damaged|not a SnapshotForge|header/);
  }
  const trunc = path.join(root, 'trunc.sfvault');
  await fsp.writeFile(trunc, buf.subarray(0, buf.length - 100));
  await assert.rejects(engine.importEncryptedArchive(
    path.join(root, 'repo-trunc'), trunc, 'correct horse battery'),
    /Wrong archive password|truncated|damaged/);
  // No partial folders left anywhere.
  for (const d of await fsp.readdir(root)) {
    if (d.startsWith('repo')) {
      const names = await fsp.readdir(path.join(root, d)).catch(() => []);
      assert.ok(!names.some(n => n.startsWith('.partial')), `${d}: ${names}`);
    }
  }
});

test('encrypted archive: refusals (short pw, overwrite, inside repo, symlink, existing)', async t => {
  const { root, src, dest } = await fixture(t);
  const { snap } = await makeSnap(src, dest);
  const arch = path.join(root, 'snap.sfvault');
  await assert.rejects(engine.exportEncryptedArchive(dest, snap.id, arch, 'short'),
    /at least 8/);
  await engine.exportEncryptedArchive(dest, snap.id, arch, 'correct horse battery');
  await assert.rejects(engine.exportEncryptedArchive(dest, snap.id, arch,
    'correct horse battery'), /already exists/);
  await assert.rejects(engine.exportEncryptedArchive(dest, snap.id,
    path.join(dest, 'snapshots', 'x.sfvault'), 'correct horse battery'),
    /inside the snapshots folder/);
  const link = path.join(root, 'link.sfvault');
  await fsp.symlink(arch, link);
  await assert.rejects(engine.importEncryptedArchive(
    path.join(root, 'repo2'), link, 'correct horse battery'), /symbolic link/);
  await assert.rejects(engine.importEncryptedArchive(dest, arch,
    'correct horse battery'), /already exists/);
  await assert.rejects(engine.importEncryptedArchive(
    path.join(root, 'repo3'), path.join(root, 'missing.sfvault'),
    'correct horse battery'), /not found/);
});

test('encrypted archive: cancel leaves no archive and no partial', async t => {
  const { root, src, dest } = await fixture(t);
  await fsp.writeFile(path.join(src, 'big.bin'), crypto.randomBytes(3 * 1024 * 1024));
  const { snap } = await makeSnap(src, dest, []);
  const arch = path.join(root, 'cancel.sfvault');
  const signal = { cancelled: false };
  await assert.rejects(engine.exportEncryptedArchive(dest, snap.id, arch,
    'correct horse battery', { signal,
      onProgress: () => { signal.cancelled = true; } }), /Cancelled/);
  assert.ok(!fs.existsSync(arch));
  assert.ok(!(await fsp.readdir(root)).some(n => n.startsWith('.sfvault-')));
  await engine.exportEncryptedArchive(dest, snap.id, arch, 'correct horse battery');
  const signal2 = { cancelled: false };
  await assert.rejects(engine.importEncryptedArchive(path.join(root, 'repo2'),
    arch, 'correct horse battery', { signal: signal2,
      onProgress: () => { signal2.cancelled = true; } }), /Cancelled/);
  const names = await fsp.readdir(path.join(root, 'repo2'));
  assert.ok(!names.some(n => n.startsWith('.partial')));
  assert.deepEqual(await fsp.readdir(path.join(root, 'repo2', 'snapshots')), []);
});

test('repo lock: live lock blocks, stale lock reclaimed, released after', async t => {
  const { src, dest } = await fixture(t);
  const { snap } = await makeSnap(src, dest);
  const lockPath = path.join(dest, '.sf-lock');
  await fsp.writeFile(lockPath, JSON.stringify(
    { pid: process.pid, token: 'x', at: new Date().toISOString() }));
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  await assert.rejects(engine.createSnapshot(preview, { label: 'Blocked' }),
    /already writing/);
  const del = await engine.deleteSnapshots(dest, [snap.id]);
  assert.equal(del[0].ok, false);
  assert.match(del[0].error, /already writing/);
  assert.ok(fs.existsSync(snap.dir)); // nothing deleted under a live lock
  await fsp.writeFile(lockPath, JSON.stringify(
    { pid: 999999, token: 'x', at: new Date().toISOString() }));
  const snap2 = await engine.createSnapshot(preview, { label: 'Reclaimed' });
  assert.ok(snap2.id);
  assert.ok(!fs.existsSync(lockPath));
});

test('manifest validation: crafted excludes/traversal refused', async t => {
  const { src, dest } = await fixture(t);
  const { snap } = await makeSnap(src, dest);
  const manifest = JSON.parse(await fsp.readFile(
    path.join(snap.dir, 'manifest.json'), 'utf8'));
  assert.throws(() => engine.validateManifest(
    { ...manifest, excludes: ['../evil'] }), /Invalid snapshot manifest/);
  assert.throws(() => engine.validateManifest(
    { ...manifest, excludes: ['*.log', '*.log'] }), /Invalid snapshot manifest/);
  const evil = JSON.parse(JSON.stringify(manifest));
  evil.entries.push({ src: 0, rel: '../escape.txt', type: 'file', size: 1,
    mode: 0o644, mtimeMs: 0, sha256: '0'.repeat(64) });
  evil.totals.files++; evil.totals.bytes++; evil.totals.copiedBytes++;
  assert.throws(() => engine.validateManifest(evil), /Invalid snapshot manifest/);
});

test('schedule snippets carry excludes, quoted and percent-safe', () => {
  const r = core.scheduleSnippets({ sources: ['/home/a b'], dest: '/mnt/b%k',
    excludes: ['*.log', "it's"], label: 'Daily' });
  assert.match(r.command, /--exclude '\*\.log'/);
  assert.match(r.command, /--exclude 'it'\\''s'/);
  assert.ok(r.cron.includes('\\%'));
  assert.ok(r.systemd.includes('%%'));
  assert.equal((r.command.match(/--exclude/g) || []).length, 2);
});

test('fuzz: random exclude patterns never crash and excluded never snapshot', async t => {
  const { src, dest } = await fixture(t);
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const chars = 'abc/*.?_-';
  for (let i = 0; i < 300; i++) {
    const pat = Array.from({ length: 1 + Math.floor(rnd() * 10) },
      () => chars[Math.floor(rnd() * chars.length)]).join('');
    try {
      const comp = core.normalizeExcludes([pat]).map(core.compileExclude);
      core.matchExclude(comp, 'sub/report.pdf', false);
    } catch (e) { assert.match(e.message, /Exclude|Invalid/); }
  }
  const preview = await engine.previewSnapshot({ sources: [src], dest,
    excludes: ['**'] });
  assert.equal(preview.totals.files, 0);
  assert.ok(preview.totals.excluded >= 3);
});

test('wiring: IPC, views, password handling, no byline, icons preserved', async () => {
  const read = f => fs.readFileSync(path.join(process.cwd(), f), 'utf8');
  const main = read('main.js'), app = read('app.js'), preload = read('preload.js');
  for (const ch of ['sf:search', 'sf:export-encrypted', 'sf:import-encrypted']) {
    assert.ok(main.includes(ch) && preload.includes(ch), ch);
  }
  assert.ok(main.includes("'--exclude'"));
  assert.ok(!/password.*settings|settings.*password/i.test(main));
  for (const view of ['viewSearch', 'profileSave', 'excludesInput',
                      'keepDaily', 'doExportEncrypted', 'doImportEncrypted']) {
    assert.ok(app.includes(view), view);
  }
  assert.ok(app.includes('type="password"'));
  const index = read('index.html');
  assert.equal((index.match(/arj-links/g) || []).length, 1);
  assert.ok(index.includes('© A.R.J'));
  for (const f of ['app.js', 'main.js', 'engine.js', 'core.js', 'index.html',
                   'README.md', 'GUIDE.md', 'guide.js', 'CHANGELOG.md',
                   'RELEASE_NOTES.md', 'package.json']) {
    assert.ok(!/by A\.R\.J/i.test(read(f)), `${f} must not contain the byline`);
  }
});
