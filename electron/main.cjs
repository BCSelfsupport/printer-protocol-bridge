const { app, BrowserWindow, ipcMain, globalShortcut, desktopCapturer, safeStorage, powerSaveBlocker } = require('electron');
const { createMasterSharing } = require('./sharing/master.cjs');
const net = require('net');
const http = require('http');
const os = require('os');
const { execFile } = require('child_process');
const { hasPingReply } = require('./pingEvidence.cjs');
const path = require('path');
const fs = require('fs');

// Log file for debugging auto-updater in packaged builds
const logFile = path.join(app.getPath('userData'), 'codesync-updater.log');
function logToFile(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(logFile, line); } catch (_) {}
  console.log(msg);
}

let mainWindow;
let pollingPaused = false;
let isQuitting = false;

const sharing = createMasterSharing({ app, safeStorage, powerSaveBlocker, getIPs: getLocalIPs, onViewerMode: () => {
  connections.forEach(socket => socket.destroy());
  connections.clear();
  stopHotfolderWatcher();
  if (tntServer) stopTntServer();
} });
// Enforce viewing mode in the main process, including legacy IPC paths.
const registerHandler = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => registerHandler(channel, (event, ...args) => {
  const operational = /^(printer:|oneToOne:|hotfolder:|firmware:)/.test(channel) || /^tnt:(set-|send)/.test(channel);
  if (sharing.mode() === 'viewer' && operational) throw new Error('View-only access: printer operation denied');
  return handler(event, ...args);
});
for (const action of ['info', 'start', 'stop', 'newCode', 'approve', 'revoke', 'join', 'poll', 'readHistory', 'leave', 'publish', 'authorize', 'shouldResume']) {
  ipcMain.handle(`sharing:${action}`, (_event, ...args) => sharing[action](...args));
}

// Safe send to renderer — swallows sends after window/webContents destruction (app quit).
function safeSend(channel, payload) {
  if (isQuitting) return;
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const wc = mainWindow.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, payload);
  } catch (_) {
    // Object destroyed race during shutdown — ignore.
  }
}

// Handler for Escape key to exit fullscreen
function handleFullscreenEscape(event, input) {
  if (input.key === 'Escape' && mainWindow && mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false);
  }
}

// Dev/prod detection
// - When running locally via `npx electron ...`, NODE_ENV is often undefined.
// - `app.isPackaged` is the most reliable signal.
const isDev = !app.isPackaged || process.env.NODE_ENV === 'development';

// Auto-updater (optional)
let autoUpdater;
logToFile(`[init] isDev=${!app.isPackaged ? 'true' : 'false'}, isPackaged=${app.isPackaged}, version=${app.getVersion()}`);
logToFile(`[init] userData=${app.getPath('userData')}`);
if (!isDev && app.isPackaged) {
  try {
    ({ autoUpdater } = require('electron-updater'));
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = { info: (m) => logToFile(`[updater-info] ${m}`), warn: (m) => logToFile(`[updater-warn] ${m}`), error: (m) => logToFile(`[updater-error] ${m}`), debug: (m) => logToFile(`[updater-debug] ${m}`) };
    logToFile('[init] electron-updater loaded successfully');
  } catch (e) {
    logToFile(`[init] electron-updater NOT available: ${e.message}`);
  }
} else {
  logToFile('[init] Skipping auto-updater (dev mode)');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    fullscreen: true,
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
    icon: path.join(__dirname, '../public/codesync-icon.png'),
  });

  // Global keyboard handler for DevTools + fullscreen escape
  function registerKeyboardHandler(win) {
    win.webContents.on('before-input-event', (event, input) => {
      // F12 or Ctrl+Shift+I → toggle DevTools
      if (input.key === 'F12' || (input.control && input.shift && input.key === 'I')) {
        win.webContents.toggleDevTools();
        return;
      }
      // Escape exits kiosk-style fullscreen → normal windowed mode with frame
      if (input.key === 'Escape' && win.isFullScreen()) {
        win.setFullScreen(false);
        const bounds = win.getBounds();
        const newWin = new BrowserWindow({
          ...bounds,
          frame: true,
          autoHideMenuBar: false,
          fullscreen: false,
          webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
          icon: path.join(__dirname, '../public/codesync-icon.png'),
        });
        newWin.loadURL(win.webContents.getURL());
        win.destroy();
        mainWindow = newWin;
        registerKeyboardHandler(mainWindow);
      }
    });
  }
  registerKeyboardHandler(mainWindow);

  // In development, load from Vite dev server
  // In production, load the built files
  const devServerUrl =
    process.env.VITE_DEV_SERVER_URL ||
    process.env.ELECTRON_RENDERER_URL ||
    'http://localhost:8080';

  if (isDev) {
    mainWindow.loadURL(devServerUrl);
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // Check for updates after window is ready
  mainWindow.once('ready-to-show', () => {
    logToFile(`[ready-to-show] isDev=${isDev}, isPackaged=${app.isPackaged}, version=${app.getVersion()}`);
    logToFile(`[ready-to-show] autoUpdater available: ${!!autoUpdater}`);
    if (autoUpdater) {
      logToFile('[ready-to-show] Calling checkForUpdates...');
      autoUpdater.checkForUpdates()
        .then((result) => logToFile(`[ready-to-show] Check result: ${JSON.stringify(result)}`))
        .catch((err) => logToFile(`[ready-to-show] Check error: ${err.message}`));
    }
  });
}

// TCP connection management
const connections = new Map();
const connectPromises = new Map();
// Store last-known connection details so we can reconnect on demand.
const printerMeta = new Map();

