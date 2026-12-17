'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('snapshotForge', {
  reportExitState: state => { ipcRenderer.invoke('back-law:state', state).catch(() => {}); },
  state: () => ipcRenderer.invoke('sf:state'),
  pickFolder: title => ipcRenderer.invoke('sf:pick-folder', { title }),
  saveSettings: settings => ipcRenderer.invoke('sf:save-settings', settings),
  preview: req => ipcRenderer.invoke('sf:preview', req),
  create: req => ipcRenderer.invoke('sf:create', req),
  cancel: () => ipcRenderer.invoke('sf:cancel'),
  list: dest => ipcRenderer.invoke('sf:list', { dest }),
  verify: req => ipcRenderer.invoke('sf:verify', req),
  compare: req => ipcRenderer.invoke('sf:compare', req),
  restorePlan: req => ipcRenderer.invoke('sf:restore-plan', req),
  restoreExecute: req => ipcRenderer.invoke('sf:restore-execute', req),
  deletePlan: req => ipcRenderer.invoke('sf:delete-plan', req),
  deleteExecute: req => ipcRenderer.invoke('sf:delete-execute', req),
  prunePlan: req => ipcRenderer.invoke('sf:prune-plan', req),
  schedule: req => ipcRenderer.invoke('sf:schedule', req),
  openGithub: () => ipcRenderer.invoke('sf:open-github'),
  onProgress: cb => ipcRenderer.on('sf:progress', (_e, data) => cb(data)),
});
