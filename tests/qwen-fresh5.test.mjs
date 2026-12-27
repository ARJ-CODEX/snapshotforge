import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');

/* Regression tests for the fresh5 review findings:
   Rust hash helper froze progress and was idle-killed on huge files,
   Cancel during snapshot deletion was dead, and no-hardlink copies
   removed/reported by name without ownership proof. */

async function fixture(t, files = 2) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-fresh5-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'data');
  const dest = path.join(root, 'repo');
  await fsp.mkdir(src, { recursive: true });
  for (let i = 0; i < files; i++) {
    await fsp.writeFile(path.join(src, `f${i}.txt`), `content-${i}`);
  }
  const snap = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [src], dest }), { label: 'one' });
  return { root, src, dest, snap };
}

async function fakeHelper(t, root, body) {
  const bin = path.join(root, 'fake-hash');
  await fsp.writeFile(bin, `#!/usr/bin/env node\n${body}\n`);
  await fsp.chmod(bin, 0o755);
  return bin;
}
const HASH_BODY = `
const fs=require('fs'),crypto=require('crypto');
let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',async()=>{
  const paths=input.split('\\0').filter(Boolean);
  for(const p of paths){
    const h=crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    console.log(JSON.stringify({path:p,hash:h}));
  }
});`;

test('rust hash: heartbeating helper is not idle-killed on a long hash', async t => {
  const { root, src } = await fixture(t);
  const bin = await fakeHelper(t, root, `
const fs=require('fs'),crypto=require('crypto');
let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
  const paths=input.split('\\0').filter(Boolean);
  let beats=0;
  const iv=setInterval(()=>{ console.log(JSON.stringify({heartbeat:true}));
    if(++beats>=12){ clearInterval(iv);
      for(const p of paths){ const h=crypto.createHash('sha256')
        .update(fs.readFileSync(p)).digest('hex');
        console.log(JSON.stringify({path:p,hash:h})); } } },100);
});`);
  const files = [path.join(src, 'f0.txt'), path.join(src, 'f1.txt')];
  const progress = [];
  const r = await engine.hashFiles(files, {
    rustBin: bin, idleTimeoutMs: 400,
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.equal(r.engine, 'Rust helper');
  assert.equal(r.hashes.size, 2);
  assert.ok(progress.length >= 1, 'progress reported during rust hashing');
});

test('rust hash: silent frozen helper is killed and JS fallback is correct', async t => {
  const { root, src } = await fixture(t);
  const pidFile = path.join(root, 'helper.pid');
  const bin = await fakeHelper(t, root, `
require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.resume(); setTimeout(()=>{}, 30000);`);
  const file = path.join(src, 'f0.txt');
  const started = Date.now();
  const r = await engine.hashFiles([file], { rustBin: bin, idleTimeoutMs: 300 });
  assert.equal(r.engine, 'JavaScript fallback');
  assert.ok(Date.now() - started < 5000, 'did not hang on frozen helper');
  const expected = crypto.createHash('sha256')
    .update(await fsp.readFile(file)).digest('hex');
  assert.equal(r.hashes.get(file), expected);
  const pid = Number(await fsp.readFile(pidFile, 'utf8'));
  await new Promise(res => setTimeout(res, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'no orphan helper');
});

test('rust hash: results stream with incremental progress', async t => {
  const { root, src } = await fixture(t);
  const bin = await fakeHelper(t, root, `
const fs=require('fs'),crypto=require('crypto');
let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',async()=>{
  const paths=input.split('\\0').filter(Boolean);
  for(const p of paths){ const h=crypto.createHash('sha256')
      .update(fs.readFileSync(p)).digest('hex');
    console.log(JSON.stringify({path:p,hash:h}));
    await new Promise(r=>setTimeout(r,250)); }
});`);
  const seen = [];
  const r = await engine.hashFiles(
    [path.join(src, 'f0.txt'), path.join(src, 'f1.txt')],
    { rustBin: bin, idleTimeoutMs: 5000,
      onProgress: done => seen.push(done) });
  assert.equal(r.engine, 'Rust helper');
  assert.deepEqual(seen, [1, 2]);
});

test('delete: pre-cancelled signal attempts nothing', async t => {
  const { dest, snap } = await fixture(t);
  const results = await engine.deleteSnapshots(dest, [snap.id],
    { signal: { cancelled: true } });
  assert.equal(results[0].ok, false);
  assert.equal(results[0].cancelled, true);
  assert.match(results[0].error, /Not attempted/);
  const listed = await engine.listSnapshots(dest);
  assert.equal(listed.length, 1, 'snapshot untouched');
});

test('delete: cancel mid-delete preserves named remainder, skips rest', async t => {
  const { dest, snap } = await fixture(t, 300);
  const snap2 = await engine.createSnapshot(
    await engine.previewSnapshot({ sources: [path.join(dest, '..', 'data')], dest }),
    { label: 'two' });
  const signal = { cancelled: false };
  const results = await engine.deleteSnapshots(dest, [snap.id, snap2.id], {
    signal,
    onProgress: done => { if (done >= 5) signal.cancelled = true; },
  });
  assert.equal(results[0].ok, false);
  assert.equal(results[0].cancelled, true);
  assert.match(results[0].error, /\.deleting-/);
  assert.equal(results[1].cancelled, true);
  assert.match(results[1].error, /Not attempted/);
  const names = await fsp.readdir(path.join(dest, 'snapshots'));
  assert.ok(names.some(n => n.startsWith('.deleting-')), 'remainder preserved');
  const listed = await engine.listSnapshots(dest);
  assert.deepEqual(listed.map(s => s.id), [snap2.id],
    'half-deleted snapshot no longer listed, other untouched');
});

test('delete: normal delete still removes fully with progress', async t => {
  const { dest, snap } = await fixture(t, 20);
  const seen = [];
  const results = await engine.deleteSnapshots(dest, [snap.id],
    { onProgress: (done, total) => seen.push([done, total]) });
  assert.equal(results[0].ok, true);
  assert.ok(results[0].removedEntries >= 20);
  assert.ok(seen.length > 1, 'progress reported');
  assert.equal((await engine.listSnapshots(dest)).length, 0);
  const names = await fsp.readdir(path.join(dest, 'snapshots'));
  assert.ok(!names.some(n => n.startsWith('.deleting-')));
});

test('ownership: swap mid-copy is refused, intruder untouched', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-own-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const srcFile = path.join(root, 'src.bin');
  const dstFile = path.join(root, 'dst.bin');
  const intruder = path.join(root, 'intruder.bin');
  await fsp.writeFile(srcFile, Buffer.alloc(48 * 1024 * 1024, 3));
  await fsp.writeFile(intruder, 'INTRUDER-CONTENT');
  const copy = engine.exclusiveCopy(srcFile, dstFile, null);
  // Swap the destination path as soon as our file appears there.
  for (let i = 0; i < 10000 && !fs.existsSync(dstFile); i++) {
    await new Promise(r => setTimeout(r, 1));
  }
  fs.renameSync(intruder, dstFile);
  await assert.rejects(copy, e => e.code === 'OWNERSHIP_LOST');
  assert.equal(await fsp.readFile(dstFile, 'utf8'), 'INTRUDER-CONTENT');
});

test('ownership: cancel after swap never deletes the intruder', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-own2-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const srcFile = path.join(root, 'src.bin');
  const dstFile = path.join(root, 'dst.bin');
  const intruder = path.join(root, 'intruder.bin');
  await fsp.writeFile(srcFile, Buffer.alloc(48 * 1024 * 1024, 4));
  await fsp.writeFile(intruder, 'INTRUDER-CONTENT');
  const signal = { cancelled: false };
  const copy = engine.exclusiveCopy(srcFile, dstFile, signal);
  for (let i = 0; i < 10000 && !fs.existsSync(dstFile); i++) {
    await new Promise(r => setTimeout(r, 1));
  }
  fs.renameSync(intruder, dstFile);
  signal.cancelled = true;
  await assert.rejects(copy);
  assert.equal(await fsp.readFile(dstFile, 'utf8'), 'INTRUDER-CONTENT');
});

test('ownership: cancel without swap removes only our partial', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-own3-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const srcFile = path.join(root, 'src.bin');
  const dstFile = path.join(root, 'dst.bin');
  await fsp.writeFile(srcFile, Buffer.alloc(48 * 1024 * 1024, 5));
  const signal = { cancelled: false };
  const copy = engine.exclusiveCopy(srcFile, dstFile, signal);
  for (let i = 0; i < 10000 && !fs.existsSync(dstFile); i++) {
    await new Promise(r => setTimeout(r, 1));
  }
  signal.cancelled = true;
  await assert.rejects(copy, /Cancelled/);
  assert.equal(fs.existsSync(dstFile), false, 'own partial cleaned');
});