// --- Telnet helpers (port 23) ---
// Some embedded Telnet servers immediately close if the client doesn't respond
// to option negotiation (IAC sequences). We implement a minimal "refuse everything"
// negotiation to keep the socket open.
const TELNET = {
  IAC: 255,
  DONT: 254,
  DO: 253,
  WONT: 252,
  WILL: 251,
  SB: 250,
  SE: 240,
};

function handleTelnetNegotiation(socket, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (!buf.includes(TELNET.IAC)) return false;

  const replies = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== TELNET.IAC) continue;
    const cmd = buf[i + 1];
    const opt = buf[i + 2];
    if (cmd == null) break;

    // Subnegotiation: IAC SB ... IAC SE
    if (cmd === TELNET.SB) {
      i += 2;
      while (i < buf.length - 1) {
        if (buf[i] === TELNET.IAC && buf[i + 1] === TELNET.SE) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (opt == null) break;

    // Refuse all options: DO/WILL -> WONT/DONT
    if (cmd === TELNET.DO) replies.push(Buffer.from([TELNET.IAC, TELNET.WONT, opt]));
    else if (cmd === TELNET.WILL) replies.push(Buffer.from([TELNET.IAC, TELNET.DONT, opt]));

    i += 2;
  }

  if (replies.length) {
    try {
      socket.write(Buffer.concat(replies));
    } catch (_) {
      // ignore
    }
  }

  return true;
}

// Helper to strip Telnet IAC sequences from a buffer
function stripTelnetBytes(buf) {
  if (!Buffer.isBuffer(buf)) return buf;
  const result = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === TELNET.IAC) {
      const cmd = buf[i + 1];
      if (cmd === TELNET.SB) {
        // Skip until IAC SE
        i += 2;
        while (i < buf.length - 1) {
          if (buf[i] === TELNET.IAC && buf[i + 1] === TELNET.SE) {
            i += 1;
            break;
          }
          i += 1;
        }
      } else if (cmd >= TELNET.SE) {
        // 3-byte command: IAC CMD OPT
        i += 2;
      } else {
        // 2-byte command: IAC CMD
        i += 1;
      }
    } else {
      result.push(buf[i]);
    }
  }
  return Buffer.from(result);
}

ipcMain.handle('printer:check-status', async (event, printers) => {
  // IMPORTANT:
  // Background reachability checks must NOT connect to the printer's Telnet port.
  // Some Bestcode devices visibly refresh/flash their UI on *any* TCP connect.
  // Instead, we use ICMP ping (when available) to detect reachability.

  const pingHost = (ipAddress, timeoutMs = 2500) => {
    return new Promise((resolve) => {
      const start = Date.now();

      // Cross-platform ping arguments
      // Windows: ping -n 1 -w <timeout_ms> <host>
      // macOS/Linux: ping -c 1 -W <timeout_s> <host>
      const isWin = process.platform === 'win32';
      const args = isWin
        ? ['-n', '1', '-w', String(timeoutMs), ipAddress]
        : ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000))), ipAddress];

      execFile('ping', args, { timeout: timeoutMs + 500 }, (error, stdout) => {
        const responseTime = Date.now() - start;
        resolve({ ok: hasPingReply(ipAddress, stdout, error), responseTime, error: error?.message });
      });
    });
  };

  const results = await Promise.all(
    printers.map(async (printer) => {
      // Prefer ICMP ping (no port connection; avoids printer UI flashing)
      try {
        const ping = await pingHost(printer.ipAddress, 2500);
        if (ping.ok) {
          return {
            id: printer.id,
            isAvailable: true,
            status: 'ready',
            responseTime: ping.responseTime,
          };
        }

        return {
          id: printer.id,
          isAvailable: false,
          status: 'offline',
          error: 'Ping failed',
        };
      } catch (e) {
        return {
          id: printer.id,
          isAvailable: false,
          status: 'offline',
          error: e?.message || 'Ping error',
        };
      }
    })
  );

  return results;
});

// Quick status is intentionally disabled.
// BestCode printers can lock up from background ephemeral Telnet sessions even
// while merely sitting on the network. Idle/unconnected printers must only be
// checked with ICMP reachability; protocol reads begin after explicit connect.
ipcMain.handle('printer:quick-status', async (event, printers) => {
  return (printers || []).map((printer) => ({ id: printer.id, ok: false, disabled: true }));
});

