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
  const excludes = [];
  let dest = '', label = 'Scheduled snapshot', notes = '';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--create-snapshot') continue;
    if (!['--source', '--dest', '--label', '--notes', '--exclude'].includes(arg)) {
      throw new Error(`Unknown argument: ${arg}. Usage: snapshotforge --create-snapshot --source <folder> --dest <folder> [--label <text>] [--notes <text>] [--exclude <pattern>]...`);
    }
    const value = args[++i];
    if (value == null || value.startsWith('--')) {
      throw new Error(`Missing value for ${arg}.`);
    }
    if (arg === '--source') sources.push(value);
    else if (arg === '--exclude') excludes.push(value);
    else if (arg === '--dest') dest = value;
    else if (arg === '--label') label = value;
    else notes = value;
  }
  const preview = await engine.previewSnapshot({ sources, dest, excludes, rustBin: rustBin() });
  if (preview.totals.excluded) {
    console.log(`Excluded by pattern: ${preview.totals.excluded} entr(ies) not included.`);
  }
  console.log(`Preview: ${preview.totals.files} files, ` +
    `${core.formatBytes(preview.totals.copiedBytes)} to copy, ` +
    `${core.formatBytes(preview.totals.linkedBytes)} to hardlink (${preview.hashEngine}).`);
  if (preview.totals.skipped) {
    console.error(`Warning: ${preview.totals.skipped} special or unreadable ` +
      'entries were skipped and will not be in this snapshot.');
  }
  const snap = await engine.createSnapshot(preview, { label, notes });
  console.log(`Snapshot ${snap.id} created at ${snap.dir}`);
  return snap;
}
if (process.argv.includes('--create-snapshot')) {
  // Dev runs have the app path as argv[1]; packaged runs start straight
  // with flags. Dropping a fixed slice would eat the first real flag
  // of a packaged invocation whose flags are reordered.
  const rawArgs = process.argv.slice(1);
  if (rawArgs[0] && !rawArgs[0].startsWith('-')) rawArgs.shift();
  /* Electron/Chromium switches the schedule snippets pass (headless ozone
     platform so cron/systemd runs work without a display) are consumed by
     the Electron binary but still appear in argv; drop them here. */
  const electronSwitch = /^--(ozone-platform|disable-gpu|no-sandbox|disable-dev-shm-usage|disable-software-rasterizer)(=.*)?$/;
  for (let i = rawArgs.length - 1; i >= 0; i--) {
    if (electronSwitch.test(rawArgs[i])) rawArgs.splice(i, 1);
  }
  /* Dev runs put the app path after the switches (electron --ozone... .),
     packaged runs have none; headless arguments start at the flag. */
  headless(rawArgs.slice(rawArgs.indexOf('--create-snapshot')))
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
  let settingsWarning = '';
  async function loadSettings() {
    try {
      const st = await fsp.lstat(settingsPath());
      if (st.isSymbolicLink() || !st.isFile() || st.size > 1024 * 1024) {
        throw new Error('settings file is not a regular file');
      }
      const s = JSON.parse(await fsp.readFile(settingsPath(), 'utf8'));
      let profiles = [], excludes = [];
      try { profiles = core.cleanProfiles(s.profiles || []); }
      catch {
        settingsWarning = 'Your saved backup profiles could not be read and were ' +
          'not changed on disk. Saving settings will replace them.';
      }
      try { excludes = core.normalizeExcludes(s.excludes || []); }
      catch {
        settingsWarning = 'Your saved exclude patterns could not be read and were ' +
          'not changed on disk. Saving settings will replace them.';
      }
      return {
        sources: Array.isArray(s.sources) ? s.sources
          .filter(x => typeof x === 'string' && path.isAbsolute(x) && x.length <= 4096)
          .slice(0, 32) : [],
        dest: typeof s.dest === 'string' && path.isAbsolute(s.dest) &&
          s.dest.length <= 4096 ? s.dest : '',
        label: typeof s.label === 'string' ? s.label.slice(0, 120) : '',
        excludes, profiles,
        retention: (() => {
          try {
            return core.cleanProfile({ name: 'x', sources: [], dest: '',
              retention: s.retention }).retention;
          } catch { return { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 }; }
        })(),
      };
    } catch (e) {
      // A corrupt settings file must not silently reset the user's
      // folders; say so, and leave the file untouched until they save.
      if (e && e.code !== 'ENOENT') {
        settingsWarning = 'Your saved settings could not be read and were ' +
          'not changed on disk. Defaults are shown; saving will replace them.';
      }
      return { sources: [path.join(os.homedir(), 'Documents')], dest: '', label: '', excludes: [], profiles: [], retention: { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 } };
    }
  }
  async function saveSettings(s) {
    // Never silently truncate a path into a different folder.
    if (!s || typeof s !== 'object') throw new Error('Invalid settings.');
    if (Array.isArray(s.sources) && s.sources.length > 32) {
      throw new Error('At most 32 source folders.');
    }
    for (const x of (Array.isArray(s.sources) ? s.sources : [])) {
      if (typeof x !== 'string' || !path.isAbsolute(x) || x.length > 4096) {
        throw new Error(`Invalid source folder: ${String(x).slice(0, 120)}`);
      }
    }
    if (typeof s.dest === 'string' && s.dest.length > 4096) {
      throw new Error('Destination path is too long.');
    }
    const clean = {
      sources: Array.isArray(s.sources) ? s.sources : [],
      dest: typeof s.dest === 'string' && (s.dest === '' || path.isAbsolute(s.dest))
        ? s.dest : '',
      label: typeof s.label === 'string' ? s.label.slice(0, 120) : '',
      excludes: core.normalizeExcludes(s.excludes || []),
      profiles: core.cleanProfiles(s.profiles || []),
      retention: core.cleanProfile({ name: 'x', sources: [], dest: '',
        retention: s.retention }).retention,
    };
    const dir = path.dirname(settingsPath());
    await fsp.mkdir(dir, { recursive: true });
    /* Atomic publish so a crash cannot truncate settings and make the
       next session silently reset them. */
    const tmp = path.join(dir, `settings.json.tmp-${crypto.randomBytes(6).toString('hex')}`);
    try {
      const handle = await fsp.open(tmp, 'wx');
      try { await handle.writeFile(JSON.stringify(clean, null, 1), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await fsp.rename(tmp, settingsPath());
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    return clean;
  }
  function makePlan(kind, data) {
    for (const [k, v] of plans) if (v.expires < Date.now()) plans.delete(k);
    // Plans hold whole previews/manifests; cap them so repeated preview
    // clicks cannot grow main-process memory without bound.
    while (plans.size >= 20) plans.delete(plans.keys().next().value);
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
    let ok = false;
    try {
      const url = new URL(String((frame && frame.url) || ''));
      const filePath = decodeURIComponent(url.pathname);
      ok = url.protocol === 'file:' && !url.host &&
        path.basename(filePath) === 'index.html' &&
        path.dirname(filePath) === __dirname;
    } catch { ok = false; }
    if (!ok) throw new Error('Blocked sender');
  }
  function handle(channel, fn) {
    ipcMain.handle(channel, async (event, payload) => { guard(event); return fn(payload || {}); });
  }
  const stripManifest = s => {
    const { entries, dir, ...rest } = s;
    return rest;
  };

  handle('sf:state', async () => {
    const settings = await loadSettings();
    return { settings, version: '1.0.11', settingsWarning };
  });
  handle('sf:save-settings', s => saveSettings(s));
  handle('sf:pick-folder', async ({ title }) => {
    const r = await dialog.showOpenDialog(win, {
      title: String(title || 'Choose folder').slice(0, 120),
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  handle('sf:preview', ({ sources, dest, label, notes, excludes }) => withJob(async signal => {
    const preview = await engine.previewSnapshot({
      sources, dest, excludes: excludes || [], rustBin: rustBin(), signal, onProgress: progress('Hashing'),
    });
    const token = makePlan('create', {
      preview,
      label: core.cleanLabel(label),
      notes: core.cleanNotes(notes),
    });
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
    if (!dest || typeof dest !== 'string' || !path.isAbsolute(dest) ||
        dest.length > 4096 ||
        dest === path.parse(dest).root || engine.isPseudoPath(dest)) {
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
    // Exact counts, capped lists: a huge diff must not flood IPC/UI.
    return {
      added: r.added.slice(0, 500).map(slim),
      removed: r.removed.slice(0, 500).map(slim),
      changed: r.changed.slice(0, 500)
        .map(c => ({ before: slim(c.before), after: slim(c.after) })),
      counts: {
        added: r.added.length, removed: r.removed.length,
        changed: r.changed.length,
      },
      unchanged: r.unchanged,
    };
  });
  handle('sf:restore-plan', async ({ dest, id, target, selection }) => {
    const plan = await engine.restorePreview(String(dest), String(id), String(target),
      selection == null ? null : selection);
    const token = makePlan('restore', plan);
    const { manifest, ...rest } = plan;
    return { ...rest, token };
  });
  handle('sf:restore-execute', ({ token }) => withJob(signal =>
    engine.restoreExecute(takePlan(token, 'restore'), { signal, onProgress: progress('Restoring') })));
  handle('sf:delete-plan', async ({ dest, ids }) => {
    if (!Array.isArray(ids) || !ids.length) throw new Error('Select at least one snapshot.');
    if (ids.length > 500) throw new Error('Delete at most 500 snapshots at a time.');
    ids = [...new Set(ids.map(String))];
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
  handle('sf:delete-execute', ({ token }) => withJob(async signal => {
    const { dest, ids } = takePlan(token, 'delete');
    return { results: await engine.deleteSnapshots(dest, ids,
      { signal, onProgress: progress('Deleting') }) };
  }));
  handle('sf:prune-plan', async ({ dest, keepNewest, olderThanDays, daily, weekly, monthly }) => {
    const all = await engine.listSnapshots(String(dest));
    const candidates = core.pruneCandidatesTiered(all, {
      keepNewest: Number(keepNewest), olderThanDays: Number(olderThanDays),
      daily: Number(daily), weekly: Number(weekly), monthly: Number(monthly),
    });
    return {
      // Capped to the delete-plan limit so the offered action can
      // actually run; the exact total is reported for repeat prunes.
      candidates: candidates.slice(0, 500).map(s => ({
        id: s.id, label: s.label, createdAt: s.createdAt, bytes: s.totals.bytes,
      })),
      totalCandidates: candidates.length,
      total: all.length,
    };
  });
  handle('sf:schedule', ({ sources, dest, label, hour, minute, excludes }) => {
    const clean = engine.validatePaths(sources, dest);
    return core.scheduleSnippets({
      sources: clean.sources, dest: clean.dest, excludes: excludes || [],
      label: core.cleanLabel(label, 'Scheduled snapshot'), hour, minute,
    });
  });
  handle('sf:search', ({ dest, query }) =>
    engine.searchSnapshots(String(dest), String(query || '')));
  /* Encrypted archive: the password travels only in this IPC call, is
     never stored, logged, or put in a plan. File choice is a native
     dialog here in the main process, never a renderer-supplied path. */
  handle('sf:export-encrypted', ({ dest, id, password }) => withJob(async signal => {
    if (!core.isValidSnapshotId(id)) throw new Error('Invalid snapshot id.');
    const r = await dialog.showSaveDialog(win, {
      title: 'Export encrypted archive',
      defaultPath: `snapshotforge-${id}.sfvault`,
      filters: [{ name: 'SnapshotForge encrypted archive', extensions: ['sfvault'] }],
    });
    if (r.canceled || !r.filePath) return { cancelled: true };
    /* The native save dialog does not reliably ask about replacing an
       existing file on every desktop, so the app asks itself. Without
       this explicit confirmation the engine refuses to overwrite, and
       the engine replaces only that exact confirmed file: a file
       created or swapped in during encryption is never overwritten. */
    let overwrite = false;
    if (fs.existsSync(r.filePath)) {
      const answer = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Replace existing archive?',
        message: 'A file already exists at the chosen archive location.',
        detail: `${r.filePath}\n\nReplacing it permanently deletes the ` +
          'existing file. The new archive is verified before it is published.',
        buttons: ['Cancel', 'Replace existing file'],
        defaultId: 0, cancelId: 0, noLink: true,
      });
      if (answer.response !== 1) return { cancelled: true };
      overwrite = true;
    }
    const out = await engine.exportEncryptedArchive(String(dest), String(id),
      r.filePath, String(password || ''), { overwrite, signal, onProgress: progress('Encrypting') });
    return { cancelled: false, ...out };
  }));
  handle('sf:import-encrypted', ({ dest, password }) => withJob(async signal => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Import encrypted archive',
      properties: ['openFile'],
      filters: [{ name: 'SnapshotForge encrypted archive', extensions: ['sfvault'] }],
    });
    if (r.canceled || !r.filePaths.length) return { cancelled: true };
    const snap = await engine.importEncryptedArchive(String(dest), r.filePaths[0],
      String(password || ''), { signal, onProgress: progress('Decrypting') });
    return { cancelled: false, ...stripManifest(snap) };
  }));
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
    app, dialog, ipcMain, appName: 'SnapshotForge', guardSender: guard,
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
    win.webContents.setWindowOpenHandler(({ url }) => {
    if (['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev'].includes(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
    win.webContents.on('will-navigate', e => e.preventDefault());
    win.webContents.on('will-attach-webview', e => e.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_wc, permission, cb) =>
      cb(permission === 'clipboard-sanitized-write'));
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
        `document.querySelector('#cronText') && document.querySelector('#cronText').value.includes('--create-snapshot')`, 30000);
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
