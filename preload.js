// preload.js — the game's bridge to the main process (registered next to the SDK preload).
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('host', {
    getKey: () => ipcRenderer.invoke('key:get'),
    setKey: (key) => ipcRenderer.invoke('key:set', key),
    forgetKey: () => ipcRenderer.invoke('key:forget'),
    loadLogbook: () => ipcRenderer.invoke('logbook:load'),
    addLogbookEntry: (entry) => ipcRenderer.invoke('logbook:add', entry),
    deleteData: () => ipcRenderer.invoke('data:delete'),
    loadSample: () => ipcRenderer.invoke('sample:load'),
    saveRecording: (json) => ipcRenderer.invoke('sample:save', json),
    quit: () => ipcRenderer.send('app:quit'),
});
