interface PrinterAPI {
  checkStatus: (printers: { id: number; ipAddress: string; port: number }[]) => Promise<{
    id: number;
    isAvailable: boolean;
    status: 'ready' | 'not_ready' | 'error' | 'offline';
    responseTime?: number;
    error?: string;
  }[]>;
  // Register printer connection details without opening a TCP socket.
  setMeta: (printer: { id: number; ipAddress: string; port: number }) => Promise<{ success: boolean }>;
  connect: (printer: { id: number; ipAddress: string; port: number }) => Promise<{ success: boolean; reused?: boolean; error?: string }>;
  disconnect: (printerId: number) => Promise<{ success: boolean }>;
  sendCommand: (printerId: number, command: string, options?: { maxWaitMs?: number; idleAfterDataMs?: number }) => Promise<{ success: boolean; response?: string; error?: string }>;
}

interface RelayAPI {
  getInfo: () => Promise<{ port: number; ips: string[]; operatorToken?: string | null }>;
}

export interface TntFrameEntry {
  dir: 'in' | 'out';
  opcode: number;
  name: string;
  at: string;
  size: number;
  json: unknown;
}

export interface TntState {
  listening: boolean;
  port: number;
  connected: boolean;
  peer: string | null;
  framesIn: number;
  framesOut: number;
  lastFrameAt: string | null;
  lastError: string | null;
  recent: TntFrameEntry[];
  /** 13-char code being printed: Line+Year+Julian+Serial+U. */
  printedCode?: string | null;
  lastSerial?: number;
  printerSettings?: {
    printer1: { inverted: boolean; reversed: boolean; bold: boolean } | null;
    printer2: { inverted: boolean; reversed: boolean; bold: boolean } | null;
  } | null;
}

export interface TntConfig {
  enabled: boolean;
  port: number;
}

interface TntAPI {
  getState: () => Promise<TntState>;
  getConfig: () => Promise<TntConfig>;
  setConfig: (cfg: TntConfig) => Promise<{ success: boolean; config: TntConfig }>;
  send: (opcode: number, payload: unknown) => Promise<{ success: boolean; error?: string }>;
  setLastSerial?: (n: number) => Promise<{ success: boolean }>;
  onFrame: (cb: (entry: TntFrameEntry) => void) => () => void;
  onState: (cb: (state: TntState) => void) => () => void;
}

interface AppAPI {
  getVersion: () => Promise<string>;
  checkForUpdates: () => void;
  installUpdate: () => Promise<{ success: boolean; error?: string }>;
  toggleFullscreen: () => Promise<{ fullscreen: boolean }>;
  isFullscreen: () => Promise<boolean>;
  getUpdateState: () => Promise<{ stage: string; info: { version: string } | null; progress: { percent: number; bytesPerSecond: number } | null }>;
  getUpdaterLog: () => Promise<string>;
  getScreenSources: () => Promise<{ id: string; name: string }[]>;
}

interface OneToOneAckPayload {
  printerId: number;
  kind: 'ack' | 'fault';
  /** ACK character: 'R' | 'T' | 'C'. Present when kind === 'ack'. */
  char?: 'R' | 'T' | 'C';
  /** Fault code. Present when kind === 'fault'. */
  code?: 'JET_STOP' | 'DEF_OFF';
  raw?: string;
  ts: number;
}

interface OneToOneAPI {
  attach: (printerId: number) => Promise<{ success: boolean }>;
  detach: (printerId: number) => Promise<{ success: boolean }>;
  sendMD: (printerId: number, command: string) => Promise<{ success: boolean; error?: string }>;
  /** Subscribe to async 1-1 events. Returns an unsubscribe function. */
  onAck: (callback: (payload: OneToOneAckPayload) => void) => () => void;
}

interface ElectronAPI {
  isElectron: boolean;
  sharing?: import('../master-pc/types').SharingAPI;
  printer: PrinterAPI;
  oneToOne: OneToOneAPI;
  relay: RelayAPI;
  tnt: TntAPI;
  app: AppAPI;
  onUpdateAvailable: (callback: (info: { version: string }) => void) => () => void;
  onUpdateDownloadProgress: (callback: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void) => () => void;
  onUpdateDownloaded: (callback: (info: { version: string }) => void) => () => void;
  onUpdateInstallError: (callback: (message: string) => void) => () => void;
  onPrinterConnectionLost: (callback: (payload: { printerId: number }) => void) => void;
  onRelayInfo: (callback: (info: { port: number; ips: string[] }) => void) => void;
  onPollingPauseChanged: (callback: (paused: boolean) => void) => void;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export {};
