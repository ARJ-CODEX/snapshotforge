'use strict';
const api = window.snapshotForge;
const $ = sel => document.querySelector(sel);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('en-US');
const fmtN = n => nf.format(Number(n) || 0);
function fmtBytes(bytes) {
  let n = Number(bytes) || 0; const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']; let i = 0;
  while (Math.abs(n) >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: i === 0 || n >= 100 ? 0 : 1 }).format(n)} ${units[i]}`;
}
const fmtDate = iso => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'Unknown date' : new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(d);
};
let toastTimer = null;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 5200);
}
let modalDismiss = null;
function modal(html, onDismiss) {
  $('#modalRoot').innerHTML = `<div class="modal-back"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  const close = () => { $('#modalRoot').innerHTML = ''; modalDismiss = null; };
  modalDismiss = () => { close(); if (onDismiss) onDismiss(); };
  $('.modal-back').addEventListener('click', e => {
    if (e.target.classList.contains('modal-back')) modalDismiss();
  });
  return close;
}
function confirmModal(title, bodyHtml, confirmText, danger = false) {
  if (modalDismiss) return Promise.resolve(false);
  return new Promise(resolve => {
    // Escape/backdrop must settle the promise as "not confirmed", or the
    // awaiting action hangs forever with the modal already gone.
    const close = modal(`<h2>${esc(title)}</h2>${bodyHtml}
      <div class="row row-end-spaced">
      <button class="btn ghost" id="mCancel">Close</button>
      <button class="btn ${danger ? 'danger' : ''}" id="mOk">${esc(confirmText)}</button></div>`,
      () => resolve(false));
    $('#mCancel').onclick = () => { close(); resolve(false); };
    $('#mOk').onclick = () => {
      const ack = $('#delAck');
      if (ack && !ack.checked) { toast('Tick the confirmation box first.'); return; }
      close(); resolve(true);
    };
    $('#mOk').focus();
  });
}

const state = {
  view: 'overview', history: [],
  settings: { sources: [], dest: '', label: '', excludes: [], profiles: [],
    retention: { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 } },
  snapshots: [], storage: null, fs: null, preview: null, busy: false,
  search: null,
};
const VIEWS = [
  ['overview', 'Overview', 'Storage, filesystem, and honest limits'],
  ['create', 'Create snapshot', 'Dry-run preview first, then atomic publish'],
  ['snapshots', 'Snapshots', 'Verify, restore, compare, and delete'],
  ['search', 'Search files', 'Find a file in any snapshot and restore just it'],
  ['compare', 'Compare', 'Added, changed, and removed between two snapshots'],
  ['prune', 'Prune & schedule', 'Retention tiers preview and schedule snippets'],
  ['guide', 'Guide', 'Complete user guide'],
  ['support', 'Support & Pro', 'Free app, planned Pro path'],
];
function renderNav() {
  $('#nav').innerHTML = VIEWS.map(([id, label]) =>
    `<button class="nav-item ${state.view === id ? 'active' : ''}" data-view="${id}">
     <span class="dot"></span>${label}</button>`).join('');
  document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => go(b.dataset.view));
}
let createDraft = null;
/* Generation guard: any form edit/navigation invalidates an
   in-flight preview, so a slow scan can never resurrect a stale
   plan over newer form values. */
let previewSeq = 0;
function invalidatePreview() { previewSeq++; state.preview = null; }
function createFormDirty() {
  const dest = document.getElementById('destInput');
  const label = document.getElementById('labelInput');
  const notes = document.getElementById('notesInput');
  const excludes = document.getElementById('excludesInput');
  const savedExcludes = (state.settings.excludes || []).join('\n');
  if (dest && label && notes) {
    return dest.value.trim() !== (state.settings.dest || '') ||
      label.value !== (state.settings.label || '') || notes.value.trim() !== '' ||
      (excludes && excludes.value.trim() !== savedExcludes.trim());
  }
  return !!createDraft && (createDraft.dest.trim() !== (state.settings.dest || '') ||
    createDraft.label !== (state.settings.label || '') || createDraft.notes.trim() !== '' ||
    (createDraft.excludes || '').trim() !== savedExcludes.trim());
}
async function go(view, push = true) {
  if (view !== state.view && state.view === 'create' && createFormDirty()) {
    const ok = await backLawConfirm({
      title: 'Discard unsaved snapshot changes?',
      body: 'The Create snapshot form has unsaved changes (destination, label, or notes). Discard them and leave, or keep editing?',
      keepLabel: 'Keep editing', discardLabel: 'Discard changes',
    });
    if (!ok) return false;
    createDraft = null; invalidatePreview();
  }
  if (push && state.view !== view) state.history.push(state.view);
  state.view = view;
  const meta = VIEWS.find(v => v[0] === view);
  $('#viewTitle').textContent = meta[1];
  $('#viewSub').textContent = meta[2];
  $('#backBtn').hidden = state.history.length === 0;
  $('#drawer').classList.remove('open'); $('#scrim').hidden = true;
  renderNav();
  render();
  return true;
}
let loadSeq = 0;
async function loadSnapshots() {
  const seq = ++loadSeq;
  const dest = state.settings.dest;
  if (!dest) { state.snapshots = []; state.storage = null; state.fs = null; return; }
  const r = await api.list(dest);
  // A slower earlier request must not overwrite a newer destination.
  if (seq !== loadSeq || dest !== state.settings.dest) return;
  state.snapshots = r.snapshots; state.storage = r.storage; state.fs = r.fs;
}
const honesty = `<div class="banner"><strong>File-level snapshots, not system rollback.</strong>
  SnapshotForge protects the folders you choose. It cannot restore a bootable
  operating system. Snapshots are <strong>unencrypted</strong> — protect the
  destination disk accordingly, or export a snapshot as a password-encrypted
  archive from the Snapshots screen.</div>`;

