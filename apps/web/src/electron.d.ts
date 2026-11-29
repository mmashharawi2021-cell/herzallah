export {};

declare global {
  interface Window {
    electronAPI?: {
      getPrinters(): Promise<{ name: string; displayName: string; isDefault: boolean }[]>;
      printHtml(input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }): Promise<void>;
      savePdf(input: { html: string; defaultFilename: string }): Promise<{ saved: boolean; filePath?: string }>;
      openExternal(url: string): Promise<void>;
    };
  }
}
