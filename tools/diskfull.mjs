/* Disk-full regression test by A.R.J: preview with space on tmpfs, fill
   the filesystem, creation must fail loudly, publish nothing, and leave
   no .partial folder. Regression for the unhandled WriteStream ENOSPC
   crash found on 2026-12-16. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const engine = require('../engine.js');
const rustBin = fs.existsSync('bin/snapshotforge-hash') ? 'bin/snapshotforge-hash' : null;
const dfRoot = await fsp.mkdtemp('/tmp/sf-diskfull-');
try {
  const src = path.join(dfRoot, 'src');
  const dest = path.join(dfRoot, 'repo');
  await fsp.mkdir(src, { recursive: true });
  for (let i = 0; i < 4; i++) {
    await fsp.writeFile(path.join(src, `big${i}.bin`), crypto.randomBytes(5 * 1024 * 1024));
  }
  const preview = await engine.previewSnapshot({ sources: [src], dest, rustBin });
  console.log('preview enoughSpace=', preview.enoughSpace, 'free=', preview.freeBytes);
  if (!preview.enoughSpace) { console.log('SKIP not enough tmpfs space to stage'); process.exit(0); }
  const free = await engine.freeBytes(dfRoot);
  const filler = path.join(dfRoot, 'filler.bin');
  const handle = await fsp.open(filler, 'w');
  const chunk = crypto.randomBytes(1024 * 1024);
  try {
    for (let written = 0; written < free - 8 * 1024 * 1024; written += chunk.length) {
      await handle.write(chunk);
    }
  } finally { await handle.close(); }
  let error = null;
  try { await engine.createSnapshot(preview, { label: 'disk full' }); }
  catch (e) { error = e; }
  const listed = await engine.listSnapshots(dest);
  const partials = (await fsp.readdir(dest).catch(() => [])).filter(n => n.startsWith('.partial'));
  console.log('error:', error && error.message);
  console.log('snapshots published:', listed.length, 'partials left:', partials.length);
  const ok = error && /filled up/i.test(error.message) && listed.length === 0 && partials.length === 0;
  console.log(ok ? 'PASS disk-full fails loudly and publishes nothing' : 'FAIL disk-full handling');
  process.exitCode = ok ? 0 : 1;
} finally {
  await fsp.rm(dfRoot, { recursive: true, force: true });
}
