import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  getUiZoom: () => ipcRenderer.invoke('ui:get-zoom'),
  setUiZoom: (preference: 'auto' | 0.9 | 1 | 1.1) => ipcRenderer.invoke('ui:set-zoom', preference),
  getPrinters: () => ipcRenderer.invoke('printers:list'),
  printHtml: (input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }) => ipcRenderer.invoke('print:html', input),
  savePdf: (input: { html: string; defaultFilename: string }) => ipcRenderer.invoke('pdf:save', input),
  openExternal: (url: string) => ipcRenderer.invoke('external:open', url),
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