function viewOverview() {
  const s = state.storage;
  const latest = state.snapshots[0];
  return `${honesty}
  <div class="grid">
    <div class="card"><h3>Snapshots</h3><div class="stat">${fmtN(state.snapshots.length)}</div>
      <p>${latest ? `Latest: ${esc(latest.label)} · ${fmtDate(latest.createdAt)}` : 'No snapshots yet at the chosen destination.'}</p>
      <div class="row"><button class="btn" data-go="create">Create snapshot</button>
      <button class="btn ghost" data-go="snapshots">Browse snapshots</button></div></div>
    <div class="card"><h3>Storage overview</h3>
      ${s ? `<p>Apparent size: <strong>${fmtBytes(s.apparentBytes)}</strong><br>
      Estimated unique data: <strong>${fmtBytes(s.estimatedUniqueBytes)}</strong><br>
      Saved by hardlinks: <strong>${fmtBytes(s.linkedBytes)}</strong><br>
      Actual repository usage: <strong>${fmtBytes(s.repoBytes)}</strong>
      (${fmtN(s.repoFiles)} files, ${fmtN(s.hardlinkDuplicates)} hardlink duplicates)</p>`
      : '<p>Choose a destination in Create to see storage usage.</p>'}</div>
    <div class="card"><h3>Filesystem awareness</h3>
      <p>Destination: <span class="mono">${esc(state.settings.dest || 'Not chosen')}</span><br>
      Filesystem: <span class="pill">${esc(state.fs ? state.fs.type : 'unknown')}</span>
      ${state.fs && state.fs.mount ? `mounted at <span class="mono">${esc(state.fs.mount)}</span>` : ''}<br>
      Free space: <strong>${state.fs && state.fs.freeBytes != null ? fmtBytes(state.fs.freeBytes) : 'unknown'}</strong></p>
      <p>Even on btrfs these are file-level copies with hardlinks, not
      subvolume snapshots and not bootable rollback.</p></div>
    <div class="card"><h3>How it protects you</h3><ul class="tight">
      <li>Dry-run preview with exact copy vs. hardlink counts</li>
      <li>SHA-256 manifest and one-click integrity verification</li>
      <li>Atomic publish; cancel and disk-full never fake success</li>
      <li>Restore never deletes or overwrites existing files</li>
      <li>Exclude patterns, saved backup profiles, and daily/weekly/monthly retention tiers</li>
      <li>Search every snapshot and restore single files; optional encrypted archive export</li>
      <li>Fully offline. No account, no tracking.</li></ul></div>
  </div>`;
}
function viewCreate() {
  const p = state.preview;
  const profiles = state.settings.profiles || [];
  return `${honesty}<div class="card">
    <h2>Saved backup profile</h2>
    <p class="muted">A profile saves sources, destination, label, notes,
    exclude patterns, and retention tiers as one reusable backup job.</p>
    <div class="row">
      <select id="profileSelect" class="flex-1" aria-label="Saved backup profile">
        <option value="">${profiles.length ? 'Choose a profile…' : 'No saved profiles yet'}</option>
        ${profiles.map(pr => `<option value="${esc(pr.name)}">${esc(pr.name)}</option>`).join('')}
      </select>
      <button class="btn ghost" id="profileLoad" ${profiles.length ? '' : 'disabled'}>Load</button>
      <button class="btn danger" id="profileDelete" ${profiles.length ? '' : 'disabled'}>Delete</button>
    </div>
    <div class="row">
      <input type="text" id="profileName" class="flex-1" maxlength="120"
        placeholder="Profile name, for example: Home documents" aria-label="Profile name">
      <button class="btn ghost" id="profileSave">Save current form as profile</button>
    </div>
  </div>
  <div class="card spaced-top">
    <h2>Source folders</h2>
    <div id="srcList">${state.settings.sources.map((s, i) =>
      `<div class="row row-tight"><span class="mono flex-1">${esc(s)}</span>
       <button class="btn ghost small" data-remove-src="${i}">Remove</button></div>`).join('')
      || '<p class="muted">No source folders yet.</p>'}</div>
    <div class="row"><button class="btn ghost" id="addSrc">Add source folder…</button></div>
    <label class="field"><span>Destination folder (snapshots live here; use a different disk if possible)</span>
      <input type="text" id="destInput" value="${esc(createDraft ? createDraft.dest : state.settings.dest)}" placeholder="/media/backup/snapshotforge"></label>
    <div class="row"><button class="btn ghost" id="pickDest">Choose destination…</button></div>
    <label class="field"><span>Label</span>
      <input type="text" id="labelInput" maxlength="120" value="${esc(createDraft ? createDraft.label : (state.settings.label || ''))}" placeholder="Before upgrade"></label>
    <label class="field"><span>Notes (optional)</span>
      <textarea id="notesInput" maxlength="2000" placeholder="What changed, why this snapshot matters…">${esc(createDraft ? createDraft.notes : '')}</textarea></label>
    <label class="field"><span>Exclude patterns (one per line, optional)</span>
      <textarea id="excludesInput" placeholder="*.log&#10;node_modules&#10;build/**&#10;cache/">${esc(createDraft ? (createDraft.excludes || '') : (state.settings.excludes || []).join('\n'))}</textarea></label>
    <p class="muted">Patterns are relative to each source folder and
    case-sensitive. <span class="mono">*.log</span> and
    <span class="mono">node_modules</span> match at any depth;
    <span class="mono">build/**</span> excludes a folder tree;
    a trailing <span class="mono">/</span> matches folders only.
    The dry-run preview lists exactly what was excluded.</p>
    <div class="row">
      <button class="btn" id="previewBtn" ${state.busy ? 'disabled' : ''}>Dry-run preview</button>
    </div>
    <div id="previewArea">${p ? previewHtml(p) : ''}</div>
  </div>`;
}
function previewHtml(p) {
  const t = p.totals;
  return `<h3 class="preview-title">Preview — nothing written yet</h3>
  <div class="table-wrap"><table><tbody>
    <tr><th>Files</th><td>${fmtN(t.files)} (${fmtBytes(t.bytes)})</td>
        <th>Folders / symlinks</th><td>${fmtN(t.dirs)} / ${fmtN(t.symlinks)}</td></tr>
    <tr><th>To copy</th><td>${fmtN(t.copiedFiles)} files · ${fmtBytes(t.copiedBytes)}</td>
        <th>To hardlink</th><td>${fmtN(t.linkedFiles)} files · ${fmtBytes(t.linkedBytes)}</td></tr>
    <tr><th>Previous snapshot</th><td>${p.previousId ? esc(p.previousId) : 'None — first snapshot copies everything'}</td>
        <th>Hash engine</th><td>${esc(p.hashEngine)}</td></tr>
    <tr><th>Destination filesystem</th><td>${esc(p.fs.type)}${p.destExists ? '' : ' (folder will be created)'}</td>
        <th>Free space</th><td>${p.freeBytes == null ? 'unknown' : fmtBytes(p.freeBytes)}
        ${p.enoughSpace === false ? '<span class="bad">— not enough</span>' : ''}</td></tr>
    ${t.skipped ? `<tr><th>Skipped</th><td colspan="3">${fmtN(t.skipped)} special or unreadable entries (reported, never silently included)</td></tr>` : ''}
    ${t.excluded ? `<tr><th>Excluded by pattern</th><td colspan="3">${fmtN(t.excluded)} entr(ies) will not be included${p.excludedSamples && p.excludedSamples.length ? `: ${p.excludedSamples.slice(0, 10).map(x => `<span class="mono">${esc(x.rel)}</span> (${esc(x.pattern)})`).join(', ')}${t.excluded > 10 ? `, and ${fmtN(t.excluded - 10)} more` : ''}` : ''}</td></tr>` : ''}
  </tbody></table></div>
  <p class="muted">This preview plan expires in five minutes. If files change, creation stops and asks for a fresh preview.</p>
  <button class="btn" id="createBtn" ${p.enoughSpace === false || state.busy ? 'disabled' : ''}>Create snapshot</button>`;
}
function snapshotRows() {
  if (!state.snapshots.length) {
    return `<div class="empty">No snapshots at <span class="mono">${esc(state.settings.dest || 'the destination')}</span> yet.
      <br><br><button class="btn" data-go="create">Create the first snapshot</button></div>`;
  }
  return `<div class="table-wrap"><table><thead><tr>
    <th>Snapshot</th><th>Date</th><th>Files</th><th>Size</th><th>New data</th><th>Actions</th></tr></thead>
    <tbody>${state.snapshots.map(s => `<tr>
      <td><strong>${esc(s.label)}</strong><br><span class="mono muted">${esc(s.id)}</span>
        ${s.notes ? `<br><span class="muted">${esc(s.notes)}</span>` : ''}
        <br><span class="pill red">unencrypted</span> <span class="pill">${esc(s.fsType || 'unknown fs')}</span></td>
      <td>${fmtDate(s.createdAt)}</td>
      <td>${fmtN(s.totals.files)}</td>
      <td>${fmtBytes(s.totals.bytes)}</td>
      <td>${fmtBytes(s.totals.copiedBytes)}<br><span class="muted">${fmtBytes(s.totals.linkedBytes)} linked</span></td>
      <td><div class="row">
        <button class="btn ghost small" data-verify="${esc(s.id)}">Verify</button>
        <button class="btn ghost small" data-restore="${esc(s.id)}">Restore…</button>
        <button class="btn ghost small" data-export="${esc(s.id)}">Encrypted archive…</button>
        <button class="btn danger small" data-delete="${esc(s.id)}">Delete…</button>
      </div></td></tr>`).join('')}</tbody></table></div>`;
}
function viewSnapshots() {
  return `${honesty}<div class="card"><h2>Snapshots at destination</h2>
    <p class="mono muted">${esc(state.settings.dest || 'No destination chosen — set one in Create.')}</p>
    <div class="row">
      <button class="btn ghost" id="importBtn">Import encrypted archive…</button>
      <span class="muted">Imports a .sfvault archive into this destination as a snapshot. It never overwrites an existing snapshot.</span>
    </div>
    ${snapshotRows()}</div>`;
}
function viewSearch() {
  const r = state.search;
  return `<div class="card"><h2>Search files across snapshots</h2>
    <p class="muted">Searches stored paths in every snapshot at
    <span class="mono">${esc(state.settings.dest || 'the destination')}</span>.
    Tick files from one snapshot, then restore only those.</p>
    <div class="row">
      <input type="text" id="searchInput" class="flex-1" maxlength="200"
        placeholder="File name or path fragment, for example: report.pdf"
        value="${esc(r ? r.query : '')}" aria-label="Search text">
      <button class="btn" id="searchBtn">Search</button>
    </div>
    <div id="searchResult" class="spaced-top">${r ? searchHtml(r) : ''}</div></div>`;
}
function searchHtml(r) {
  if (!r.total) return `<p class="muted">No matches in ${fmtN(r.snapshotsSearched)} snapshot(s).</p>`;
  return `<p>${fmtN(r.total)} match(es) in ${fmtN(r.snapshotsSearched)} snapshot(s)${r.truncated ? ` — showing the first ${fmtN(r.results.length)}; narrow the search to see more` : ''}.</p>
  <div class="table-wrap"><table><thead><tr><th>Restore</th><th>File</th><th>Snapshot</th><th>Size</th></tr></thead>
  <tbody>${r.results.map(x => `<tr>
    <td><label class="check"><input type="checkbox" data-sel="${esc(x.snapshotId)}" value="${esc(x.key)}"><span class="muted">${esc(x.type)}</span></label></td>
    <td class="mono">${esc(x.rel)}</td>
    <td><strong>${esc(x.label)}</strong><br><span class="muted">${fmtDate(x.createdAt)}</span></td>
    <td>${x.type === 'file' ? fmtBytes(x.size) : '—'}</td></tr>`).join('')}</tbody></table></div>
  <div class="row spaced-top"><button class="btn" id="selRestoreBtn">Restore selected…</button>
  <span class="muted">Selected entries must all come from the same snapshot. Existing files are skipped, never overwritten.</span></div>`;
}
function viewCompare() {
  const opts = sel => state.snapshots.map(s =>
    `<option value="${esc(s.id)}" ${s.id === sel ? 'selected' : ''}>${esc(s.label)} · ${fmtDate(s.createdAt)}</option>`).join('');
  const a = state.snapshots[1] ? state.snapshots[1].id : (state.snapshots[0] || {}).id;
  const b = state.snapshots[0] ? state.snapshots[0].id : '';
  return `<div class="card"><h2>Compare two snapshots</h2>
    ${state.snapshots.length < 2 ? '<p class="muted">Create at least two snapshots to compare them.</p>' : `
    <label class="field"><span>Older snapshot</span><select id="cmpA">${opts(a)}</select></label>
    <label class="field"><span>Newer snapshot</span><select id="cmpB">${opts(b)}</select></label>
    <button class="btn" id="cmpBtn">Compare</button>
    <div id="cmpResult" class="spaced-top"></div>`}</div>`;
}
function viewPrune() {
  const ret = state.settings.retention || { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 };
  return `<div class="card"><h2>Prune old snapshots</h2>
    <p>Preview first. The newest snapshot is always kept. Deletion needs a
    separate explicit confirmation and is permanent.</p>
    <label class="field"><span>Keep newest</span>
      <input type="number" id="keepN" min="1" max="100000" value="${ret.keepNewest}"></label>
    <div class="row">
      <label class="field flex-1"><span>Keep daily (days, 0 = off)</span>
        <input type="number" id="keepDaily" min="0" max="3660" value="${ret.daily}"></label>
      <label class="field flex-1"><span>Keep weekly (weeks, 0 = off)</span>
        <input type="number" id="keepWeekly" min="0" max="520" value="${ret.weekly}"></label>
      <label class="field flex-1"><span>Keep monthly (months, 0 = off)</span>
        <input type="number" id="keepMonthly" min="0" max="240" value="${ret.monthly}"></label>
    </div>
    <p class="muted">Retention tiers keep the newest snapshot of each of
    the last days, weeks (starting Monday, UTC), and months, on top of
    the newest snapshots above. Limits: keep newest up to 100,000,
    daily up to 3,660, weekly up to 520, monthly up to 240 — the same
    limits apply to saved profiles, and the preview always uses the
    saved values shown here.</p>
    <label class="field"><span>Also prune older than days (0 = off)</span>
      <input type="number" id="olderDays" min="0" max="36500" value="0"></label>
    <button class="btn" id="pruneBtn">Preview prune</button>
    <div id="pruneResult" class="spaced-top"></div></div>
  <div class="card spaced-top"><h2>Schedule hint</h2>
    <p>SnapshotForge generates schedule text for your review. It never
    installs a cron job or systemd timer silently.</p>
    <div class="row">
      <label class="field flex-1"><span>Hour (0–23)</span><input type="number" id="schedHour" min="0" max="23" value="2"></label>
      <label class="field flex-1"><span>Minute (0–59)</span><input type="number" id="schedMin" min="0" max="59" value="30"></label>
    </div>
    <button class="btn" id="schedBtn">Generate snippets</button>
    <div id="schedResult" class="spaced-top"></div></div>`;
}
function viewSupport() {
  return `<div class="grid">
    <div class="card"><h2>Free and complete</h2>
      <p>Every feature in this release is free: incremental snapshots,
      exclude patterns, saved backup profiles, retention tiers, file
      search with selective restore, optional encrypted archives,
      verification, compare, safe restore, prune, and schedule snippets.
      There is no account and no checkout.</p></div>
    <div class="card"><h2>Pro &amp; sponsor</h2>
      <p>A Pro tier is planned for a future release. Nothing is for sale in
      1.0.11 and no feature is locked behind a placeholder. You can support A.R.J voluntarily through the coffee icon in this app, which opens the official donate page. No feature is locked behind a donation.</p></div>
    <div class="card"><h2>About</h2>
      <p>SnapshotForge 1.0.11 · FORGE brand · Owner and sole credit: A.R.J.<br>
      Proprietary A.R.J license. Unsigned Linux builds; verify SHA256SUMS
      from the release before installing.</p></div></div>`;
}

