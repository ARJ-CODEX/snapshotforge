'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const engine = require('./engine');
const core = require('./core');

function rustBin() {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'snapshotforge-hash');
  if (packaged && fs.existsSync(packaged)) return packaged;
  const local = path.join(__dirname, 'bin', 'snapshotforge-hash');
  return fs.existsSync(local) ? local : null;
}

/* Headless mode for the schedule snippet: same preview, checks, and
   atomic publish as the GUI. Exits non-zero on any failure. */
async function headless(args) {
  const sources = [];
  let dest = '', label = 'Scheduled snapshot', notes = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source') sources.push(args[++i]);
    else if (args[i] === '--dest') dest = args[++i];
    else if (args[i] === '--label') label = args[++i];
    else if (args[i] === '--notes') notes = args[++i];
  }
  const preview = await engine.previewSnapshot({ sources, dest, rustBin: rustBin() });
  console.log(`Preview: ${preview.totals.files} files, ` +
    `${core.formatBytes(preview.totals.copiedBytes)} to copy, ` +
    `${core.formatBytes(preview.totals.linkedBytes)} to hardlink (${preview.hashEngine}).`);
  const snap = await engine.createSnapshot(preview, { label, notes });
  console.log(`Snapshot ${snap.id} created at ${snap.dir}`);
  return snap;
}
if (process.argv.includes('--create-snapshot')) {
  headless(process.argv.slice(2))
    .then(() => process.exit(0))
    .catch(e => { console.error(`SnapshotForge failed: ${e.message}`); process.exit(1); });
} else {
  startApp();
}

