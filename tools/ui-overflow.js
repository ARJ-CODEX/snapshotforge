'use strict';
/* SnapshotForge visual overflow audit: every view at 800x600,
   1024x768 and 1280x800, each also with a 22px root font, using hostile
   seeded data (long unbroken labels, paths, device names and huge
   numbers) from tools/ui-overflow-stub-preload.js. Asserts the document
   never scrolls horizontally, no visible box extends past the viewport,
   text containers do not overflow (ellipsis/scroll wrappers allowed),
   and big numbers stay inside their cards. Failure screenshots go to
   OVERFLOW_SHOT_DIR or ../../desktop-overflow-audit-2026-12-17-shots/snapshotforge.
   Run: ELECTRON_DISABLE_SANDBOX=1 xvfb-run -a npx electron tools/ui-overflow.js */
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0, checks = 0;
function check(name, cond, detail = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
}
const PROBE = "function overflowProbe() {\n  const vw = document.documentElement.clientWidth;\n  const violations = [];\n  let minFont = 999;\n  const docOverflow = Math.max(document.documentElement.scrollWidth,\n    document.body ? document.body.scrollWidth : 0) - vw;\n  if (docOverflow > 1) violations.push({ type: 'document', detail: docOverflow + 'px' });\n  const drawer = document.querySelector('#drawer, .drawer');\n  let drawerVisible = false;\n  if (drawer && !drawer.hidden) {\n    const dr = drawer.getBoundingClientRect();\n    drawerVisible = dr.right > 1 && dr.left < vw - 1 &&\n      (vw > 900 || drawer.classList.contains('open') || drawer.id !== 'drawer');\n  }\n  const sel = el => el.tagName.toLowerCase() +\n    (el.id ? '#' + el.id : '') +\n    (el.className && typeof el.className === 'string'\n      ? '.' + el.className.trim().split(/\\s+/).join('.') : '');\n  const inScrollWrap = el => {\n    let p = el.parentElement;\n    while (p && p !== document.body) {\n      const ox = getComputedStyle(p).overflowX;\n      // The main content scroller does not excuse overflow; only a\n      // deliberate inner wrapper (table wrap, code block, modal) does.\n      if ((ox === 'auto' || ox === 'scroll') &&\n          !/^(HTML|BODY|MAIN|SECTION)$/.test(p.tagName) && p.id !== 'content') return true;\n      p = p.parentElement;\n    }\n    return false;\n  };\n  const containerSel = '.card,.panel,.modal,.device-card,.danger-box,.alert,.banner,' +\n    '.font-row,.preset-card,.hero,.stat-card';\n  for (const el of document.querySelectorAll('body *')) {\n    const cs = getComputedStyle(el);\n    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;\n    if (el.classList && el.classList.contains('sr')) continue;\n    if (!drawerVisible && drawer && drawer.contains(el)) continue;\n    if (el.id === 'scrim' || el.classList.contains('scrim')) continue;\n    const r = el.getBoundingClientRect();\n    if (!r.width && !r.height) continue;\n    const directText = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());\n    if (directText) {\n      const fs = parseFloat(cs.fontSize);\n      if (fs && fs < minFont) minFont = fs;\n    }\n    const scrolled = inScrollWrap(el);\n    if (!scrolled && r.width > 0 && (r.right > vw + 1 || r.left < -1)) {\n      violations.push({ type: 'bbox-beyond-viewport', el: sel(el),\n        detail: 'left ' + Math.round(r.left) + ' right ' + Math.round(r.right) + ' vw ' + vw,\n        text: (el.textContent || '').trim().slice(0, 80) });\n    }\n    const textCandidate = directText &&\n      (el.children.length === 0 ||\n       /^(BUTTON|TD|TH|LI|P|SPAN|LABEL|H1|H2|H3|H4|DD|DT|A|STRONG|SMALL|SUMMARY)$/.test(el.tagName));\n    if ((textCandidate || el.matches(containerSel)) &&\n        cs.overflowX === 'visible' && cs.textOverflow !== 'ellipsis' &&\n        el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {\n      violations.push({ type: 'text-overflow', el: sel(el),\n        detail: 'scrollWidth ' + el.scrollWidth + ' > clientWidth ' + el.clientWidth,\n        text: (el.textContent || '').trim().slice(0, 80) });\n    }\n  }\n  for (const el of document.querySelectorAll('.big,.stat,.value,.size,.shield,.score')) {\n    const cs = getComputedStyle(el);\n    if (cs.display === 'none' || cs.visibility === 'hidden') continue;\n    const card = el.closest('.card,.panel,.device-card');\n    if (!card) continue;\n    const r = el.getBoundingClientRect();\n    const cr = card.getBoundingClientRect();\n    if (!r.width) continue;\n    if (r.left < cr.left - 1 || r.right > cr.right + 1) {\n      violations.push({ type: 'big-number-outside-card', el: sel(el),\n        detail: 'left ' + Math.round(r.left) + ' right ' + Math.round(r.right) +\n          ' card ' + Math.round(cr.left) + '..' + Math.round(cr.right),\n        text: (el.textContent || '').trim().slice(0, 80) });\n    }\n  }\n  const seen = new Set();\n  const unique = violations.filter(v => {\n    const k = v.type + '|' + (v.el || '') + '|' + (v.text || '');\n    if (seen.has(k)) return false;\n    seen.add(k); return true;\n  });\n  return { vw, docOverflow, minFont: minFont === 999 ? null : minFont,\n    violations: unique.slice(0, 30), total: unique.length };\n}\n";