function connectPrinterSocket(printer, source = 'printer:connect') {
  // Persist metadata for on-demand reconnects
  printerMeta.set(printer.id, { ipAddress: printer.ipAddress, port: printer.port });

  // Reuse a healthy existing socket immediately (idempotent connect)
  const existing = connections.get(printer.id);
  if (existing && !existing.destroyed && existing.writable) {
    console.log(`[${source}] Reusing existing socket for ${printer.ipAddress}:${printer.port}`);
    return Promise.resolve({ success: true, reused: true });
  }

  const pending = connectPromises.get(printer.id);
  if (pending) {
    console.log(`[${source}] Awaiting in-flight connect for printer ${printer.id}`);
    return pending;
  }

  // Dead socket: clean it up before opening a new one
  if (existing) {
    console.log(`[${source}] Destroying dead socket for printer ${printer.id}`);
    try { existing.destroy(); } catch (_) {}
    connections.delete(printer.id);
  }

  const promise = new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(12000);
    socket.setKeepAlive(true, 5000);

    let resolved = false;
    let telnetHandshakeComplete = false;
    let handshakeTimer = null;
    let lostEmitted = false; // Guard: emit connection-lost only once per socket lifecycle

    // Telnet negotiation listener — only active during handshake phase.
    const onConnectData = (data) => {
      const hadTelnet = handleTelnetNegotiation(socket, data);
      if (hadTelnet) {
        telnetHandshakeComplete = true;
        console.log(`[${source}] Telnet negotiation handled for ${printer.id}`);
      }
      const stripped = stripTelnetBytes(data);
      if (stripped && stripped.length > 0) {
        console.log(`[printer:data] ${printer.id}:`, stripped.toString().substring(0, 200));
      }
    };
    socket.on('data', onConnectData);

    const finishConnect = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(handshakeTimer);
      socket.off('data', onConnectData);
      connections.set(printer.id, socket);
      console.log(`[${source}] Connection ready for ${printer.ipAddress}:${printer.port}`);
      resolve({ success: true });
    };

    socket.on('connect', () => {
      console.log(`[${source}] TCP connected to ${printer.ipAddress}:${printer.port}`);
      // Wait for Telnet handshake — Model 88 firmware (v01.09) is slow to negotiate
      handshakeTimer = setTimeout(() => {
        if (!telnetHandshakeComplete) {
          console.log(`[${source}] No Telnet negotiation after 1200ms, proceeding anyway`);
        }
        finishConnect();
      }, 1200);
    });

    socket.on('timeout', () => {
      console.log(`[${source}] Socket timeout for ${printer.id} — letting it linger`);
      // Don't destroy on idle timeout — the socket may still be usable
    });

    socket.on('error', (err) => {
      console.error(`[${source}] Socket error for ${printer.id}:`, err.message);
      clearTimeout(handshakeTimer);
      connections.delete(printer.id);
      if (!resolved) {
        resolved = true;
        resolve({ success: false, error: err.message });
      }
      // Emit connection-lost only if the socket had previously succeeded (post-handshake error)
      if (resolved && !lostEmitted) {
        lostEmitted = true;
        // Will also fire 'close' — lostEmitted guard prevents double-emit there
      }
    });

    socket.on('close', (hadError) => {
      console.log(`[${source}] Socket closed for ${printer.id}, hadError: ${hadError}`);
      clearTimeout(handshakeTimer);
      connections.delete(printer.id);

      if (!resolved) {
        resolved = true;
        resolve({ success: false, error: 'Connection closed by printer during handshake' });
      } else if (!lostEmitted) {
        // Notify renderer that connection was lost — deduplicated so it fires exactly once.
        lostEmitted = true;
        safeSend('printer:connection-lost', { printerId: printer.id });
      }
    });

    console.log(`[${source}] Connecting to ${printer.ipAddress}:${printer.port}`);
    socket.connect(printer.port, printer.ipAddress);
  });
  connectPromises.set(printer.id, promise);
  promise.finally(() => {
    if (connectPromises.get(printer.id) === promise) {
      connectPromises.delete(printer.id);
    }
  }).catch(() => {});
  return promise;
}

ipcMain.handle('printer:connect', async (event, printer) => {
  return connectPrinterSocket(printer, 'printer:connect');
});

// Allow the renderer to register printer connection metadata without opening a TCP socket.
// This enables on-demand command sockets (send-command) without causing the printer UI to flash
// from an immediate Telnet connect.
ipcMain.handle('printer:set-meta', async (event, printer) => {
  printerMeta.set(printer.id, { ipAddress: printer.ipAddress, port: printer.port });
  return { success: true };
});

ipcMain.handle('printer:disconnect', async (event, printerId) => {
  const socket = connections.get(printerId);
  if (socket) {
    socket.destroy();
    connections.delete(printerId);
  }
  return { success: true };
});

ipcMain.handle('printer:send-command', async (event, { printerId, command, options }) => {
  try {
    return await sendCommandToSocket(printerId, command, options);
  } catch (err) {
    return { success: false, error: err.message || 'Command failed' };
  }
});

// Atomic batch write: send N commands joined by \r\n in a single socket.write,
// then wait for the printer's stream to settle. The firmware drains its input
// buffer line-by-line, so there is zero JS-side gap between commands. Use this
// for message save sequences where any inter-command JS delay risks landing a
// follow-up command mid-commit and wedging the firmware (observed at 12+ fields).
ipcMain.handle('printer:send-command-batch', async (event, { printerId, commands, options }) => {
  try {
    return await sendBatchToSocket(printerId, commands, options);
  } catch (err) {
    return { success: false, error: err.message || 'Batch command failed' };
  }
});

// ============================================================
// One-to-One Print Mode (Protocol v2.6 §6.1)
// ------------------------------------------------------------
// When a printer is in 1-1 mode, the persistent socket emits
// async R/T/C single-character ACKs (and DEF OFF / JET STOP
// indications) interleaved with normal command-response data.
//
// We attach a dedicated 'data' listener that splits on \r\n,
// classifies each line, and forwards ACK/async lines to the
// renderer via 'oneToOne:ack' IPC events. Anything else falls
// through to the normal sendCommand pipeline (which is also
// the reason ^MB / ^SM / ^ME still work via sendCommandToSocket).
// ============================================================

const oneToOneState = new Map(); // printerId → { lineBuf: '', listener: fn }

function emitOneToOneEvent(printerId, payload) {
  try {
    safeSend('oneToOne:ack', { printerId, ...payload });
  } catch (_) {}
}

