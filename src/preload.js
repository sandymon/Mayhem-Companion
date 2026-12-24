const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['view', 'lcu', 'tierlist', 'toast', 'challenge', 'offer'];

contextBridge.exposeInMainWorld('mayhem', {
  init: () => ipcRenderer.invoke('init'),
  lookup: (query) => ipcRenderer.invoke('lookup', query),
  refresh: () => ipcRenderer.invoke('refresh'),
  importItemSet: () => ipcRenderer.invoke('import-itemset'),
  applySpells: () => ipcRenderer.invoke('apply-spells'),
  setSetting: (key, value) => ipcRenderer.invoke('set-setting', key, value),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  showChallenge: () => ipcRenderer.invoke('show-challenge'),
  on: (channel, fn) => {
    if (CHANNELS.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  },
});
