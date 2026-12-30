import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

// The per-launch API secret (3.2), asked once from the main process; null outside the app window.
const launchToken = ipcRenderer.sendSync('app:launch-token') as string | null;

contextBridge.exposeInMainWorld('electronAPI', {
  launchToken,
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  getUiZoom: () => ipcRenderer.invoke('ui:get-zoom'),
  // 'auto' or a fixed size 0.60–1.20 (checked again in main)
  setUiZoom: (preference: 'auto' | number) => ipcRenderer.invoke('ui:set-zoom', preference),
  previewUiZoom: (preference: 'auto' | number) => ipcRenderer.invoke('ui:preview-zoom', preference),
  onUiZoom: (listener: (state: unknown) => void) => {
    const handler = (_event: IpcRendererEvent, state: unknown) => listener(state);
    ipcRenderer.on('ui:zoom', handler);
    return () => ipcRenderer.removeListener('ui:zoom', handler);
  },
  getPrinters: () => ipcRenderer.invoke('printers:list'),
  printHtml: (input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }) => ipcRenderer.invoke('print:html', input),
  savePdf: (input: { html: string; defaultFilename: string }) => ipcRenderer.invoke('pdf:save', input),
  openExternal: (url: string) => ipcRenderer.invoke('external:open', url),
  openBackupFolder: () => ipcRenderer.invoke('backup:open-folder'),
  getUpdateState: () => ipcRenderer.invoke('updater:state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  startUpdateDownload: () => ipcRenderer.invoke('updater:download'),
  installUpdateNow: () => ipcRenderer.invoke('updater:install'),
  onUpdateState: (listener: (state: unknown) => void) => {
    const handler = (_event: IpcRendererEvent, state: unknown) => listener(state);
    ipcRenderer.on('updater:state', handler);
    return () => ipcRenderer.removeListener('updater:state', handler);
  },
  onUpdateAvailable: (listener: (state: unknown) => void) => subscribe('available', listener),
  onDownloadProgress: (listener: (state: unknown) => void) => subscribe('downloading', listener),
  onUpdateDownloaded: (listener: (state: unknown) => void) => subscribe('downloaded', listener),
});

function subscribe(status: string, listener: (state: unknown) => void) {
  const handler = (_event: IpcRendererEvent, state: { status?: string }) => { if (state?.status === status) listener(state); };
  ipcRenderer.on('updater:state', handler);
  return () => ipcRenderer.removeListener('updater:state', handler);
}