function attachOneToOneDemuxer(printerId) {
  const socket = connections.get(printerId);
  if (!socket || socket.destroyed) {
    logToFile(`[1-1] Cannot attach demuxer for printer ${printerId} — no socket`);
    return false;
  }
  // Already attached — idempotent
  if (oneToOneState.has(printerId)) return true;

  // Per protocol v2.6 §6.1, one-to-one mode ACKs are emitted as bare single
  // bytes (R, T, C) WITHOUT a CRLF terminator. They are interleaved with
  // normal CRLF-framed command responses and async fault lines (JET STOP,
  // DEF OFF). The previous implementation accumulated everything into a line
  // buffer and only inspected it on CRLF — which meant lone R/T/C bytes that
  // arrived between newlines were either lost or glued onto the next line and
  // misclassified, producing the "every cycle times out at R_TIMEOUT_MS with
  // zero per-side ms" symptom seen in preflight.
  //
  // Fix: scan the incoming bytes character-by-character. Lone R/T/C chars are
  // emitted as ACK events immediately. A separate rolling text buffer watches
  // for async fault phrases. Do NOT gate ACK detection on a CRLF line buffer:
  // the firmware often leaves a prompt/echo byte (for example '>') with no
  // newline after ^MB/^SM, and that stale byte would otherwise block every
  // following bare ACK and recreate the 500ms `timeout-R` loop.
  const state = { faultBuf: '', lastChar: '' };

  const checkFaultText = () => {
    const upper = state.faultBuf.toUpperCase();
    if (upper.includes('JET STOP')) {
      emitOneToOneEvent(printerId, { kind: 'fault', code: 'JET_STOP', raw: state.faultBuf.trim(), ts: Date.now() });
      state.faultBuf = '';
    } else if (upper.includes('DEF OFF')) {
      emitOneToOneEvent(printerId, { kind: 'fault', code: 'DEF_OFF', raw: state.faultBuf.trim(), ts: Date.now() });
      state.faultBuf = '';
    }
  };

  const onData = (chunk) => {
    // Telnet bytes are stripped here too in case the printer renegotiates mid-stream.
    handleTelnetNegotiation(socket, chunk);
    const stripped = stripTelnetBytes(chunk);
    if (!stripped || stripped.length === 0) return;

    const text = stripped.toString('binary');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];

      // Lone ACK chars — emit immediately, do NOT buffer.
      // Important: only treat as ACK when the surrounding bytes don't form
      // part of a word (e.g. the 'R' in 'RUNNING' or the 'T' in 'STOP').
      // Heuristic: ACK bytes are surrounded by whitespace, CR/LF, end-of-chunk,
      // prompts, or other ACK chars.
      if (c === 'R' || c === 'T' || c === 'C') {
        const prev = i > 0 ? text[i - 1] : state.lastChar;
        const next = i < text.length - 1 ? text[i + 1] : '';
        const isBoundary = (ch) =>
          ch === '' || ch === '\r' || ch === '\n' || ch === ' ' || ch === '\t' ||
          ch === '>' || ch === '?' || ch === '\0' ||
          ch === 'R' || ch === 'T' || ch === 'C';
        if (isBoundary(prev) && isBoundary(next)) {
          emitOneToOneEvent(printerId, { kind: 'ack', char: c, ts: Date.now() });
          state.faultBuf = '';
          state.lastChar = c;
          continue;
        }
      }

      if (c === '\n' || c === '\r' || c === '>' || c === '?' || c === '\0') {
        state.faultBuf = '';
        state.lastChar = c;
        continue;
      }

      state.faultBuf = (state.faultBuf + c).slice(-96);
      checkFaultText();
      state.lastChar = c;
    }
  };

  socket.on('data', onData);
  state.listener = onData;
  oneToOneState.set(printerId, state);
  logToFile(`[1-1] Demuxer attached for printer ${printerId}`);
  return true;
}

function detachOneToOneDemuxer(printerId) {
  const state = oneToOneState.get(printerId);
  if (!state) return;
  const socket = connections.get(printerId);
  if (socket && state.listener) {
    try { socket.off('data', state.listener); } catch (_) {}
  }
  oneToOneState.delete(printerId);
  logToFile(`[1-1] Demuxer detached for printer ${printerId}`);
}

// Renderer asks main to attach/detach the demuxer.
// The renderer-side controller is responsible for actually sending ^MB / ^ME via sendCommand.
ipcMain.handle('oneToOne:attach', async (event, { printerId }) => {
  const ok = attachOneToOneDemuxer(printerId);
  return { success: ok };
});

ipcMain.handle('oneToOne:detach', async (event, { printerId }) => {
  detachOneToOneDemuxer(printerId);
  return { success: true };
});

// Send ^MD (or any 1-1-mode write) WITHOUT awaiting a response.
// In 1-1 mode the printer suppresses '>' and '?' replies for ^MD —
// the only feedback is the async R/T/C stream picked up by the demuxer.
ipcMain.handle('oneToOne:sendMD', async (event, { printerId, command }) => {
  const socket = connections.get(printerId);
  if (!socket || socket.destroyed || !socket.writable) {
    return { success: false, error: 'No active connection' };
  }
  try {
    // Per protocol v2.6, command framing uses CRLF. Some firmware revs accept
    // bare CR for ^MD in 1-1 mode, others require \r\n. CRLF is safe on both.
    socket.write(command + '\r\n');
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message || 'Write failed' };
  }
});

// Make sure we tear down 1-1 state when the underlying socket dies,
// otherwise the next reconnect would inherit a stale listener.
const _origConnectionsDelete = connections.delete.bind(connections);
connections.delete = (id) => {
  if (oneToOneState.has(id)) detachOneToOneDemuxer(id);
  return _origConnectionsDelete(id);
};

// Cache update state so renderer can query it after mount (avoids race condition)
let cachedUpdateState = { stage: 'idle', info: null, progress: null };

if (autoUpdater) {
  autoUpdater.on('checking-for-update', () => {
    logToFile('[event] Checking for update...');
  });

  autoUpdater.on('update-available', (info) => {
    logToFile(`[event] Update available: ${JSON.stringify(info)}`);
    cachedUpdateState = { stage: 'downloading', info, progress: null };
    safeSend('update-available', info);
  });

  autoUpdater.on('update-not-available', (info) => {
    logToFile(`[event] No update available. Current: ${app.getVersion()}, Latest: ${info?.version}`);
  });

  autoUpdater.on('download-progress', (progress) => {
    logToFile(`[event] Download progress: ${Math.round(progress.percent)}%`);
    const progressData = {
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    };
    cachedUpdateState.progress = progressData;
    safeSend('update-download-progress', progressData);
  });

  autoUpdater.on('update-downloaded', (info) => {
    logToFile(`[event] Update downloaded: ${JSON.stringify(info)}`);
    cachedUpdateState = { stage: 'ready', info, progress: null };
    safeSend('update-downloaded', info);
  });

  autoUpdater.on('error', (err) => {
    logToFile(`[event] Error: ${err.message}\n${err.stack}`);
  });
}