async function saveSettings(previous) {
  try {
    state.settings = await api.saveSettings(state.settings);
    return true;
  } catch (e) {
    if (previous) state.settings = previous;
    toast(`Settings could not be saved: ${e.message}`);
    return false;
  }
}
const settingsSnapshot = () => JSON.parse(JSON.stringify(state.settings));
function setBusy(busy, text) {
  state.busy = busy;
  document.querySelectorAll('[data-verify],[data-restore],[data-delete],[data-export],#importBtn,#selRestoreBtn')
    .forEach(b => { b.disabled = busy; });
  /* The job bar lives outside the routed content (index.html), so
     progress and Cancel are visible in every view — verify, restore,
     export and import run from Snapshots, not only Create. */
  const area = $('#jobArea');
  if (area) {
    area.hidden = !busy;
    const jt = $('#jobText'); if (jt && busy) jt.textContent = text || 'Working…';
    const jb = $('#jobBar'); if (jb && busy) jb.style.width = '0%';
  }
  const c = $('#cancelBtn'); if (c) c.disabled = !busy;
  const p = $('#previewBtn'); if (p) p.disabled = busy;
  for (const id of ['destInput','labelInput','notesInput','excludesInput','addSrc','pickDest','profileLoad','profileSave','profileDelete','profileName','profileSelect']) {
    const el = document.getElementById(id); if (el) el.disabled = busy;
  }
  document.querySelectorAll('[data-remove-src]').forEach(b => { b.disabled = busy; });
  // The preview is rendered while busy; its Create button must be
  // re-enabled when the job ends or creation is impossible.
  const cb = $('#createBtn');
  if (cb) cb.disabled = busy ||
    !!(state.preview && state.preview.enoughSpace === false);
}
api.onProgress(({ phase, done, total, rel }) => {
  const bar = $('#jobBar'), text = $('#jobText');
  if (bar && total) bar.style.width = `${Math.round(100 * done / total)}%`;
  if (text) text.textContent = `${phase}: ${fmtN(done)} / ${fmtN(total)}${rel ? ` · ${rel}` : ''}`;
});

