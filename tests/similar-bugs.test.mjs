import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');
const root = path.join(import.meta.dirname, '..');

test('spawn: hanging hash helper with pipe-holding grandchild falls back, no orphan', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-proc-'));
  const pidFile = path.join(dir, 'pid');
  const bin = path.join(dir, 'fake-hash');
  await fsp.writeFile(bin,
    `#!/bin/sh\nsleep 30 & echo $! > ${pidFile}\nwait\n`, { mode: 0o755 });
  const file = path.join(dir, 'a.txt');
  await fsp.writeFile(file, 'alpha');
  const start = Date.now();
  const { hashes, engine: used } = await engine.hashFiles([file],
    { rustBin: bin, idleTimeoutMs: 600 });
  assert.ok(Date.now() - start < 8000, 'hashing settled in bounded time');
  assert.equal(used, 'JavaScript fallback');
  assert.equal(hashes.get(file),
    crypto.createHash('sha256').update('alpha').digest('hex'));
  const pid = Number(await fsp.readFile(pidFile, 'utf8'));
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail(`grandchild ${pid} still alive (orphaned)`);
});

test('path guard: pseudo-filesystem and symlink escapes are refused', async () => {
  assert.throws(() => engine.validatePaths(['/home/user/Documents'], '/proc/evil'),
    /\/proc/);
  assert.throws(() => engine.validatePaths(['/sys/kernel'], '/home/user/repo'),
    /\/proc/);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-path-'));
  const src = path.join(dir, 'data');
  await fsp.mkdir(src);
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  // Destination reached through a symlink into a pseudo-filesystem.
  const link = path.join(dir, 'link');
  await fsp.symlink('/proc', link);
  await assert.rejects(
    () => engine.previewSnapshot({ sources: [src], dest: path.join(link, 'repo') }),
    /system location|\/proc/);
  // '..' traversal into /sys after lexical resolution.
  await assert.rejects(
    () => engine.previewSnapshot({ sources: [src], dest: path.join(dir, '..', '..', 'sys', 'repo') }),
    /\/proc|system location/);
});

test('path guard: symlinked snapshots folder cannot redirect delete outside', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-del-'));
  const src = path.join(dir, 'data');
  const dest = path.join(dir, 'repo');
  await fsp.mkdir(src);
  await fsp.writeFile(path.join(src, 'a.txt'), 'alpha');
  const preview = await engine.previewSnapshot({ sources: [src], dest });
  const snap = await engine.createSnapshot(preview, { label: 'Keep' });
  // Replace snapshots/ with a symlink to an outside folder holding a
  // planted snapshot-shaped directory.
  const outside = path.join(dir, 'outside');
  const planted = path.join(outside, snap.id);
  await fsp.mkdir(planted, { recursive: true });
  await fsp.copyFile(path.join(snap.dir, 'manifest.json'),
    path.join(planted, 'manifest.json'));
  await fsp.writeFile(path.join(planted, 'precious.txt'), 'do not delete');
  await fsp.rm(path.join(dest, 'snapshots'), { recursive: true });
  await fsp.symlink(outside, path.join(dest, 'snapshots'));
  const results = await engine.deleteSnapshots(dest, [snap.id]);
  assert.equal(results[0].ok, false);
  assert.equal(await fsp.readFile(path.join(planted, 'precious.txt'), 'utf8'),
    'do not delete');
  await assert.rejects(() => engine.verifySnapshot(dest, snap.id), /symbolic link|outside/);
});

test('CSP: strict style-src kept, no inline style attributes in renderer', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /style-src 'self'/);
  assert.doesNotMatch(html, /unsafe-inline/);
  for (const f of ['app.js', 'guide.js', 'index.html']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(src, /\sstyle="/, `${f} must use stylesheet classes, not style attributes`);
  }
  // Progress bar width goes through CSSOM, which CSP allows.
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /bar\.style\.width/);
});
