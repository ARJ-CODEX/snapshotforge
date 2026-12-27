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

/* Regression tests for the fresh5-review (1.0.10) findings:
   - stale preview race: editing the Create form while a dry-run scan
     was in flight let the finished scan resurrect a plan describing
     the old form values, and Create would use it;
   - encrypted import crash / false success: a file write stream whose
     open/write failed asynchronously (name too long, disk full) had no
     error listener attached up front, so the error either crashed the
     process as an unhandled 'error' event or was swallowed and import
     published a snapshot whose file was never written. */

const PASSWORD = 'password123';

function craftedArchive(root, { rel, content }) {
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const manifest = {
    version: 1, id: '20261227-120000-abcdef', label: 'crafted', notes: '',
    createdAt: new Date().toISOString(), sources: ['/tmp/src'],
    previousId: null, excludes: [], fsType: 'ext4', unencrypted: true,
    totals: { files: 1, dirs: 1, symlinks: 0, bytes: content.length,
      copiedBytes: content.length, linkedBytes: 0, copiedFiles: 1, linkedFiles: 0 },
    entries: [
      { src: 0, rel: '.', type: 'dir', mode: 0o755, mtimeMs: Date.now() },
      { src: 0, rel, type: 'file', mode: 0o644, mtimeMs: Date.now(),
        size: content.length, sha256: sha },
    ],
  };
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(PASSWORD, salt, 32,
    { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const mb = Buffer.from(JSON.stringify(manifest));
  const len = Buffer.alloc(4); len.writeUInt32BE(mb.length);
  const body = Buffer.concat([cipher.update(len), cipher.update(mb),
    cipher.update(content), cipher.final()]);
  const header = `SFVAULT1\n${JSON.stringify({
    version: 1, kdf: 'scrypt', N: 32768, r: 8, p: 1,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    snapshotId: manifest.id, createdAt: new Date().toISOString(),
  })}\n`;
  const arch = path.join(root, 'crafted.sfvault');
  fs.writeFileSync(arch,
    Buffer.concat([Buffer.from(header), body, cipher.getAuthTag()]));
  return arch;
}

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sf-fresh6-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return root;
}

test('import: small file with unwritable name rejects, publishes nothing', async t => {
  const root = await fixture(t);
  const arch = craftedArchive(root,
    { rel: `${'a'.repeat(300)}.txt`, content: Buffer.from('hello') });
  const dest = path.join(root, 'repo');
  await assert.rejects(engine.importEncryptedArchive(dest, arch, PASSWORD),
    /ENAMETOOLONG|name too long/i);
  const snaps = await fsp.readdir(path.join(dest, 'snapshots')).catch(() => []);
  assert.deepEqual(snaps, [], 'no snapshot may be published');
  const leftovers = (await fsp.readdir(dest)).filter(n => n.startsWith('.partial'));
  assert.deepEqual(leftovers, [], 'partial import folder must be removed');
});

test('import: large file with unwritable name rejects without crashing', async t => {
  const root = await fixture(t);
  const arch = craftedArchive(root,
    { rel: `${'b'.repeat(300)}.bin`, content: Buffer.alloc(4 * 1024 * 1024, 65) });
  await assert.rejects(
    engine.importEncryptedArchive(path.join(root, 'repo'), arch, PASSWORD),
    /ENAMETOOLONG|name too long/i);
});

test('import: sink write failure (ENOSPC) rejects instead of false success', async t => {
  const root = await fixture(t);
  const arch = craftedArchive(root,
    { rel: 'ok.txt', content: Buffer.from('hello world') });
  await assert.rejects(engine.readEncryptedArchive(arch, PASSWORD, {
    onFile: async () => fs.createWriteStream('/dev/full'),
  }), /ENOSPC|no space/i);
});

test('import: null JSON header rejects cleanly, no TypeError leak', async t => {
  const root = await fixture(t);
  const arch = path.join(root, 'null.sfvault');
  await fsp.writeFile(arch, `SFVAULT1\nnull\n${'x'.repeat(100)}`);
  await assert.rejects(
    engine.importEncryptedArchive(path.join(root, 'repo'), arch, PASSWORD),
    /header is damaged or unsupported/);
});

test('import: valid crafted archive still imports completely', async t => {
  const root = await fixture(t);
  const arch = craftedArchive(root,
    { rel: 'ok.txt', content: Buffer.from('hello world') });
  const dest = path.join(root, 'repo');
  const snap = await engine.importEncryptedArchive(dest, arch, PASSWORD);
  assert.equal(snap.id, '20261227-120000-abcdef');
  const stored = path.join(dest, 'snapshots', snap.id, 'data', '0-src', 'ok.txt');
  assert.equal(await fsp.readFile(stored, 'utf8'), 'hello world');
});

test('preview race: generation guard wiring in app.js', async () => {
  const app = await fsp.readFile(new URL('../app.js', import.meta.url), 'utf8');
  // A generation counter exists and every invalidation bumps it.
  assert.match(app, /let previewSeq = 0;/);
  assert.match(app, /function invalidatePreview\(\) \{ previewSeq\+\+; state\.preview = null; \}/);
  // doPreview captures the generation and discards a stale result.
  assert.match(app, /const seq = \+\+previewSeq;/);
  assert.match(app, /if \(seq !== previewSeq\) \{[\s\S]*?Form changed during preview/);
  // Editing any form field invalidates even an in-flight preview
  // (not only an already-rendered one).
  assert.match(app, /const hadPreview = !!state\.preview;\s+invalidatePreview\(\);/);
  // Form inputs are disabled while a job runs.
  assert.match(app, /'destInput','labelInput','notesInput','excludesInput'/);
});
