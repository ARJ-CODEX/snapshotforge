import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('permanent audit: delete-execute holds the same main-process job claim', () => {
  const main = read('main.js');
  assert.match(main, /handle\('sf:delete-execute', \(\{ token \}\) => withJob/);
  // claim precedes takePlan inside withJob usage: token preserved on refusal
  const seg = main.slice(main.indexOf("sf:delete-execute"), main.indexOf("sf:prune-plan"));
  assert.ok(seg.indexOf('withJob') < seg.indexOf('takePlan'));
});
