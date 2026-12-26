// Build the Rust hash helper into bin/ for packaging (extraResources).
// Fresh checkouts have no bin/ (gitignored): build with Cargo when
// available, keep an existing binary, otherwise fail with a clear
// message instead of an obscure electron-builder missing-file error.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin', 'snapshotforge-hash');
const cargo = spawnSync('cargo', ['--version'], { encoding: 'utf8' });
if (cargo.status === 0) {
  const build = spawnSync('cargo',
    ['build', '--release', '--manifest-path', path.join(root, 'rust', 'Cargo.toml')],
    { stdio: 'inherit' });
  if (build.status !== 0) process.exit(build.status || 1);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(path.join(root, 'rust', 'target', 'release', 'snapshotforge-hash'), bin);
  fs.chmodSync(bin, 0o755);
  console.log('snapshotforge-hash built into bin/');
} else if (fs.existsSync(bin)) {
  console.log('Cargo not found; keeping existing bin/snapshotforge-hash');
} else {
  console.error('Cargo is required to build bin/snapshotforge-hash from a fresh checkout. ' +
    'Install Rust (https://rustup.rs), then run: npm run build:hash');
  process.exit(1);
}
