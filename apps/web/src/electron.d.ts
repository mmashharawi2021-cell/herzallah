export {};

declare global {
  type UiZoomState = { preference: 'auto' | number; factor: number };
  type UpdateState = {
    status: 'idle' | 'available' | 'downloading' | 'downloaded';
    version?: string;
    /** The version running now (for «الحالي ← الجديد»). */
    currentVersion?: string;
    /** Whole notes as sent by electron-updater: Markdown / HTML text, or one entry per version. Parse with parseReleaseNotes. */
    releaseNotes?: string | { version?: string | null; note?: string | null }[];
    percent?: number;
    error?: string;
  };
  interface Window {
    electronAPI?: {
      /** Desktop only: per-launch secret the local API requires on every request (header x-herzallah-launch). */
      launchToken?: string | null;
      getAppVersion?(): Promise<string>;
      /** Desktop only: «حجم الواجهة» on this computer: auto (fit the screen, never below 80 %) or a fixed 0.60–1.20. */
      getUiZoom?(): Promise<UiZoomState>;
      /** Saves the choice (written to disk) and applies it. */
      setUiZoom?(preference: 'auto' | number): Promise<UiZoomState>;
      /** Applies without saving (slider being dragged); follow with setUiZoom on release. */
      previewUiZoom?(preference: 'auto' | number): Promise<UiZoomState>;
      /** Every change of the applied size (slider, buttons, screen change on auto). */
      onUiZoom?(listener: (state: UiZoomState) => void): () => void;
      getPrinters(): Promise<{ name: string; displayName: string; isDefault: boolean }[]>;
      printHtml(input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }): Promise<void>;
      savePdf(input: { html: string; defaultFilename: string }): Promise<{ saved: boolean; filePath?: string }>;
      openExternal(url: string): Promise<void>;
      openBackupFolder?(): Promise<void>;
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