// Let the renderer query cached update state on mount
ipcMain.handle('app:get-update-state', () => cachedUpdateState);

// Expose updater log file to renderer for diagnostics
ipcMain.handle('app:get-updater-log', () => {
  try {
    const content = fs.readFileSync(logFile, 'utf8');
    // Return last 100 lines
    const lines = content.split('\n');
    return lines.slice(-100).join('\n');
  } catch (_) {
    return '(no log file found)';
  }
});


ipcMain.handle('app:check-for-updates', () => {
  autoUpdater?.checkForUpdatesAndNotify?.();
});

ipcMain.handle('app:install-update', () => {
  if (!autoUpdater || cachedUpdateState.stage !== 'ready') {
    return { success: false, error: 'The update is not ready to install. Please download it again.' };
  }

  const updateInfo = cachedUpdateState.info;
  cachedUpdateState = { stage: 'installing', info: updateInfo, progress: null };
  logToFile(`[event] Preparing installer for update: ${updateInfo?.version || 'unknown'}`);

  // Return immediately so the renderer can show progress while Windows starts
  // the NSIS installer. quitAndInstall closes this app before Setup opens.
  setImmediate(() => {
    try {
      autoUpdater.quitAndInstall(false, false);
    } catch (err) {
      const message = err?.message || 'The Windows installer could not be started.';
      logToFile(`[event] Installer start error: ${message}`);
      cachedUpdateState = { stage: 'ready', info: updateInfo, progress: null };
      safeSend('update-install-error', message);
    }
  });

  return { success: true };
});

ipcMain.handle('app:get-version', () => {
  return app.getVersion();
});

ipcMain.handle('app:toggle-fullscreen', () => {
  if (mainWindow) {
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
  }
  return { fullscreen: mainWindow?.isFullScreen() ?? false };
});

ipcMain.handle('app:is-fullscreen', () => {
  return mainWindow?.isFullScreen() ?? false;
});

// Screen capture sources for training video recorder
ipcMain.handle('app:get-screen-sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 0, height: 0 },
  });
  return sources.map(s => ({ id: s.id, name: s.name }));
});

// --- Mobile Relay HTTP Server ---
// Exposes a simple JSON API on port 8766 so mobile PWA clients on the same WiFi
// can relay printer commands through this Electron app.
const RELAY_PORT = 8766;
let relayServer = null;

function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function startRelayServer() {
  relayServer = http.createServer(async (req, res) => {
    // CORS headers for mobile PWA
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Relay-Token');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health / info endpoint
    if (req.method === 'GET' && req.url === '/relay/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ relay: true, version: app.getVersion(), ips: getLocalIPs() }));
      return;
    }

    // All other routes are POST /relay/<action>
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    // Legacy mobile operators require the locally displayed operator token.
    // Viewer tokens never authorise any relay route.
    if (!sharing.legacyAllowed(req.headers['x-relay-token'])) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Authorised mobile operator access required' }));
      return;
    }

    // Parse body
    let body = '';
    for await (const chunk of req) body += chunk;
    let payload;
    try { payload = JSON.parse(body); } catch { 
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }

    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    try {
      const url = req.url;

      if (url === '/relay/check-status') {
        // Reuse the same ping logic as printer:check-status
        const printers = payload.printers || [];
        const pingHost = (ipAddress, timeoutMs = 2500) => {
          return new Promise((resolve) => {
            const isWin = process.platform === 'win32';
            const args = isWin
              ? ['-n', '1', '-w', String(timeoutMs), ipAddress]
              : ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000))), ipAddress];
            execFile('ping', args, { timeout: timeoutMs + 500 }, (error, stdout) => {
              resolve({ ok: hasPingReply(ipAddress, stdout, error) });
            });
          });
        };
        const results = await Promise.all(printers.map(async (p) => {
          const ping = await pingHost(p.ipAddress, 2500);
          return { id: p.id, isAvailable: ping.ok, status: ping.ok ? 'ready' : 'offline' };
        }));
        sendJson(200, { printers: results });

      } else if (url === '/relay/quick-status') {
        // Disabled: never open background ephemeral Telnet sessions to idle printers.
        const printers = payload.printers || [];
        const results = printers.map((printer) => ({ id: printer.id, ok: false, disabled: true }));
        sendJson(200, { results });

      } else if (url === '/relay/connect') {
        // Store meta + connect socket
        const printer = payload.printer;
        const result = await connectPrinterSocket(printer, 'relay/connect');
        sendJson(200, result);

      } else if (url === '/relay/disconnect') {
        const { printerId } = payload;
        const socket = connections.get(printerId);
        if (socket) { socket.destroy(); connections.delete(printerId); }
        sendJson(200, { success: true });

      } else if (url === '/relay/send-command') {
        const { printerId, command, options } = payload;
        // Reuse the existing send-command logic by invoking it programmatically
        try {
          const result = await sendCommandToSocket(printerId, command, options);
          sendJson(200, result);
        } catch (err) {
          sendJson(200, { success: false, error: err.message || 'Command failed' });
        }

      } else if (url === '/relay/pause-polling') {
        pollingPaused = true;
        logToFile('[relay] Polling PAUSED by mobile companion');
        // Notify renderer to pause polling
        safeSend('polling:pause-changed', true);
        sendJson(200, { success: true, paused: true });

      } else if (url === '/relay/resume-polling') {
        pollingPaused = false;
        logToFile('[relay] Polling RESUMED by mobile companion');
        safeSend('polling:pause-changed', false);
        sendJson(200, { success: true, paused: false });

      } else if (url === '/relay/polling-status') {
        sendJson(200, { paused: pollingPaused });

      } else {
        sendJson(404, { error: 'Unknown relay endpoint' });
      }
    } catch (err) {
      sendJson(500, { error: err.message || 'Internal error' });
    }
  });

  relayServer.listen(RELAY_PORT, '0.0.0.0', () => {
    const ips = getLocalIPs();
    logToFile(`[relay] Server listening on port ${RELAY_PORT}`);
    logToFile(`[relay] Local IPs: ${ips.join(', ')}`);
    // Notify renderer of relay info
    safeSend('relay:info', { port: RELAY_PORT, ips });
  });

  relayServer.on('error', (err) => {
    logToFile(`[relay] Server error: ${err.message}`);
  });
}