async function doPreview() {
  if (state.busy) return;
  const seq = ++previewSeq;
  const previous = settingsSnapshot();
  state.settings.dest = $('#destInput').value.trim();
  state.settings.label = $('#labelInput').value;
  state.settings.excludes = $('#excludesInput').value.split(/\r?\n/)
    .map(x => x.trim()).filter(x => x && !x.startsWith('#'));
  if (!await saveSettings(previous)) { render(); return; }
  if (seq !== previewSeq) { toast('Form changed — run the dry-run preview again.'); return; }
  setBusy(true, 'Scanning and hashing (dry run, nothing written)…');
  try {
    const preview = await api.preview({
      sources: state.settings.sources, dest: state.settings.dest,
      label: state.settings.label, notes: $('#notesInput').value,
      excludes: state.settings.excludes,
    });
    if (seq !== previewSeq) {
      // The form changed (or the user navigated away) while scanning:
      // this plan describes old values and must never become Create.
      state.preview = null;
      const area = $('#previewArea');
      if (area) area.innerHTML = '<p class="muted">Form changed — run the dry-run preview again.</p>';
      toast('Form changed during preview — run the dry-run preview again.');
      return;
    }
    state.preview = preview;
    const area = $('#previewArea');
    if (area) { area.innerHTML = previewHtml(state.preview); wireCreate(); }
    toast('Preview ready. Nothing was written.');
  } catch (e) { if (seq === previewSeq) toast(e.message); }
  finally { setBusy(false); }
}
async function doCreate() {
  if (state.busy) return;
  const p = state.preview;
  if (!p) return;
  const ok = await confirmModal('Create this snapshot?',
    `<p>${fmtN(p.totals.copiedFiles)} files (${fmtBytes(p.totals.copiedBytes)}) will be copied and
     ${fmtN(p.totals.linkedFiles)} hardlinked into
     <span class="mono">${esc(state.settings.dest)}</span>.</p>
     <p>The snapshot is unencrypted and file-level only — not bootable system rollback.${p.totals.excluded ? ` ${fmtN(p.totals.excluded)} entr(ies) are excluded by pattern and will not be included.` : ''}</p>`,
    'Create snapshot');
  if (!ok) return;
  setBusy(true, 'Creating snapshot…');
  try {
    const r = await api.create({ token: p.token });
    invalidatePreview(); createDraft = null;
    const notesEl = $('#notesInput'); if (notesEl) notesEl.value = '';
    await loadSnapshots();
    toast(`Snapshot ${r.id} created: ${fmtBytes(r.totals.copiedBytes)} copied, ${fmtBytes(r.totals.linkedBytes)} hardlinked.` +
      (r.totals.linkFallbacks ? ` ${fmtN(r.totals.linkFallbacks)} hardlink fallback(s) were copied instead.` : ''));
    go('snapshots');
  } catch (e) { toast(e.message); }
  finally { setBusy(false); }
}
async function doVerify(id) {
  if (state.busy) { toast('Another snapshot job is already running.'); return; }
  setBusy(true);
  toast('Verifying SHA-256 manifest…');
  try {
    const r = await api.verify({ dest: state.settings.dest, id });
    await confirmModal(r.ok ? 'Integrity verified' : 'Integrity problems found',
      r.ok ? `<p class="ok">All ${fmtN(r.checkedFiles)} files match the SHA-256 manifest
        (${esc(r.hashEngine)}). No tampering or damage detected.</p>`
        : `<p class="bad">${fmtN(r.problemCount)} problem(s). Treat this snapshot as untrusted.</p>
           <ul class="tight">${r.problems.map(p => `<li><span class="mono">${esc(p.rel)}</span> — ${esc(p.problem)}</li>`).join('')}</ul>`,
      'Close', !r.ok);
  } catch (e) { toast(e.message); }
  finally { setBusy(false); }
}
async function doRestore(id, selection = null) {
  if (state.busy) { toast('Another snapshot job is already running.'); return; }
  setBusy(true);
  try {
  const target = await api.pickFolder('Choose restore location (existing files are never overwritten)');
  if (!target) return;
    const plan = await api.restorePlan({ dest: state.settings.dest, id, target, selection });
    if (plan.enoughSpace === false) {
      toast(`Not enough free space at the restore location: need about ${fmtBytes(plan.neededBytes)}, only ${fmtBytes(plan.freeBytes)} available. Nothing was restored.`);
      return;
    }
    const ok = await confirmModal('Restore this snapshot?',
      `<p>Restore <strong>${fmtN(plan.restoreFiles)} files (${fmtBytes(plan.restoreBytes)})</strong>${plan.selectedCount != null ? ` from ${fmtN(plan.selectedCount)} selected entr(ies)` : ''}
       into <span class="mono">${esc(plan.target)}</span>.</p>
       <p>Free space at the restore location: <strong>${plan.freeBytes == null ? 'unknown' : fmtBytes(plan.freeBytes)}</strong> (about ${fmtBytes(plan.neededBytes)} needed).</p>
       <p>${fmtN(plan.conflicts)} existing file(s) conflict and will be
       <strong>skipped, never deleted or overwritten</strong>.
       ${fmtN(plan.refusedLinks)} symbolic link(s) escape the target and will be refused.</p>
       ${plan.conflictSamples.length ? `<ul class="tight">${plan.conflictSamples.map(c => `<li class="mono">${esc(c)}</li>`).join('')}</ul>` : ''}`,
      'Restore now');
    if (!ok) return;
    const r = await api.restoreExecute({ token: plan.token });
    toast(`Restored ${fmtN(r.restored)} items (${fmtBytes(r.restoredBytes)}); skipped ${fmtN(r.skippedExisting)} existing; refused ${fmtN(r.refusedLinks)} links.`);
  } catch (e) { toast(e.message); }
  finally { setBusy(false); }
}
async function doDelete(ids, title) {
  if (state.busy) { toast('Another snapshot job is already running.'); return; }
  setBusy(true);
  try {
    const plan = await api.deletePlan({ dest: state.settings.dest, ids });
    const ok = await confirmModal(title,
      `<p>Permanently delete ${fmtN(plan.snapshots.length)} snapshot(s)?</p>
       <ul class="tight">${plan.snapshots.slice(0, 100).map(s => `<li><strong>${esc(s.label)}</strong>
         <span class="mono muted">${esc(s.id)}</span> · ${fmtDate(s.createdAt)} · ${fmtBytes(s.bytes)}</li>`).join('')}</ul>
       ${plan.snapshots.length > 100 ? `<p class="muted">…and ${fmtN(plan.snapshots.length - 100)} more.</p>` : ''}
       <p>Hardlinked content shared with other snapshots survives. This cannot be undone.</p>
       <label class="check"><input type="checkbox" id="delAck">
       <span>I understand this deletion is permanent.</span></label>`,
      'Delete permanently', true);
    if (!ok) return;
    const r = await api.deleteExecute({ token: plan.token });
    await loadSnapshots(); render();
    const failed = r.results.filter(x => !x.ok);
    toast(failed.length ? `Deleted with ${failed.length} failure(s): ${failed[0].error}`
      : `Deleted ${fmtN(r.results.length)} snapshot(s).`);
  } catch (e) { toast(e.message); }
  finally { setBusy(false); }
}

