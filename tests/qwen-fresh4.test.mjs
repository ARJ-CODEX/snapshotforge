import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');

/* Regression tests for the fresh4 review findings:
   B-1 export publish failure destroys the confirmed original,
   M1 progress/cancel only visible in the Create view,
   M2 restore had no free-space precheck. */

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-fresh4-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'data');
  const dest = path.join(root, 'repo');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'a.txt'), 'hello');
  await fsp.writeFile(path.join(src, 'b.txt'), 'world');
  const snap = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest }), { label: 'one' });
  return { root, src, dest, snap };
}

test('B-1: publish failure with intruder in slot preserves original, named', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'x.sfvault');
  await fsp.writeFile(out, 'OLD CONFIRMED ORIGINAL');
  const origLink = fsp.link;
  fsp.link = async (a, b) => {
    if (String(a).includes('.sfvault-') && !String(a).includes('replaced')) {
      await fsp.writeFile(out, 'INTRUDER');
      const e = new Error('simulated publish link failure'); e.code = 'EIO';
      throw e;
    }
    return origLink(a, b);
  };
  t.after(() => { fsp.link = origLink; });
  await assert.rejects(
    engine.exportEncryptedArchive(dest, snap.id, out, 'password123',
      { overwrite: true }),
    /original file was not destroyed: it is preserved at .*\.sfvault-replaced-/);
  assert.equal(await fsp.readFile(out, 'utf8'), 'INTRUDER');
  const leftovers = (await fsp.readdir(root))
    .filter(n => n.startsWith('.sfvault-replaced-'));
  assert.equal(leftovers.length, 1);
  assert.equal(await fsp.readFile(path.join(root, leftovers[0]), 'utf8'),
    'OLD CONFIRMED ORIGINAL');
});

test('B-1: publish failure with free slot restores original in place', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'y.sfvault');
  await fsp.writeFile(out, 'OLD CONFIRMED ORIGINAL');
  const origLink = fsp.link;
  let failed = false;
  fsp.link = async (a, b) => {
    if (!failed && String(a).includes('.sfvault-') &&
        !String(a).includes('replaced')) {
      failed = true;
      const e = new Error('simulated publish link failure'); e.code = 'EIO';
      throw e;
    }
    return origLink(a, b);
  };
  t.after(() => { fsp.link = origLink; });
  await assert.rejects(
    engine.exportEncryptedArchive(dest, snap.id, out, 'password123',
      { overwrite: true }), /simulated publish link failure/);
  assert.equal(await fsp.readFile(out, 'utf8'), 'OLD CONFIRMED ORIGINAL');
  assert.deepEqual((await fsp.readdir(root)).filter(n => n.startsWith('.sfvault-')), []);
});

test('M1: job progress and Cancel live outside routed views', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  // Exactly one job area / cancel button, in index.html above #content,
  // so render() of any view cannot remove progress or Cancel.
  assert.equal(index.split('id="jobArea"').length - 1, 1);
  assert.equal(index.split('id="cancelBtn"').length - 1, 1);
  assert.ok(index.indexOf('id="jobArea"') < index.indexOf('id="content"'));
  assert.ok(!app.includes('id="jobArea"') && !app.includes('id="cancelBtn"'));
  assert.ok(app.includes("$('#cancelBtn').onclick = () => api.cancel();"));
  assert.ok(app.includes('area.hidden = !busy'));
});

test('M1: export read-back verification reports progress and honours cancel', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'z.sfvault');
  const phases = [];
  await engine.exportEncryptedArchive(dest, snap.id, out, 'password123', {
    onProgress: (done, total, rel) => phases.push(rel),
  });
  assert.ok(phases.some(r => r.startsWith('verifying ')),
    `read-back progress missing: ${phases.join(',')}`);
  const out2 = path.join(root, 'z2.sfvault');
  const signal = { cancelled: false };
  await assert.rejects(engine.exportEncryptedArchive(dest, snap.id, out2,
    'password123', {
      signal,
      onProgress: (done, total, rel) => {
        if (rel.startsWith('verifying ')) signal.cancelled = true;
      },
    }), /cancel/i);
  assert.equal(await fsp.lstat(out2).catch(() => null), null);
});

test('M2: restore preview reports free space and needed bytes', async t => {
  const { root, dest, snap } = await fixture(t);
  const target = path.join(root, 'restore-here');
  await fsp.mkdir(target, { recursive: true });
  const plan = await engine.restorePreview(dest, snap.id, target);
  assert.equal(typeof plan.freeBytes, 'number');
  assert.ok(plan.neededBytes >= plan.restoreBytes + 1024 * 1024);
  assert.equal(plan.enoughSpace, plan.freeBytes >= plan.neededBytes);
});

test('M2: restore execute refuses before writing when space is short', async t => {
  const { root, dest, snap } = await fixture(t);
  const target = path.join(root, 'restore-full');
  await fsp.mkdir(target, { recursive: true });
  const plan = await engine.restorePreview(dest, snap.id, target);
  const origStatfs = fsp.statfs;
  fsp.statfs = async () => ({ bavail: 1, bsize: 4096, type: 0 });
  t.after(() => { fsp.statfs = origStatfs; });
  await assert.rejects(engine.restoreExecute(plan, {}),
    /Not enough free space at the restore location.*Nothing was restored/s);
  assert.deepEqual(await fsp.readdir(target), []);
  fsp.statfs = origStatfs;
  const r = await engine.restoreExecute(
    await engine.restorePreview(dest, snap.id, target), {});
  assert.ok(r.restored >= 2);
  const engineSrc = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'engine.js'),
    'utf8');
  assert.ok(engineSrc.includes('Not enough free space at the restore location'));
  assert.ok(engineSrc.includes('Nothing was restored. Free space'));
  // Space checks include manifest / per-entry allocation everywhere.
  assert.ok(engineSrc.includes('manifestBuf.length + 16 * 1024 * 1024'));
  assert.ok(engineSrc.includes('manifest.entries.length * 4096'));
  assert.ok(!engineSrc.includes('length * 256'));
});