app.whenReady().then(async () => {
  const shotDir = process.env.OVERFLOW_SHOT_DIR || path.join(__dirname, '..', '..',
    'desktop-overflow-audit-2026-12-17-shots', 'snapshotforge');
  const win = new BrowserWindow({
    width: 1280, height: 800, show: true,
    webPreferences: {
      preload: path.join(__dirname, 'ui-overflow-stub-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'index.html'));
  await sleep(1000);
  const js = code => win.webContents.executeJavaScript(code);
  async function audit(label) {
    await sleep(220);
    const res = await js('(' + PROBE + ')()');
    const ok = res.docOverflow <= 1 && res.total === 0;
    check('no overflow ' + label, ok,
      ok ? 'min font ' + res.minFont + 'px'
         : res.violations.map(v => v.type + ' ' + (v.el || '') + ' ' + v.detail +
             (v.text ? ' "' + v.text + '"' : '')).join(' | '));
    if (!ok) {
      fs.mkdirSync(shotDir, { recursive: true });
      const file = path.join(shotDir,
        label.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.png');
      fs.writeFileSync(file, (await win.capturePage()).toPNG());
      console.log('      screenshot: ' + file);
    }
    return ok;
  }
  const views = ['overview', 'create', 'snapshots', 'search', 'compare', 'prune', 'guide', 'support'];
  for (const rootFont of ['', '22px']) {
    for (const [w, h] of [[800, 600], [1024, 768], [1280, 800]]) {
      win.setSize(w, h);
      await sleep(200);
      await js("document.documentElement.style.fontSize = '" + rootFont + "'");
      for (const v of views) {
        await js(`document.querySelector('[data-view="${v}"]')?.click()`);
        await audit(v + ' @' + w + 'x' + h + (rootFont ? ' root22' : ''));
      }
    }
  }
  // Worst case for interactive states: smallest window, largest root font.
  win.setSize(800, 600);
  await sleep(200);
  await js("document.documentElement.style.fontSize = '22px'");
  await js(`document.querySelector('[data-view="create"]').click()`);
  await sleep(250);
  await js(`document.querySelector('#previewBtn').click()`);
  await audit('create-preview @800x600 root22');
  await js(`document.querySelector('[data-view="snapshots"]').click()`);
  await sleep(250);
  await js(`document.querySelector('[data-verify]').click()`);
  await audit('verify-modal @800x600 root22');
  await js(`document.querySelector('#mCancel').click()`);
  await sleep(200);
  await js(`document.querySelector('[data-delete]').click()`);
  await audit('delete-modal @800x600 root22');
  await js(`document.querySelector('#mCancel').click()`);
  await sleep(200);
  await js(`document.querySelector('[data-view="search"]').click()`);
  await sleep(250);
  await js(`document.querySelector('#searchInput').value = 'report'`);
  await js(`document.querySelector('#searchBtn').click()`);
  await audit('search-result @800x600 root22');
  await js(`document.querySelector('[data-view="snapshots"]').click()`);
  await sleep(250);
  await js(`document.querySelector('[data-export]').click()`);
  await audit('export-password-modal @800x600 root22');
  await js(`document.querySelector('#mCancel').click()`);
  await sleep(200);
  await js(`document.querySelector('[data-view="compare"]').click()`);
  await sleep(250);
  await js(`document.querySelector('#cmpBtn').click()`);
  await audit('compare-result @800x600 root22');
  await js(`document.querySelector('[data-view="prune"]').click()`);
  await sleep(250);
  await js(`document.querySelector('#pruneBtn').click()`);
  await sleep(250);
  await js(`document.querySelector('#schedBtn').click()`);
  await audit('prune-schedule-result @800x600 root22');
  console.log(failures ? `\nOverflow audit: ${failures}/${checks} FAILURES`
    : `\nOverflow audit: all ${checks} checks passed`);
  app.exit(failures ? 1 : 0);
}).catch(error => {
  console.error('Overflow audit crashed:', error);
  app.exit(1);
});