function passwordModal(title, bodyHtml, confirmText, needConfirm) {
  if (modalDismiss) return Promise.resolve(null);
  return new Promise(resolve => {
    const close = modal(`<h2>${esc(title)}</h2>${bodyHtml}
      <label class="field"><span>Archive password</span>
      <input type="password" id="pwInput" autocomplete="new-password" maxlength="1024"></label>
      ${needConfirm ? `<label class="field"><span>Repeat password</span>
      <input type="password" id="pwInput2" autocomplete="new-password" maxlength="1024"></label>` : ''}
      <div class="row row-end-spaced">
      <button class="btn ghost" id="mCancel">Close</button>
      <button class="btn" id="mOk">${esc(confirmText)}</button></div>`,
      () => resolve(null));
    $('#mCancel').onclick = () => { close(); resolve(null); };
    $('#mOk').onclick = () => {
      const pw = $('#pwInput').value;
      if (needConfirm && pw.length < 8) { toast('Use at least 8 characters; 12 or more is strongly recommended.'); return; }
      if (needConfirm && pw !== $('#pwInput2').value) { toast('The two passwords do not match.'); return; }
      if (!pw) { toast('Enter the archive password.'); return; }
      close(); resolve(pw);
    };
    $('#pwInput').focus();
  });
}
async function doExportEncrypted(id) {
  if (state.busy) { toast('Another snapshot job is already running.'); return; }
  const pw = await passwordModal('Export encrypted archive',
    `<p>Snapshot <span class="mono">${esc(id)}</span> will be written as one
     password-encrypted .sfvault file (scrypt + AES-256-GCM), then
     re-decrypted and hash-verified before it is published.</p>
     <p><strong>The password cannot be recovered.</strong> Anyone with the
     file and the password can read the snapshot. The password is never stored.
     If you choose a location where a file already exists, you will be
     asked explicitly before anything is replaced.</p>`,
    'Choose location and export', true);
  if (!pw) return;
  setBusy(true, 'Encrypting archive…');
  try {
    const r = await api.exportEncrypted({ dest: state.settings.dest, id, password: pw });
    if (!r.cancelled) toast(`Encrypted archive written and read-back verified: ${r.path} (${fmtBytes(r.bytes)}).`);
  } catch (e) { toast(e.message); }
  finally { setBusy(false); }
}
async function doImportEncrypted() {
  if (state.busy) { toast('Another snapshot job is already running.'); return; }
  if (!state.settings.dest) { toast('Choose a destination in Create first.'); return; }
  const pw = await passwordModal('Import encrypted archive',
    `<p>The archive will be decrypted into
     <span class="mono">${esc(state.settings.dest)}</span> and published as a
     snapshot only after its authentication tag and every file hash verify.
     An existing snapshot is never overwritten.</p>`,
    'Choose archive and import', false);
  if (!pw) return;
  setBusy(true, 'Decrypting archive…');
  try {
    const r = await api.importEncrypted({ dest: state.settings.dest, password: pw });
    if (!r.cancelled) {
      await loadSnapshots(); render();
      toast(`Imported snapshot ${r.id} (${r.label}). Verify it before relying on it.`);
    }
  } catch (e) { toast(e.message); }
  finally { setBusy(false); }
}