function startApp() {
  const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
  const { installBackLaw, killChildrenAndWait, waitUntil } = require('./back-law');
  const plans = new Map(); // token -> {kind, data, expires}
  let win = null;
  let activeJob = null; // {signal:{cancelled}}
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
  async function loadSettings() {
    try {
      const s = JSON.parse(await fsp.readFile(settingsPath(), 'utf8'));
      return {
        sources: Array.isArray(s.sources) ? s.sources.filter(x => typeof x === 'string').slice(0, 32) : [],
        dest: typeof s.dest === 'string' ? s.dest : '',
        label: typeof s.label === 'string' ? s.label.slice(0, 120) : '',
      };
    } catch {
      return { sources: [path.join(os.homedir(), 'Documents')], dest: '', label: '' };
    }
  }
  async function saveSettings(s) {
    const clean = {
      sources: (Array.isArray(s.sources) ? s.sources : [])
        .filter(x => typeof x === 'string' && path.isAbsolute(x)).slice(0, 32),
      dest: typeof s.dest === 'string' ? s.dest.slice(0, 4096) : '',
      label: typeof s.label === 'string' ? s.label.slice(0, 120) : '',
    };
    const dir = path.dirname(settingsPath());
    await fsp.mkdir(dir, { recursive: true });
    /* Atomic publish so a crash cannot truncate settings and make the
       next session silently reset them. */
    const tmp = path.join(dir, `settings.json.tmp-${crypto.randomBytes(6).toString('hex')}`);
    const handle = await fsp.open(tmp, 'wx');
    try { await handle.writeFile(JSON.stringify(clean, null, 1), 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await fsp.rename(tmp, settingsPath());
    return clean;
  }
  function makePlan(kind, data) {
    for (const [k, v] of plans) if (v.expires < Date.now()) plans.delete(k);
    const token = crypto.randomBytes(18).toString('hex');
    plans.set(token, { kind, data, expires: Date.now() + 5 * 60 * 1000 });
    return token;
  }
  function takePlan(token, kind) {
    const plan = plans.get(String(token || ''));
    plans.delete(String(token || ''));
    if (!plan || plan.kind !== kind) throw new Error('This plan is invalid. Run the preview again.');
    if (plan.expires < Date.now()) throw new Error('This plan expired after five minutes. Run the preview again.');
    return plan.data;
  }
  function progress(phase) {
    return (done, total, rel) => {
      if (win && !win.isDestroyed()) win.webContents.send('sf:progress', { phase, done, total, rel: rel || '' });
    };
  }
  async function withJob(fn) {
    if (activeJob) throw new Error('Another snapshot job is already running. Cancel it first.');
    const signal = { cancelled: false };
    activeJob = { signal };
    try { return await fn(signal); }
    finally { activeJob = null; }
  }
  function guard(event) {
    const frame = event.senderFrame;
    if (!frame || !String(frame.url || '').startsWith('file://')) throw new Error('Blocked sender');
  }
  function handle(channel, fn) {
    ipcMain.handle(channel, async (event, payload) => { guard(event); return fn(payload || {}); });
  }
  const stripManifest = s => {
    const { entries, dir, ...rest } = s;
    return rest;
  };

  handle('sf:state', async () => ({ settings: await loadSettings(), version: '1.0.2' }));
  handle('sf:save-settings', s => saveSettings(s));
  handle('sf:pick-folder', async ({ title }) => {
    const r = await dialog.showOpenDialog(win, {
      title: String(title || 'Choose folder').slice(0, 120),
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  handle('sf:preview', ({ sources, dest, label, notes }) => withJob(async signal => {
    const preview = await engine.previewSnapshot({
      sources, dest, rustBin: rustBin(), signal, onProgress: progress('Hashing'),
    });
    const token = makePlan('create', { preview, label, notes });
    const { entries, previousDir, ...rest } = preview;
    return { ...rest, token, entryCount: entries.length };
  }));
  handle('sf:create', ({ token }) => withJob(async signal => {
    const { preview, label, notes } = takePlan(token, 'create');
    const snap = await engine.createSnapshot(preview, {
      label, notes, signal, onProgress: progress('Creating'),
    });
    return stripManifest(snap);
  }));
  handle('sf:cancel', () => {
    if (activeJob) activeJob.signal.cancelled = true;
    return { ok: true, wasRunning: !!activeJob };
  });
  handle('sf:list', async ({ dest }) => {
    if (!dest || typeof dest !== 'string' || !path.isAbsolute(dest)) {
      return { snapshots: [], storage: null, fs: null };
    }
    const snapshots = await engine.listSnapshots(dest);
    const usage = fs.existsSync(dest) ? await engine.repoUsage(dest)
      : { bytes: 0, files: 0, hardlinkDuplicates: 0 };
    const info = await engine.fsInfo(dest);
    return {
      snapshots: snapshots.map(stripManifest),
      storage: {
        ...core.storageSummary(snapshots),
        repoBytes: usage.bytes, repoFiles: usage.files,
        hardlinkDuplicates: usage.hardlinkDuplicates,
      },
      fs: { ...info, freeBytes: await engine.freeBytes(dest) },
    };
  });
  handle('sf:verify', ({ dest, id }) => withJob(signal =>
    engine.verifySnapshot(String(dest), String(id), {
      rustBin: rustBin(), signal, onProgress: progress('Verifying'),
    })));
  handle('sf:compare', async ({ dest, a, b }) => {
    if (!core.isValidSnapshotId(a) || !core.isValidSnapshotId(b)) throw new Error('Invalid snapshot id.');
    const ma = await engine.readManifest(await engine.guardedSnapDir(String(dest), a));
    const mb = await engine.readManifest(await engine.guardedSnapDir(String(dest), b));
    const r = core.compareManifests(ma, mb);
    const slim = e => ({ rel: e.rel, src: e.src, size: e.size || 0, type: e.type });
    return {
      added: r.added.map(slim), removed: r.removed.map(slim),
      changed: r.changed.map(c => ({ before: slim(c.before), after: slim(c.after) })),
      unchanged: r.unchanged,
    };
  });
  handle('sf:restore-plan', async ({ dest, id, target }) => {
    const plan = await engine.restorePreview(String(dest), String(id), String(target));
    const token = makePlan('restore', plan);
    const { manifest, ...rest } = plan;
    return { ...rest, token };
  });
  handle('sf:restore-execute', ({ token }) => withJob(signal =>
    engine.restoreExecute(takePlan(token, 'restore'), { signal, onProgress: progress('Restoring') })));
  handle('sf:delete-plan', async ({ dest, ids }) => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 500) throw new Error('Select at least one snapshot.');
    const all = await engine.listSnapshots(String(dest));
    const chosen = ids.map(id => all.find(s => s.id === id)).filter(Boolean);
    if (chosen.length !== ids.length) throw new Error('One selected snapshot no longer exists. Refresh and try again.');
    const token = makePlan('delete', { dest: String(dest), ids: chosen.map(s => s.id) });
    return {
      token,
      snapshots: chosen.map(s => ({
        id: s.id, label: s.label, createdAt: s.createdAt, bytes: s.totals.bytes,
      })),
    };
  });
  // Delete is a mutating job like create/restore: it must hold the same
  // main-process claim, or it could delete a snapshot mid-verify/restore.
  // withJob claims before takePlan runs, so a refused delete keeps its plan.
  handle('sf:delete-execute', ({ token }) => withJob(async () => {
    const { dest, ids } = takePlan(token, 'delete');
    return { results: await engine.deleteSnapshots(dest, ids) };
  }));
  handle('sf:prune-plan', async ({ dest, keepNewest, olderThanDays }) => {
    const all = await engine.listSnapshots(String(dest));
    const candidates = core.pruneCandidates(all, {
      keepNewest: Number(keepNewest), olderThanDays: Number(olderThanDays),
    });
    return {
      candidates: candidates.map(s => ({
        id: s.id, label: s.label, createdAt: s.createdAt, bytes: s.totals.bytes,
      })),
      total: all.length,
    };
  });
  handle('sf:schedule', ({ sources, dest, label, hour, minute }) => {
    const clean = engine.validatePaths(sources, dest);
    return core.scheduleSnippets({
      sources: clean.sources, dest: clean.dest,
      label: core.cleanLabel(label, 'Scheduled snapshot'), hour, minute,
    });
  });
  handle('sf:open-github', async () => {
    await shell.openExternal('https://github.com/ARJ-CODEX/snapshotforge');
    return { ok: true };
  });

  /* Back law (2026-12-17): closing the window asks Stay / Exit first,
     with stronger wording while work is running; a confirmed exit runs
     cleanup and waits for it, leaving no zombie processes. */
  let backLawBusy = 0;
  function backLawTrack(fn) {
    backLawBusy++;
    return Promise.resolve().then(fn).finally(() => { backLawBusy--; });
  }
  const backLaw = installBackLaw({
    app, dialog, ipcMain, appName: 'SnapshotForge',
    runningDetail: 'A snapshot job is running. Exiting will cancel it and remove the partial snapshot before closing; no snapshot will be published.',
    getRunning: () => !!activeJob,
    cleanup: async () => {
      if (activeJob) activeJob.signal.cancelled = true;
      await waitUntil(() => !activeJob, 20000);
    },
  });
  function createWindow() {
    win = new BrowserWindow({
      width: 1180, height: 800, minWidth: 360, minHeight: 540,
      backgroundColor: '#0a0908', title: 'SnapshotForge',
      icon: path.join(__dirname, 'icon-512.png'),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', e => e.preventDefault());
    backLaw.guard(win);
    win.loadFile(path.join(__dirname, 'index.html'));
    if (process.argv.includes('--smoke')) runSmoke().catch(e => {
      console.error('SMOKE-FAIL ' + e.message); app.quit();
    });
  }
  async function runSmoke() {
    await new Promise(r => win.webContents.once('did-finish-load', r));
    const js = code => win.webContents.executeJavaScript(code);
    const waitFor = async (expr, timeout = 60000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (await js(`!!(${expr})`)) return true;
        await sleep(350);
      }
      return false;
    };
    await waitFor(`document.querySelector('#content .card')`);
    await sleep(700);
    let results_shot = 0;
    const probe = await js(`({title:document.title,
      overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,
      views:document.querySelectorAll('.nav-item').length,
      honesty:document.body.textContent.includes('not system rollback')})`);
    console.log('SMOKE ' + JSON.stringify(probe));
    const shotDir = app.isPackaged ? os.tmpdir() : path.join(__dirname, 'docs');
    const capture = async name => {
      for (let i = 0; i < 6; i++) {
        const png = (await win.webContents.capturePage()).toPNG();
        if (png.length > 5000) { await fsp.writeFile(path.join(shotDir, name), png); return png.length; }
        await sleep(900);
      }
      return 0;
    };
    results_shot = await capture('screenshot.png');
    console.log('SCREENSHOT bytes=' + results_shot);
    if (process.env.SF_SIMULATE === '1') {
      const results = {};
      const src = process.env.SF_SRC, dest = process.env.SF_DEST;
      await js(`document.querySelector('[data-view="create"]').click()`);
      await sleep(500);
      // Seed settings file directly (harness setup), then reload so the
      // renderer loads it through the real state IPC.
      await saveSettings({ sources: [src], dest, label: 'Simulated snapshot' });
      win.webContents.reload(); // renderer reload is blocked by will-navigate guard
      await waitFor(`document.querySelector('#content .card')`);
      await sleep(600);
      await js(`document.querySelector('[data-view="create"]').click()`);
      await sleep(500);
      results.srcShown = await waitFor(
        `document.body.textContent.includes(${JSON.stringify(src)})`, 30000);
      results.destShown = await js(`document.querySelector('#destInput').value`);
      await js(`document.querySelector('#previewBtn').click()`);
      results.previewShown = await waitFor(`document.querySelector('#createBtn')`, 90000);
      results.previewText = await js(`document.querySelector('#previewArea').textContent.slice(0,200)`);
      await js(`document.querySelector('#createBtn').click()`);
      results.confirmShown = await waitFor(`document.querySelector('#mOk')`, 10000);
      await js(`document.querySelector('#mOk').click()`);
      results.snapshotListed = await waitFor(
        `document.body.textContent.includes('Simulated snapshot')`, 90000);
      results.unencryptedPill = await js(`document.body.textContent.includes('unencrypted')`);
      // Verify via UI
      await js(`document.querySelector('[data-verify]').click()`);
      results.verifyOk = await waitFor(
        `document.body.textContent.includes('Integrity verified')`, 90000);
      await js(`document.querySelector('#mOk').click()`);
      await sleep(400);
      // Compare view (needs 2; create second via headless IPC preview+create)
      await js(`(async()=>{const p=await window.snapshotForge.preview(
        {sources:[${JSON.stringify(src)}],dest:${JSON.stringify(dest)},label:'Second',notes:''});
        await window.snapshotForge.create({token:p.token});})()`);
      await sleep(1500);
      await js(`document.querySelector('#refreshBtn').click()`);
      await sleep(800);
      await js(`document.querySelector('[data-view="compare"]').click()`);
      await sleep(500);
      await js(`document.querySelector('#cmpBtn').click()`);
      results.compareShown = await waitFor(
        `document.querySelector('#cmpResult').textContent.includes('unchanged')`, 30000);
      // Prune & schedule
      await js(`document.querySelector('[data-view="prune"]').click()`);
      await sleep(500);
      await js(`document.querySelector('#pruneBtn').click()`);
      results.pruneShown = await waitFor(
        `document.querySelector('#pruneResult').textContent.length>10`, 30000);
      await js(`document.querySelector('#schedBtn').click()`);
      results.scheduleShown = await waitFor(
        `document.querySelector('#cronText') && document.querySelector('#cronText').value.includes('snapshotforge --create-snapshot')`, 30000);
      // Guide, support, overview, narrow + reduced motion
      for (const v of ['guide', 'support', 'overview']) {
        await js(`document.querySelector('[data-view="${v}"]').click()`);
        await sleep(450);
      }
      results.guideBack = await js(`!!document.querySelector('#backBtn') && !document.querySelector('#backBtn').hidden`);
      win.setSize(420, 760);
      await sleep(600);
      results.narrowOverflow = await js(
        `document.documentElement.scrollWidth>document.documentElement.clientWidth`);
      await js(`{const t=document.querySelector('#reduceMotion');t.checked=true;t.dispatchEvent(new Event('change'));}`);
      results.reducedMotion = await js(`document.body.classList.contains('reduced-motion')`);
      results.overflow = await js(
        `document.documentElement.scrollWidth>document.documentElement.clientWidth`);
      results.screenshotBytes = await capture('screenshot-simulate.png');
      console.log('SIMULATE ' + JSON.stringify(results));
    }
    app.quit();
  }
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) app.quit();
  else {
    app.on('second-instance', () => {
      if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    });
    app.whenReady().then(createWindow);
    app.on('window-all-closed', () => app.quit());
    app.on('before-quit', () => { if (activeJob) activeJob.signal.cancelled = true; });
  }
}
