'use strict';
/* SnapshotForge overflow-audit stub. Hostile seeded data only:
   long unbroken paths, labels, ids, notes and huge counts/sizes.
   No filesystem access. */
const { contextBridge } = require('electron');
const LONG = 'extremely-long-unbroken-hostile-label-that-must-never-overflow-its-frame-0123456789';
const DEST = '/media/backup/' + LONG + '/snapshotforge-repository';
const snap = (label, id, files, bytes) => ({
  label, id, createdAt: '2026-12-17T03:45:38.000Z',
  notes: LONG + ' ' + LONG, fsType: 'ext4-' + LONG,
  totals: { files, bytes, copiedBytes: bytes / 2, linkedBytes: bytes / 2 },
});
const snapshots = [
  snap(LONG, '20261217-034538-' + LONG, 123456789, 9876543210987654),
  snap('Before upgrade ' + LONG, '20261216-120000-' + LONG, 98765432, 876543210987654),
];
contextBridge.exposeInMainWorld('snapshotForge', {
  reportExitState: () => {},
  state: async () => ({ settings: {
    sources: ['/home/user/' + LONG + '/documents', '/home/user/' + LONG + '/pictures'],
    dest: DEST, label: LONG, excludes: ['*.log', LONG + '/**'],
    profiles: [{ name: LONG, sources: [], dest: DEST, label: '', notes: '',
      excludes: [], retention: { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 } }],
    retention: { keepNewest: 5, daily: 7, weekly: 4, monthly: 6 },
  } }),
  pickFolder: async () => '/home/user/' + LONG + '/chosen-folder',
  saveSettings: async settings => settings,
  preview: async () => ({
    token: 'overflow-preview', previousId: snapshots[0].id,
    hashEngine: 'rust-sha256-' + LONG, destExists: true, enoughSpace: true,
    fs: { type: 'ext4-' + LONG }, freeBytes: 123456789012345678,
    totals: { files: 123456789, bytes: 9876543210987654, dirs: 9876543,
      symlinks: 1234567, copiedFiles: 87654321, copiedBytes: 8765432109876543,
      linkedFiles: 76543210, linkedBytes: 7654321098765432, skipped: 123456, excluded: 654321 },
    excludedSamples: [{ rel: LONG + '/debug.log', pattern: '*.log' }],
  }),
  create: async () => ({ id: snapshots[0].id, totals: snapshots[0].totals }),
  cancel: async () => ({ ok: true }),
  list: async () => ({
    snapshots,
    storage: { apparentBytes: 9876543210987654, estimatedUniqueBytes: 8765432109876543,
      linkedBytes: 7654321098765432, repoBytes: 6543210987654321,
      repoFiles: 123456789, hardlinkDuplicates: 98765432 },
    fs: { type: 'ext4-' + LONG, mount: '/media/' + LONG, freeBytes: 123456789012345678 },
  }),
  verify: async () => ({ ok: false, checkedFiles: 123456789, hashEngine: 'rust-' + LONG,
    problemCount: 1234567,
    problems: [{ rel: LONG + '/' + LONG + '/file.bin', problem: LONG + ' ' + LONG }] }),
  compare: async () => ({
    unchanged: 123456789,
    added: [{ rel: LONG + '/' + LONG + '/added-file.bin' }],
    changed: [{ after: { rel: LONG + '/' + LONG + '/changed-file.bin' } }],
    removed: [{ rel: LONG + '/' + LONG + '/removed-file.bin' }],
  }),
  restorePlan: async () => ({ token: 'r', restoreFiles: 123456789,
    restoreBytes: 9876543210987654, target: '/home/user/' + LONG,
    conflicts: 1234567, refusedLinks: 7654321,
    conflictSamples: [LONG + '/existing-file.bin'] }),
  restoreExecute: async () => ({ restored: 1, restoredBytes: 1, skippedExisting: 0, refusedLinks: 0 }),
  deletePlan: async () => ({ token: 'd', snapshots: snapshots.map(s => ({
    label: s.label, id: s.id, createdAt: s.createdAt, bytes: s.totals.bytes })) }),
  deleteExecute: async () => ({ results: [{ ok: true }] }),
  prunePlan: async () => ({ candidates: snapshots }),
  schedule: async () => ({
    cron: '30 2 * * * /usr/bin/snapshotforge --source /home/user/' + LONG +
      ' --destination ' + DEST + ' --label ' + LONG,
    systemd: '[Service]\nExecStart=/usr/bin/snapshotforge --destination ' + DEST +
      ' --label ' + LONG + '\n[Timer]\nOnCalendar=*-*-* 02:30:00',
  }),
  search: async () => ({ query: LONG, total: 1234567, truncated: true,
    snapshotsSearched: 98765,
    results: [{ snapshotId: snapshots[0].id, label: LONG,
      createdAt: snapshots[0].createdAt, src: 0,
      rel: LONG + '/' + LONG + '/report.pdf', type: 'file',
      size: 9876543210987654, key: '0:' + LONG + '/report.pdf' }] }),
  exportEncrypted: async () => ({ cancelled: false, path: DEST + '/x.sfvault', bytes: 123456789 }),
  importEncrypted: async () => ({ cancelled: true }),
  openGithub: async () => {},
  onProgress: () => {},
});