function wireCreate() {
  for (const id of ['destInput', 'labelInput', 'notesInput', 'excludesInput']) {
    const input = document.getElementById(id);
    if (input) input.addEventListener('input', () => {
      createDraft = {
        dest: $('#destInput').value, label: $('#labelInput').value,
        notes: $('#notesInput').value, excludes: $('#excludesInput').value,
      };
      // Editing after a preview invalidates its plan: creating from it
      // would silently use the old destination/label/notes.
      const hadPreview = !!state.preview;
      invalidatePreview();
      if (hadPreview) {
        const area = $('#previewArea');
        if (area) area.innerHTML = '<p class="muted">Form changed — run the dry-run preview again.</p>';
      }
    });
  }
  const add = $('#addSrc');
  if (add) add.onclick = async () => {
    if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
    const folder = await api.pickFolder('Choose a source folder');
    if (folder && !state.settings.sources.includes(folder)) {
      const previous = settingsSnapshot();
      state.settings.sources.push(folder); invalidatePreview();
      await saveSettings(previous); render();
    }
  };
  document.querySelectorAll('[data-remove-src]').forEach(b => b.onclick = async () => {
    if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
    const previous = settingsSnapshot();
    state.settings.sources.splice(Number(b.dataset.removeSrc), 1);
    invalidatePreview(); await saveSettings(previous); render();
  });
  const pick = $('#pickDest');
  if (pick) pick.onclick = async () => {
    if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
    const folder = await api.pickFolder('Choose destination folder');
    if (folder) {
      const previous = settingsSnapshot();
      state.settings.dest = folder; invalidatePreview();
      if (createDraft) createDraft.dest = folder;
      if (await saveSettings(previous)) await loadSnapshots().catch(e => toast(e.message));
      else if (createDraft) createDraft.dest = state.settings.dest;
      render();
    }
  };
  const profileSave = $('#profileSave');
  if (profileSave) profileSave.onclick = async () => {
    if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
    const name = $('#profileName').value.trim() || $('#profileSelect').value;
    if (!name) { toast('Give the profile a name first.'); return; }
    const previous = settingsSnapshot();
    const profile = {
      name, sources: [...state.settings.sources],
      dest: $('#destInput').value.trim(), label: $('#labelInput').value,
      notes: $('#notesInput').value,
      excludes: $('#excludesInput').value.split(/\r?\n/)
        .map(x => x.trim()).filter(x => x && !x.startsWith('#')),
      retention: { ...(state.settings.retention ||
        { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 }) },
    };
    state.settings.profiles = [
      ...state.settings.profiles.filter(x => x.name.toLowerCase() !== name.toLowerCase()),
      profile,
    ];
    if (await saveSettings(previous)) { toast(`Backup profile "${name}" saved.`); render(); }
  };
  const profileLoad = $('#profileLoad');
  if (profileLoad) profileLoad.onclick = async () => {
    if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
    const name = $('#profileSelect').value;
    const profile = state.settings.profiles.find(x => x.name === name);
    if (!profile) { toast('Choose a profile to load.'); return; }
    const previous = settingsSnapshot();
    state.settings.sources = [...profile.sources];
    state.settings.dest = profile.dest;
    state.settings.label = profile.label;
    state.settings.excludes = [...profile.excludes];
    state.settings.retention = { ...profile.retention };
    createDraft = { dest: profile.dest, label: profile.label,
      notes: profile.notes, excludes: profile.excludes.join('\n') };
    invalidatePreview();
    if (await saveSettings(previous)) {
      await loadSnapshots().catch(e => toast(e.message));
      toast(`Backup profile "${name}" loaded. Run the dry-run preview to check it.`);
    } else createDraft = null;
    render();
  };
  const profileDelete = $('#profileDelete');
  if (profileDelete) profileDelete.onclick = async () => {
    if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
    const name = $('#profileSelect').value;
    if (!name) { toast('Choose a profile to delete.'); return; }
    const ok = await confirmModal('Delete this backup profile?',
      `<p>Profile <strong>${esc(name)}</strong> will be removed. Snapshots are not affected.</p>`,
      'Delete profile', true);
    if (!ok) return;
    const previous = settingsSnapshot();
    state.settings.profiles = state.settings.profiles.filter(x => x.name !== name);
    if (await saveSettings(previous)) { toast(`Backup profile "${name}" deleted.`); render(); }
  };
  const prev = $('#previewBtn'); if (prev) prev.onclick = doPreview;
  const create = $('#createBtn'); if (create) create.onclick = doCreate;
}
function wire() {
  document.querySelectorAll('[data-go]').forEach(b => b.onclick = () => go(b.dataset.go));
  wireCreate();
  document.querySelectorAll('[data-verify]').forEach(b => b.onclick = () => doVerify(b.dataset.verify));
  document.querySelectorAll('[data-restore]').forEach(b => b.onclick = () => doRestore(b.dataset.restore));
  document.querySelectorAll('[data-delete]').forEach(b => b.onclick = () =>
    doDelete([b.dataset.delete], 'Delete this snapshot?'));
  document.querySelectorAll('[data-export]').forEach(b => b.onclick = () =>
    doExportEncrypted(b.dataset.export));
  const importBtn = $('#importBtn');
  if (importBtn) importBtn.onclick = doImportEncrypted;
  const searchBtn = $('#searchBtn');
  if (searchBtn) {
    const runSearch = async () => {
      if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
      if (!state.settings.dest) { toast('Choose a destination in Create first.'); return; }
      try {
        state.search = await api.search({
          dest: state.settings.dest, query: $('#searchInput').value,
        });
        render();
      } catch (e) { toast(e.message); }
    };
    searchBtn.onclick = runSearch;
    $('#searchInput').addEventListener('keydown', e => {
      if (e.key === 'Enter') runSearch();
    });
  }
  const selRestore = $('#selRestoreBtn');
  if (selRestore) selRestore.onclick = () => {
    const checked = [...document.querySelectorAll('[data-sel]:checked')];
    if (!checked.length) { toast('Tick at least one file to restore.'); return; }
    const ids = [...new Set(checked.map(c => c.dataset.sel))];
    if (ids.length > 1) {
      toast('Selected entries come from more than one snapshot. Restore one snapshot at a time.');
      return;
    }
    doRestore(ids[0], checked.map(c => c.value));
  };
  const cmp = $('#cmpBtn');
  if (cmp) cmp.onclick = async () => {
    try {
      const r = await api.compare({ dest: state.settings.dest, a: $('#cmpA').value, b: $('#cmpB').value });
      const counts = r.counts || {};
      const list = (title, items, cls, total) => `<h3>${title} (${fmtN(total == null ? items.length : total)})</h3>
        ${items.length ? `<ul class="tight">${items.slice(0, 100).map(e =>
          `<li class="mono ${cls}">${esc(e.rel)}</li>`).join('')}</ul>
          ${(total == null ? items.length : total) > 100 ? `<p class="muted">…and ${fmtN((total == null ? items.length : total) - 100)} more.</p>` : ''}`
          : '<p class="muted">None.</p>'}`;
      $('#cmpResult').innerHTML =
        `<p><span class="pill ok">${fmtN(r.unchanged)} unchanged</span></p>` +
        list('Added', r.added, 'ok', counts.added) +
        list('Changed', r.changed.map(c => c.after), '', counts.changed) +
        list('Removed', r.removed, 'bad', counts.removed);
    } catch (e) { toast(e.message); }
  };
  const prune = $('#pruneBtn');
  if (prune) prune.onclick = async () => {
    try {
      const previous = settingsSnapshot();
      state.settings.retention = {
        keepNewest: Number($('#keepN').value), daily: Number($('#keepDaily').value),
        weekly: Number($('#keepWeekly').value), monthly: Number($('#keepMonthly').value),
      };
      await saveSettings(previous);
      // Preview exactly the saved (clamped) policy, never raw typed
      // values that saving may have adjusted, and show the adjustment.
      const saved = state.settings.retention;
      $('#keepN').value = saved.keepNewest;
      $('#keepDaily').value = saved.daily;
      $('#keepWeekly').value = saved.weekly;
      $('#keepMonthly').value = saved.monthly;
      const older = Math.min(36500, Math.max(0,
        Math.floor(Number($('#olderDays').value) || 0)));
      $('#olderDays').value = older;
      const r = await api.prunePlan({
        dest: state.settings.dest,
        keepNewest: saved.keepNewest, olderThanDays: older,
        daily: saved.daily, weekly: saved.weekly, monthly: saved.monthly,
      });
      $('#pruneResult').innerHTML = r.candidates.length
        ? `<p>${fmtN(r.totalCandidates == null ? r.candidates.length : r.totalCandidates)} snapshot(s) outside the policy${r.totalCandidates > r.candidates.length ? ` (showing the first ${fmtN(r.candidates.length)}; preview again after deleting to continue)` : ''}:</p>
           <ul class="tight">${r.candidates.slice(0, 100).map(s => `<li><strong>${esc(s.label)}</strong>
             <span class="mono muted">${esc(s.id)}</span> · ${fmtDate(s.createdAt)}</li>`).join('')}</ul>
           ${r.candidates.length > 100 ? `<p class="muted">…and ${fmtN(r.candidates.length - 100)} more in this batch.</p>` : ''}
           <button class="btn danger" id="pruneExec">Delete these…</button>`
        : '<p class="ok">Nothing to prune. Every snapshot is inside the policy.</p>';
      const exec = $('#pruneExec');
      if (exec) exec.onclick = () => doDelete(r.candidates.map(s => s.id), 'Prune these snapshots?');
    } catch (e) { toast(e.message); }
  };
  const sched = $('#schedBtn');
  if (sched) sched.onclick = async () => {
    try {
      const r = await api.schedule({
        sources: state.settings.sources, dest: state.settings.dest,
        excludes: state.settings.excludes || [],
        label: 'Scheduled snapshot',
        hour: Number($('#schedHour').value), minute: Number($('#schedMin').value),
      });
      $('#schedResult').innerHTML = `
        <p class="muted">Review, then install yourself. Nothing was installed.</p>
        <label class="field"><span>cron</span><textarea class="code" readonly id="cronText">${esc(r.cron)}</textarea></label>
        <button class="btn ghost small" data-copy="cronText">Copy cron snippet</button>
        <label class="field"><span>systemd user timer</span><textarea class="code" readonly id="systemdText">${esc(r.systemd)}</textarea></label>
        <button class="btn ghost small" data-copy="systemdText">Copy systemd snippet</button>`;
      document.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => {
        try {
          await navigator.clipboard.writeText(document.getElementById(b.dataset.copy).value);
          toast('Snippet copied. Review it before installing.');
        } catch { toast('Copy failed; select the snippet text and copy it manually.'); }
      });
    } catch (e) { toast(e.message); }
  };
}
function render() {
  const views = {
    overview: viewOverview, create: viewCreate, snapshots: viewSnapshots,
    search: viewSearch, compare: viewCompare, prune: viewPrune,
    guide: () => `<div class="card guide">${window.SF_GUIDE}</div>`,
    support: viewSupport,
  };
  $('#content').innerHTML = views[state.view]();
  wire();
}
$('#cancelBtn').onclick = () => api.cancel();
$('#menuBtn').onclick = () => { $('#drawer').classList.add('open'); $('#scrim').hidden = false; };
$('#scrim').onclick = () => { $('#drawer').classList.remove('open'); $('#scrim').hidden = true; };
$('#backBtn').onclick = async () => {
  const prev = state.history[state.history.length - 1];
  if (prev && await go(prev, false)) state.history.pop();
};
$('#refreshBtn').onclick = async () => {
  if (state.busy) { toast('Wait for the running snapshot job to finish.'); return; }
  if (state.view === 'create' && createFormDirty()) {
    const ok = await backLawConfirm({
      title: 'Discard unsaved snapshot changes?',
      body: 'Refreshing will discard the unsaved destination, label, or notes in the Create snapshot form.',
      keepLabel: 'Keep editing', discardLabel: 'Discard and refresh',
    });
    if (!ok) return;
    createDraft = null; invalidatePreview();
  }
  try { await loadSnapshots(); render(); toast('Refreshed.'); }
  catch (e) { toast(e.message); }
};
$('#reduceMotion').onchange = e => document.body.classList.toggle('reduced-motion', e.target.checked);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (modalDismiss) modalDismiss();
    $('#drawer').classList.remove('open'); $('#scrim').hidden = true;
  }
});
(async () => {
  try {
    const s = await api.state();
    state.settings = s.settings;
    if (s.settingsWarning) toast(s.settingsWarning);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      $('#reduceMotion').checked = true; document.body.classList.add('reduced-motion');
    }
    await loadSnapshots();
  } catch (e) { toast(e.message); }
  go('overview', false);
})();

