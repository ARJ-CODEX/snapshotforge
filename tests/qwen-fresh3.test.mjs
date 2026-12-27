import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');

/* Regression tests for the fresh3 review findings:
   B-1 export rename overwrite, M1 partial restore claim,
   M2 disk-full temporary-file cleanup claim, M3 lockfiles in dump. */

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-fresh3-'));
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

test('B-1: file swapped in during encryption is never overwritten', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'x.sfvault');
  await fsp.writeFile(out, 'OLD CONFIRMED');
  let swapped = false;
  await assert.rejects(
    engine.exportEncryptedArchive(dest, snap.id, out, 'password123', {
      overwrite: true,
      onProgress: async () => {
        if (!swapped) {
          swapped = true;
          await fsp.rm(out);
          await fsp.writeFile(out, 'NEW USER FILE');
        }
      },
    }), /changed during encryption/);
  assert.equal(await fsp.readFile(out, 'utf8'), 'NEW USER FILE');
  assert.deepEqual((await fsp.readdir(root)).filter(n => n.startsWith('.sfvault-')), []);
});

test('B-1: file appearing during encryption without confirmation survives', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'y.sfvault');
  let appeared = false;
  await assert.rejects(
    engine.exportEncryptedArchive(dest, snap.id, out, 'password123', {
      overwrite: false,
      onProgress: async () => {
        if (!appeared) { appeared = true; await fsp.writeFile(out, 'APPEARED'); }
      },
    }), /will not be overwritten/);
  assert.equal(await fsp.readFile(out, 'utf8'), 'APPEARED');
  assert.deepEqual((await fsp.readdir(root)).filter(n => n.startsWith('.sfvault-')), []);
});

test('B-1: confirmed unchanged file is replaced; archive verifies', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'z.sfvault');
  await fsp.writeFile(out, 'OLD CONFIRMED');
  const r = await engine.exportEncryptedArchive(dest, snap.id, out,
    'password123', { overwrite: true });
  assert.equal(r.path, out);
  assert.ok((await fsp.readFile(out, 'utf8')).startsWith('SFVAULT1'));
  const check = await engine.readEncryptedArchive(out, 'password123');
  assert.equal(check.manifest.id, snap.id);
  assert.deepEqual((await fsp.readdir(root)).filter(n => n.startsWith('.sfvault-')), []);
});

test('B-1: confirmed file deleted during encryption refuses, publishes nothing', async t => {
  const { root, dest, snap } = await fixture(t);
  const out = path.join(root, 'w.sfvault');
  await fsp.writeFile(out, 'OLD CONFIRMED');
  let deleted = false;
  await assert.rejects(
    engine.exportEncryptedArchive(dest, snap.id, out, 'password123', {
      overwrite: true,
      onProgress: async () => {
        if (!deleted) { deleted = true; await fsp.rm(out); }
      },
    }), /changed during encryption/);
  assert.equal(await fsp.lstat(out).catch(() => null), null);
});

test('M1: restore stopping partway reports partial counts, never success', async t => {
  const { root, dest, snap } = await fixture(t);
  const target = path.join(root, 'restore-here');
  await fsp.mkdir(target, { recursive: true });
  const plan = await engine.restorePreview(dest, snap.id, target);
  const signal = { cancelled: false };
  await assert.rejects(
    engine.restoreExecute(plan, {
      signal,
      onProgress: () => { signal.cancelled = true; },
    }), /Restore stopped after \d+ item\(s\) restored/);
});

test('M1: docs state partial-restore behavior, no blanket no-partial claim', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  for (const f of ['README.md', 'GUIDE.md', 'guide.js', 'RELEASE_NOTES.md']) {
    let text = fs.readFileSync(path.join(root, f), 'utf8');
    if (f === 'RELEASE_NOTES.md') text = text.split('\n---\n')[0];
    assert.ok(!/no partial restore/i.test(text), `${f} blanket claim`);
    assert.ok(/partial restore/i.test(text), `${f} partial wording`);
  }
});

test('M2: cleanup-failure paths name the leftover temporary file', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const engineSrc = fs.readFileSync(path.join(root, 'engine.js'), 'utf8');
  assert.ok(engineSrc.includes('temporary archive file ${tmp}'));
  assert.ok(engineSrc.includes('temporary restore file ${tmp}'));
  assert.ok(engineSrc.includes('The temporary file was removed; no archive was published.'));
  assert.ok(!engineSrc.includes('await fsp.rm(tmp, { force: true }).catch(() => {});\n    if (e && e.code === \'ENOSPC\')'));
});

test('M3: lockfiles exist and root versions match package.json', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.ok(fs.existsSync(path.join(root, 'rust', 'Cargo.lock')));
  assert.ok(fs.readFileSync(path.join(root, 'rust', 'Cargo.lock'), 'utf8').length > 0);
});