test('ownership: no-hardlink restore copy works and skips existing', async t => {
  const { root, src } = await fixture(t);
  const srcFile = path.join(src, 'f0.txt');
  const hash = crypto.createHash('sha256')
    .update(await fsp.readFile(srcFile)).digest('hex');
  const origLink = fsp.link;
  fsp.link = async () => {
    const e = new Error('no hardlinks'); e.code = 'EPERM'; throw e;
  };
  t.after(() => { fsp.link = origLink; });
  const dst = path.join(root, 'restored.txt');
  assert.equal(await engine.copyVerifiedAtomic(srcFile, dst, hash, null), true);
  assert.equal(await fsp.readFile(dst, 'utf8'), 'content-0');
  assert.equal(await engine.copyVerifiedAtomic(srcFile, dst, hash, null), false,
    'existing destination skipped, never overwritten');
  assert.equal(await fsp.readFile(dst, 'utf8'), 'content-0');
});

test('rust hash: real helper exits promptly after streaming results', async t => {
  const { src } = await fixture(t);
  const bin = new URL('../bin/snapshotforge-hash', import.meta.url).pathname;
  if (!fs.existsSync(bin)) { t.skip('helper not built'); return; }
  const started = Date.now();
  const r = await engine.hashFiles(
    [path.join(src, 'f0.txt'), path.join(src, 'f1.txt')],
    { rustBin: bin, idleTimeoutMs: 10000 });
  assert.equal(r.engine, 'Rust helper');
  assert.ok(Date.now() - started < 5000,
    'helper must exit after results, not hang on its writer');
});

test('wiring: delete IPC passes signal+progress, rust heartbeats', async () => {
  const main = await fsp.readFile(new URL('../main.js', import.meta.url), 'utf8');
  assert.match(main, /deleteSnapshots\(dest, ids,\s*\{ signal, onProgress: progress\('Deleting'\) \}\)/);
  const rust = await fsp.readFile(
    new URL('../rust/src/main.rs', import.meta.url), 'utf8');
  assert.match(rust, /heartbeat/);
  assert.match(rust, /mpsc::channel/);
  const engineSrc = await fsp.readFile(
    new URL('../engine.js', import.meta.url), 'utf8');
  assert.ok(!engineSrc.includes('COPYFILE_EXCL'),
    'no copyFile-by-name publish paths remain');
});