/* ---------- Back law (2026-12-17) ----------
   Internal Back/navigation is immediate unless unsaved changes or a running
   operation would be lost; then a clear Keep/Discard (or Stay/Cancel)
   choice is shown. The renderer also reports dirty/running state to the
   main process, which asks Stay / Exit before the window closes. */
function backLawConfirm({ title, body, keepLabel = 'Keep editing', discardLabel = 'Discard' }) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', title);
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;' +
      'align-items:center;justify-content:center;padding:18px;box-sizing:border-box;' +
      'background:rgba(0,0,0,.72)';
    const card = document.createElement('div');
    card.style.cssText = 'box-sizing:border-box;width:min(440px,92vw);max-height:88vh;overflow:auto;' +
      'background:linear-gradient(160deg,#1c1a17,#0a0a0c 55%);color:#f5efe2;' +
      'border:1px solid #e8b33c;border-radius:16px;padding:22px;' +
      'box-shadow:0 18px 50px rgba(0,0,0,.65),inset 0 1px 0 rgba(255,255,255,.14);' +
      'font:15px/1.5 system-ui,sans-serif';
    const h = document.createElement('h2');
    h.textContent = title;
    h.style.cssText = 'margin:0 0 10px;font-size:19px;color:#ffd977;overflow-wrap:anywhere';
    const p = document.createElement('p');
    p.textContent = body;
    p.style.cssText = 'margin:0 0 18px;color:#e8e0cd;overflow-wrap:anywhere';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap';
    const keep = document.createElement('button');
    keep.type = 'button'; keep.textContent = keepLabel;
    keep.style.cssText = 'min-height:44px;padding:10px 18px;border-radius:10px;cursor:pointer;' +
      'background:transparent;color:#ffd977;border:1px solid #e8b33c;font:inherit;font-weight:600';
    const discard = document.createElement('button');
    discard.type = 'button'; discard.textContent = discardLabel;
    discard.style.cssText = 'min-height:44px;padding:10px 18px;border-radius:10px;cursor:pointer;' +
      'background:linear-gradient(160deg,#ff4d55,#b3001b);color:#fff;border:1px solid #ff8a90;' +
      'font:inherit;font-weight:700;box-shadow:inset 0 1px 0 rgba(255,255,255,.35)';
    const done = value => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(value);
    };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    };
    document.addEventListener('keydown', onKey, true);
    keep.addEventListener('click', () => done(false));
    discard.addEventListener('click', () => done(true));
    overlay.addEventListener('click', e => { if (e.target === overlay) done(false); });
    row.append(keep, discard);
    card.append(h, p, row);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    keep.focus();
  });
}
let __backLawLastState = '';
function backLawReport(bridge, dirty, running, detail) {
  const state = { dirty: !!dirty, running: !!running, detail: detail || '' };
  const key = JSON.stringify(state);
  if (key === __backLawLastState) return;
  __backLawLastState = key;
  try {
    if (bridge && typeof bridge.reportExitState === 'function') bridge.reportExitState(state);
  } catch { /* main process also tracks running work itself */ }
}
function backLawWatch(bridge, check) {
  const tick = () => {
    try {
      const r = check() || {};
      backLawReport(bridge, r.dirty, r.running, r.detail);
    } catch { /* a transient DOM state must never break the app */ }
  };
  tick();
  setInterval(tick, 600);
}

backLawWatch(window.snapshotForge, () => ({
  dirty: createFormDirty(),
  running: !!state.busy,
  detail: state.busy ? 'A snapshot job is running.'
    : createFormDirty() ? 'The Create snapshot form has unsaved changes.' : '',
}));