// Per-printer command queue to prevent concurrent socket writes.
// When two callers (e.g. connect burst + polling) send commands at the same time,
// the onData handlers collide and responses get lost → timeouts.
const commandQueues = new Map(); // printerId → Promise chain

async function sendCommandToSocket(printerId, command, options = {}) {
  // Queue this command behind any in-flight command for the same printer
  const prev = commandQueues.get(printerId) || Promise.resolve();
  const current = prev.then(
    () => _sendCommandToSocketImpl(printerId, command, options),
    () => _sendCommandToSocketImpl(printerId, command, options), // continue even if prev failed
  );
  commandQueues.set(printerId, current.catch(() => {})); // swallow so chain never rejects
  return current;
}

// Extract send-command logic into a reusable function for both IPC and relay
// IMPORTANT: We ONLY use the persistent socket — no ephemeral fallback.
// Model 88 supports exactly 1 Telnet session. Any second TCP connection (even
// a short-lived one) will ETIMEDOUT the main socket. If the persistent socket
// is gone, return an error and let the watchdog reconnect.
async function _sendCommandToSocketImpl(printerId, command, options = {}) {
  const existing = connections.get(printerId);
  const canUse = !!(existing && !existing.destroyed && existing.writable);

  console.log(`[sendCommand] printer=${printerId} cmd="${command}" hasSocket=${!!existing} canUse=${canUse}`);

  if (!canUse) {
    // Dead socket: clean it up so the watchdog can open a fresh one
    if (existing) {
      console.log(`[sendCommand] Destroying dead socket for printer ${printerId}`);
      try { existing.destroy(); } catch (_) {}
      connections.delete(printerId);
    }
    return { success: false, error: 'No active connection — waiting for reconnect' };
  }

  const socket = existing;
  const ephemeral = false;

  // Drain any stale bytes left in the stream from the previous command
  // (e.g. a leftover '>' prompt). Without this the next onData can see
  // an immediate '>' and finish before our real response arrives.
  await new Promise(r => {
    const stale = socket.read();
    if (stale && stale.length > 0) {
      console.log(`[sendCommand] Drained ${stale.length} stale bytes before cmd="${command}"`);
    }
    setImmediate(r);
  });

  return await new Promise((resolve, reject) => {
    let response = '';
    const MAX_WAIT_MS = Math.max(1000, Math.min(30000, Number(options?.maxWaitMs) || 8000));
    const IDLE_AFTER_DATA_MS = Math.max(100, Math.min(15000, Number(options?.idleAfterDataMs) || 600));
    let maxTimer = null;
    let idleTimer = null;
    let gotAnyData = false;
    let finished = false;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.setTimeout(0);
      if (maxTimer) clearTimeout(maxTimer);
      if (idleTimer) clearTimeout(idleTimer);
    };

    const finish = () => {
      if (finished) return;
      console.log(`[sendCommand] cmd="${command}" DONE, responseLen=${response.length}, response="${response.substring(0, 300)}"`);
      cleanup();
      resolve({ success: true, response });
    };

    const scheduleFinishWhenIdle = () => {
      if (finished) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(), IDLE_AFTER_DATA_MS);
    };

    const onError = (err) => {
      if (finished) return;
      console.error(`[sendCommand] Socket error during cmd="${command}":`, err.message);
      connections.delete(printerId);
      cleanup();
      reject(new Error(err.message));
    };

    const onClose = () => {
      if (finished) return;
      console.log(`[sendCommand] Socket closed during cmd="${command}", responseLen=${response.length}`);
      connections.delete(printerId);
      if (response.length > 0) finish();
      else { cleanup(); reject(new Error('Connection closed by printer')); }
    };

    const onData = (chunk) => {
      if (finished) return;
      console.log(`[sendCommand] cmd="${command}" DATA chunk (${chunk.length} bytes)`);

      const hadTelnet = handleTelnetNegotiation(socket, chunk);
      let text;
      if (hadTelnet) {
        const stripped = stripTelnetBytes(chunk);
        text = (stripped && stripped.length > 0) ? stripped.toString() : '';
      } else {
        text = chunk.toString();
      }

      if (!text) { scheduleFinishWhenIdle(); return; }

      response += text;
      gotAnyData = true;
      console.log(`[sendCommand] cmd="${command}" accumulated (${response.length} chars): "${text.substring(0, 200)}"`);

      // '>' at the very end = printer's CLI prompt, response is complete
      const trimmed = response.trimEnd();
      if (trimmed.length > 3 && trimmed[trimmed.length - 1] === '>') {
        console.log(`[sendCommand] cmd="${command}" trailing '>' detected, finishing`);
        finish();
        return;
      }

      scheduleFinishWhenIdle();
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);

    maxTimer = setTimeout(() => {
      if (finished) return;
      console.log(`[sendCommand] cmd="${command}" MAX_WAIT timeout (${MAX_WAIT_MS}ms), gotData=${gotAnyData}`);
      if (gotAnyData) finish();
      else {
        // In One-to-One (live print) mode BestCode printers stay silent for many
        // commands. Silence there is normal, NOT a dead socket — destroying it
        // would silently kill the live link (TwinCode validation step 4 saw
        // "No active connection" right after a successful bind for this reason).
        if (oneToOneState.has(printerId) || options?.keepSocketOnTimeout) {
          console.log(`[sendCommand] cmd="${command}" no reply (live mode) — keeping socket open`);
          cleanup();
          resolve({ success: false, error: 'No reply (printer in live print mode)' });
          return;
        }
        // No response — socket is likely dead, evict it so watchdog reconnects
        console.log(`[sendCommand] Destroying unresponsive socket for printer ${printerId}`);
        try { socket.destroy(); } catch (_) {}
        connections.delete(printerId);
        cleanup();
        reject(new Error('No response from printer (timeout)'));
      }
    }, MAX_WAIT_MS);

    console.log(`[sendCommand] Writing "${command}\\r\\n" to socket...`);
    socket.write(command + '\r\n', (err) => {
      if (err) {
        console.error(`[sendCommand] Write error for cmd="${command}":`, err.message);
        return onError(err);
      }
      console.log(`[sendCommand] Write OK for cmd="${command}"`);
    });
  });
}

