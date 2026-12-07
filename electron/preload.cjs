const { contextBridge, ipcRenderer } = require('electron');

// Expose printer API to the renderer process
contextBridge.exposeInMainWorld('electronAPI', {
  // Check if running in Electron
  isElectron: true,

  sharing: {
    info: () => ipcRenderer.invoke('sharing:info'),
    shouldResume: () => ipcRenderer.invoke('sharing:shouldResume'),
    start: credentials => ipcRenderer.invoke('sharing:start', credentials),
    authorize: credentials => ipcRenderer.invoke('sharing:authorize', credentials),
    stop: () => ipcRenderer.invoke('sharing:stop'),
    newCode: () => ipcRenderer.invoke('sharing:newCode'),
    approve: id => ipcRenderer.invoke('sharing:approve', id),
    revoke: id => ipcRenderer.invoke('sharing:revoke', id),
    join: details => ipcRenderer.invoke('sharing:join', details),
    poll: () => ipcRenderer.invoke('sharing:poll'),
    readHistory: (store, offset) => ipcRenderer.invoke('sharing:readHistory', store, offset),
    leave: () => ipcRenderer.invoke('sharing:leave'),
    publish: snapshot => ipcRenderer.invoke('sharing:publish', snapshot),
  },

  // Printer operations
  printer: {
    checkStatus: (printers) => ipcRenderer.invoke('printer:check-status', printers),
    setMeta: (printer) => ipcRenderer.invoke('printer:set-meta', printer),
    connect: (printer) => ipcRenderer.invoke('printer:connect', printer),
    disconnect: (printerId) => ipcRenderer.invoke('printer:disconnect', printerId),
    sendCommand: (printerId, command, options) => 
      ipcRenderer.invoke('printer:send-command', { printerId, command, options }),
  },

  // One-to-One Print Mode (Protocol v2.6 §6.1)
  oneToOne: {
    attach: (printerId) => ipcRenderer.invoke('oneToOne:attach', { printerId }),
    detach: (printerId) => ipcRenderer.invoke('oneToOne:detach', { printerId }),
    sendMD: (printerId, command) => ipcRenderer.invoke('oneToOne:sendMD', { printerId, command }),
    onAck: (callback) => {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('oneToOne:ack', handler);
      return () => ipcRenderer.removeListener('oneToOne:ack', handler);
    },
  },

  // Hotfolder operations
  hotfolder: {
    configure: (config) => ipcRenderer.invoke('hotfolder:configure', config),
  },

  // Firmware USB preparation (Dev Portal utility)
  firmware: {
    listDrives: () => ipcRenderer.invoke('firmware:list-drives'),
    writePackage: (payload) => ipcRenderer.invoke('firmware:write-package', payload),
  },

  relay: {
    getInfo: () => ipcRenderer.invoke('relay:get-info'),
  },

  // Track-n-Trace TCP endpoint (Phase 1)
  tnt: {
    getState: () => ipcRenderer.invoke('tnt:get-state'),
    getConfig: () => ipcRenderer.invoke('tnt:get-config'),
    setConfig: (cfg) => ipcRenderer.invoke('tnt:set-config', cfg),
    send: (opcode, payload) => ipcRenderer.invoke('tnt:send', { opcode, payload }),
    setLastSerial: (n) => ipcRenderer.invoke('tnt:set-last-serial', n),
    onFrame: (callback) => {
      const handler = (_e, entry) => callback(entry);
      ipcRenderer.on('tnt:frame', handler);
      return () => ipcRenderer.removeListener('tnt:frame', handler);
    },
    onState: (callback) => {
      const handler = (_e, state) => callback(state);
      ipcRenderer.on('tnt:state', handler);
      return () => ipcRenderer.removeListener('tnt:state', handler);
    },
  },

  // App operations
  app: {
    getVersion: () => ipcRenderer.invoke('app:get-version'),
    checkForUpdates: () => ipcRenderer.invoke('app:check-for-updates'),
    installUpdate: () => ipcRenderer.invoke('app:install-update'),
    toggleFullscreen: () => ipcRenderer.invoke('app:toggle-fullscreen'),
    isFullscreen: () => ipcRenderer.invoke('app:is-fullscreen'),
    getUpdateState: () => ipcRenderer.invoke('app:get-update-state'),
    getUpdaterLog: () => ipcRenderer.invoke('app:get-updater-log'),
    getScreenSources: () => ipcRenderer.invoke('app:get-screen-sources'),
  },

  // Update events
  onUpdateAvailable: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('update-available', handler);
    return () => ipcRenderer.removeListener('update-available', handler);
  },
  onUpdateDownloadProgress: (callback) => {
    const handler = (_event, progress) => callback(progress);
    ipcRenderer.on('update-download-progress', handler);
    return () => ipcRenderer.removeListener('update-download-progress', handler);
  },
  onUpdateDownloaded: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('update-downloaded', handler);
    return () => ipcRenderer.removeListener('update-downloaded', handler);
  },
  onUpdateInstallError: (callback) => {
    const handler = (_event, message) => callback(message);
    ipcRenderer.on('update-install-error', handler);
    return () => ipcRenderer.removeListener('update-install-error', handler);
  },

  // Printer events
  onPrinterConnectionLost: (callback) => {
    ipcRenderer.on('printer:connection-lost', (event, payload) => callback(payload));
  },

  // Relay events
  onRelayInfo: (callback) => {
    ipcRenderer.on('relay:info', (event, info) => callback(info));
  },

  // Polling pause events (from mobile companion via relay)
  onPollingPauseChanged: (callback) => {
    ipcRenderer.on('polling:pause-changed', (event, paused) => callback(paused));
  },

  // Hotfolder events
  onHotfolderNewFile: (callback) => {
    ipcRenderer.on('hotfolder:new-file', (event, data) => callback(data));
  },
});
