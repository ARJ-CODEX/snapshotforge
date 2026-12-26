import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');
const core = require('../core.js');
const root = path.join(import.meta.dirname, '..');

async function fixture(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-hunt3-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
  const src = path.join(dir, 'data');
  const dest = path.join(dir, 'repo');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  await fsp.writeFile(path.join(src, 'sub', 'b.txt'), 'beta');
  return { dir, src, dest };
}
const snap = async (src, dest) =>
  engine.createSnapshot(await engine.previewSnapshot({ sources: [src], dest }), { label: 'One' });

/* Qwen fresh2 clean re-review Blocker 1: restore chmod/utimes'ed folders
   that already existed at the target. */
test('self-hunt3: restore never changes mode/mtime of pre-existing folders', async t => {
  const { dir, src, dest } = await fixture(t);
  await fsp.chmod(path.join(src, 'sub'), 0o500);
  const snapTime = new Date('1999-01-01T00:00:00Z');
  await fsp.utimes(path.join(src, 'sub'), snapTime, snapTime);
  const s = await snap(src, dest);
  const target = path.join(dir, 'restore');
  const existingSub = path.join(target, '0-data', 'sub');
  await fsp.mkdir(existingSub, { recursive: true });
  await fsp.chmod(existingSub, 0o755);
  const old = new Date('2001-02-03T04:05:06Z');
  await fsp.utimes(existingSub, old, old);
  const plan = await engine.restorePreview(dest, s.id, target);
  const r = await engine.restoreExecute(plan, {});
  assert.equal(r.restored, 2);
  const st = await fsp.stat(existingSub);
  assert.equal(st.mode & 0o777, 0o755, 'pre-existing folder mode untouched');
  /* Adding restored files inside naturally bumps mtime to now; it must
     not be reset to the snapshot's recorded 1999 mtime. */
  assert.ok(Math.abs(st.mtimeMs - snapTime.getTime()) > 86400000,
    'pre-existing folder mtime not reset to snapshot time');
  await fsp.chmod(path.join(src, 'sub'), 0o755);
});

/* Blocker 2: schedule snippets must run without a display. */
test('self-hunt3: schedule snippets carry headless ozone switch', () => {
  const s = core.scheduleSnippets({ sources: ['/home/u/docs'], dest: '/mnt/b', hour: 2, minute: 5 });
  assert.match(s.cron, /snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot/);
  assert.match(s.systemd, /ExecStart=\/usr\/bin\/snapshotforge --ozone-platform=headless --disable-gpu --create-snapshot/);
  assert.match(s.command, /--ozone-platform=headless/);
});

test('self-hunt3: main.js filters Electron switches before headless parsing', async t => {
  const { dir, src, dest } = await fixture(t);
  const res = spawnSync(process.execPath,
    [path.join(root, 'main.js'), '--ozone-platform=headless', '--disable-gpu',
     '--create-snapshot', '--source', src, '--dest', dest, '--label', 'Sched'],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Snapshot .* created/);
  assert.ok(fs.existsSync(path.join(dest, 'snapshots')));
  void dir;
});

/* Blocker 3: no rename-overwrite fallback in restore publish. */
test('self-hunt3: copyVerifiedAtomic never overwrites an existing file', async t => {
  const { dir } = await fixture(t);
  const srcFile = path.join(dir, 'src.txt');
  const dstFile = path.join(dir, 'dst.txt');
  await fsp.writeFile(srcFile, 'new content');
  await fsp.writeFile(dstFile, 'original');
  const hash = crypto.createHash('sha256').update('new content').digest('hex');
  assert.equal(await engine.copyVerifiedAtomic(srcFile, dstFile, hash), false);
  assert.equal(await fsp.readFile(dstFile, 'utf8'), 'original');
  const dst2 = path.join(dir, 'dst2.txt');
  assert.equal(await engine.copyVerifiedAtomic(srcFile, dst2, hash), true);
  assert.equal(await fsp.readFile(dst2, 'utf8'), 'new content');
  const engineSrc = await fsp.readFile(path.join(root, 'engine.js'), 'utf8');
  assert.ok(!engineSrc.includes('fsp.rename(tmp, dstFile)'),
    'rename-overwrite fallback must stay gone');
});
