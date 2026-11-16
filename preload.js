const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  processAudio: (payload) => ipcRenderer.invoke('process-audio', payload),
  answerText: (payload) => ipcRenderer.invoke('answer-text', payload),
  askText: (payload) => ipcRenderer.invoke('ask-text', payload),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  on: (channel, fn) => ipcRenderer.on(channel, (_e, ...a) => fn(...a)),
});