// IPC handler for relay info
ipcMain.handle('relay:get-info', () => {
  return { port: RELAY_PORT, ips: getLocalIPs(), operatorToken: sharing.legacyToken() };
});

// ── Hotfolder watcher ──
let hotfolderInterval = null;
let hotfolderProcessed = new Set(); // Track already-imported files

function startHotfolderWatcher(config) {
  stopHotfolderWatcher();
  if (!config || !config.enabled || !config.path) return;

  const watchDir = config.path;
  const pollMs = (config.pollingSeconds || 5) * 1000;

  logToFile(`[hotfolder] Starting watcher on "${watchDir}" every ${pollMs}ms`);

  // Initial scan: mark existing files as already processed
  try {
    const existing = fs.readdirSync(watchDir).filter(f => /\.(csv|txt)$/i.test(f));
    existing.forEach(f => hotfolderProcessed.add(f));
    logToFile(`[hotfolder] Found ${existing.length} existing files (skipped)`);
  } catch (err) {
    logToFile(`[hotfolder] Cannot read directory: ${err.message}`);
  }

  hotfolderInterval = setInterval(() => {
    try {
      const files = fs.readdirSync(watchDir).filter(f => /\.(csv|txt)$/i.test(f));
      for (const fileName of files) {
        if (hotfolderProcessed.has(fileName)) continue;
        hotfolderProcessed.add(fileName);

        const filePath = path.join(watchDir, fileName);
        logToFile(`[hotfolder] New file detected: ${fileName}`);

        try {
          const csvText = fs.readFileSync(filePath, 'utf8');
          // Notify renderer to import this CSV
          safeSend('hotfolder:new-file', {
            fileName,
            csvText,
          });
        } catch (readErr) {
          logToFile(`[hotfolder] Failed to read ${fileName}: ${readErr.message}`);
        }
      }
    } catch (err) {
      // Directory might have been removed
      logToFile(`[hotfolder] Watch error: ${err.message}`);
    }
  }, pollMs);
}

function stopHotfolderWatcher() {
  if (hotfolderInterval) {
    clearInterval(hotfolderInterval);
    hotfolderInterval = null;
    hotfolderProcessed.clear();
    logToFile('[hotfolder] Watcher stopped');
  }
}

ipcMain.handle('hotfolder:configure', async (event, config) => {
  if (config.enabled) {
    startHotfolderWatcher(config);
  } else {
    stopHotfolderWatcher();
  }
  return { success: true };
});

// ── Track-n-Trace TCP endpoint (Phase 1 — see TnT_Protocol_Compatibility_and_SOW §4) ──
const { TntServer, OPCODES: TNT_OPCODES } = require('./tntServer.cjs');
let tntServer = null;
const tntConfigPath = path.join(app.getPath('userData'), 'tnt-config.json');
function readTntConfig() {
  try { return JSON.parse(fs.readFileSync(tntConfigPath, 'utf8')); }
  catch { return { enabled: false, port: 8101 }; }
}
function writeTntConfig(cfg) {
  try { fs.writeFileSync(tntConfigPath, JSON.stringify(cfg, null, 2)); } catch (_) {}
}
function startTntServer(cfg) {
  stopTntServer();
  tntServer = new TntServer({ port: cfg.port || 8101, logDir: app.getPath('userData') });
  tntServer.on('frame', (entry) => { safeSend('tnt:frame', entry); });
  tntServer.on('state', (state) => { safeSend('tnt:state', state); });
  tntServer.start();
  logToFile(`[tnt] server starting on port ${cfg.port || 8101}`);
}
function stopTntServer() {
  if (tntServer) { try { tntServer.stop(); } catch (_) {} tntServer = null; }
}
ipcMain.handle('tnt:get-state', () => tntServer ? tntServer.getState() : { listening: false, connected: false, port: 8101, framesIn: 0, framesOut: 0, recent: [] });
ipcMain.handle('tnt:get-config', () => readTntConfig());
ipcMain.handle('tnt:set-config', (_e, cfg) => {
  const next = { enabled: !!cfg.enabled, port: Number(cfg.port) || 8101 };
  writeTntConfig(next);
  if (next.enabled) startTntServer(next); else stopTntServer();
  return { success: true, config: next };
});
ipcMain.handle('tnt:send', (_e, { opcode, payload }) => {
  if (!tntServer) return { success: false, error: 'not_running' };
  // Renderer fault objects (opcode 0x60) become spec §7 fault frames.
  if (opcode === 0x60 && payload && typeof payload === 'object') {
    const msgId = Number(payload.msgId) || 0x02;
    return { success: tntServer.sendCategoryFault(msgId, Number(payload.category), {
      code: payload.code, faultNumber: payload.subCode, lastMessage: payload.lastMessage, address: payload.address,
    }) };
  }
  const ok = tntServer.send(opcode, payload);
  return { success: ok };
});
ipcMain.handle('tnt:set-last-serial', (_e, n) => ({ success: tntServer ? tntServer.setLastSerial(n) : false }));

