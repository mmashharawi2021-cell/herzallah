export {};

declare global {
  type UpdateState = {
    status: 'idle' | 'available' | 'downloading' | 'downloaded';
    version?: string;
    releaseNotes?: string;
    percent?: number;
    error?: string;
  };
  interface Window {
    electronAPI?: {
      getAppVersion?(): Promise<string>;
      getPrinters(): Promise<{ name: string; displayName: string; isDefault: boolean }[]>;
      printHtml(input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }): Promise<void>;
      savePdf(input: { html: string; defaultFilename: string }): Promise<{ saved: boolean; filePath?: string }>;
      openExternal(url: string): Promise<void>;
      getUpdateState(): Promise<UpdateState>;
      checkForUpdates(): Promise<{ status: 'checked' | 'offline' | 'development' }>;
      startUpdateDownload(): Promise<string[]>;
      installUpdateNow(): Promise<void>;
      onUpdateState(listener: (state: UpdateState) => void): () => void;
      onUpdateAvailable(listener: (state: UpdateState) => void): () => void;
      onDownloadProgress(listener: (state: UpdateState) => void): () => void;
      onUpdateDownloaded(listener: (state: UpdateState) => void): () => void;
    };
  }
}
