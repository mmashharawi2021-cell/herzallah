import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  getPrinters: () => ipcRenderer.invoke('printers:list'),
  printHtml: (input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }) => ipcRenderer.invoke('print:html', input),
  savePdf: (input: { html: string; defaultFilename: string }) => ipcRenderer.invoke('pdf:save', input),
  openExternal: (url: string) => ipcRenderer.invoke('external:open', url),
});