// ============================================================
// Firmware USB preparation (Dev Portal utility)
//
// The printer CPU reads firmware from a USB mass-storage device via its own
// host port; there is no PC->printer device/serial firmware path in the rear
// port protocol (v2.6). So the desktop app cannot flash over a cable — what it
// CAN do is remove the manual file-copy step: build the exact folder/file
// layout on the removable drive and verify every byte.
// ============================================================

function bytesToNiceSize(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function listWindowsDrives() {
  return new Promise((resolve) => {
    const ps =
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
      'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,DriveType,Size,FreeSpace | ConvertTo-Json -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve([]);
      let rows = [];
      try {
        const parsed = JSON.parse(stdout.trim() || '[]');
        rows = Array.isArray(parsed) ? parsed : [parsed];
      } catch (_) { return resolve([]); }
      resolve(
        rows
          .filter((r) => r && r.DeviceID)
          .map((r) => ({
            path: `${r.DeviceID}\\`,
            label: r.VolumeName || 'Removable Disk',
            removable: Number(r.DriveType) === 2,
            totalBytes: Number(r.Size) || 0,
            freeBytes: Number(r.FreeSpace) || 0,
            freeLabel: bytesToNiceSize(Number(r.FreeSpace) || 0),
          }))
      );
    });
  });
}

function listUnixVolumes() {
  const roots = process.platform === 'darwin'
    ? ['/Volumes']
    : ['/media', `/media/${os.userInfo().username}`, '/run/media', `/run/media/${os.userInfo().username}`, '/mnt'];
  const out = [];
  for (const root of roots) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(root, entry.name);
        if (out.some((d) => d.path === full)) continue;
        out.push({ path: full, label: entry.name, removable: true, totalBytes: 0, freeBytes: 0, freeLabel: '' });
      }
    } catch (_) { /* root doesn't exist on this machine */ }
  }
  return out;
}

ipcMain.handle('firmware:list-drives', async () => {
  try {
    const drives = process.platform === 'win32' ? await listWindowsDrives() : listUnixVolumes();
    return { success: true, drives };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err), drives: [] };
  }
});

// Reject anything that could escape the chosen drive root.
function resolveInsideRoot(root, relPath) {
  const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return null;
  if (cleaned.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  const full = path.resolve(root, cleaned);
  const rootResolved = path.resolve(root) + path.sep;
  if (!full.startsWith(rootResolved)) return null;
  return full;
}

/**
 * Write a firmware package to a removable drive.
 * files: [{ path: 'FIRMWARE/app.bin', dataBase64: '...' }]
 */
ipcMain.handle('firmware:write-package', async (_e, { drivePath, files, clearPaths }) => {
  try {
    if (!drivePath || !fs.existsSync(drivePath)) {
      return { success: false, error: 'Drive not found. Re-insert the USB drive and refresh the list.' };
    }
    if (!Array.isArray(files) || files.length === 0) {
      return { success: false, error: 'No firmware files supplied.' };
    }

    // Optionally remove previous firmware folders so stale files can't be picked up.
    for (const rel of clearPaths || []) {
      const target = resolveInsideRoot(drivePath, rel);
      if (target && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }

    const written = [];
    for (const file of files) {
      const target = resolveInsideRoot(drivePath, file.path);
      if (!target) return { success: false, error: `Unsafe file path in package: ${file.path}` };
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const buf = Buffer.from(file.dataBase64, 'base64');
      fs.writeFileSync(target, buf);
      written.push({ path: file.path, bytes: buf.length, expected: buf.length });
    }

    // Verify: every file exists on the drive at the expected size.
    const mismatches = [];
    for (const w of written) {
      const target = resolveInsideRoot(drivePath, w.path);
      let actual = -1;
      try { actual = fs.statSync(target).size; } catch (_) { actual = -1; }
      if (actual !== w.expected) mismatches.push(`${w.path} (${actual} of ${w.expected} bytes)`);
    }
    if (mismatches.length) {
      return { success: false, error: `Verification failed for: ${mismatches.join(', ')}` };
    }

    const totalBytes = written.reduce((n, w) => n + w.bytes, 0);
    return { success: true, fileCount: written.length, totalBytes, totalLabel: bytesToNiceSize(totalBytes) };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err) };
  }
});



app.whenReady().then(() => {
  createWindow();
  startRelayServer();
  const tntCfg = readTntConfig();
  if (tntCfg.enabled && sharing.mode() !== 'viewer') startTntServer(tntCfg);
});

app.on('before-quit', () => {
  isQuitting = true;
  sharing.shutdown();
  connections.forEach((socket) => { try { socket.removeAllListeners(); socket.destroy(); } catch (_) {} });
  connections.clear();
});

app.on('window-all-closed', () => {
  isQuitting = true;
  connections.forEach((socket) => { try { socket.removeAllListeners(); socket.destroy(); } catch (_) {} });
  connections.clear();

  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
