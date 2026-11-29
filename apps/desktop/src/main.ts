import { app, BrowserWindow, dialog, ipcMain, shell, type WebContentsPrintOptions } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, seedDemo, startServer } from '@herzallah/server';

let mainWindow: BrowserWindow | null = null;
let localServer: Awaited<ReturnType<typeof startServer>> | null = null;

function renderWindow(html: string) {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  return { win, loaded: win.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`) };
}

function printPageSize(pageSize: '80mm' | 'A4'): WebContentsPrintOptions['pageSize'] {
  return pageSize === 'A4' ? 'A4' : { width: 80_000, height: 297_000 };
}

function registerIpc() {
  ipcMain.handle('external:open', async (_event, url: string) => {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('رابط غير مسموح');
    await shell.openExternal(parsed.toString());
  });
  ipcMain.handle('printers:list', async () => mainWindow?.webContents.getPrintersAsync() ?? []);
  ipcMain.handle('print:html', async (_event, input: { html: string; printerName?: string; silent: boolean; pageSize: '80mm' | 'A4' }) => {
    const { win, loaded } = renderWindow(input.html);
    try {
      await loaded;
      await new Promise<void>((resolve, reject) => win.webContents.print({
        silent: input.silent, deviceName: input.printerName || undefined, printBackground: true,
        pageSize: printPageSize(input.pageSize), margins: { marginType: 'none' },
      }, (success, reason) => success ? resolve() : reject(new Error(reason || 'تعذرت الطباعة'))));
    } finally { win.destroy(); }
  });
  ipcMain.handle('pdf:save', async (_event, input: { html: string; defaultFilename: string }) => {
    const target = await dialog.showSaveDialog(mainWindow!, {
      title: 'حفظ ملف PDF', defaultPath: input.defaultFilename.endsWith('.pdf') ? input.defaultFilename : `${input.defaultFilename}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (target.canceled || !target.filePath) return { saved: false };
    const { win, loaded } = renderWindow(input.html);
    try {
      await loaded;
      const pdf = await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4', preferCSSPageSize: true });
      fs.writeFileSync(target.filePath, pdf);
      return { saved: true, filePath: target.filePath };
    } finally { win.destroy(); }
  });
}

async function chooseInitialData(dbFile: string, migrationsFolder: string) {
  if (fs.existsSync(dbFile)) return;
  const choice = await dialog.showMessageBox({
    type: 'question', title: 'بدء تشغيل حرز الله', message: 'كيف تريد بدء قاعدة البيانات لأول مرة؟',
    detail: 'يمكن بدء متجر فارغ للعمل الفعلي، أو تحميل بيانات تجريبية للتعلّم.',
    buttons: ['بدء فارغ', 'تحميل البيانات التجريبية', 'إلغاء'], defaultId: 0, cancelId: 2, noLink: true,
  });
  if (choice.response === 2) { app.quit(); throw new Error('initialization cancelled'); }
  if (choice.response === 1) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const opened = openDb(dbFile, { migrationsFolder });
    try { seedDemo(opened.db); } finally { opened.sqlite.close(); }
  }
}

async function createWindow() {
  const devUrl = process.env.VITE_DEV_URL;
  const dbFile = app.isPackaged ? path.join(app.getPath('userData'), 'shop.db') : path.resolve('../../data/demo.db');
  const migrationsFolder = app.isPackaged ? path.join(process.resourcesPath, 'drizzle') : path.resolve('../../packages/server/drizzle');
  await chooseInitialData(dbFile, migrationsFolder);
  localServer = await startServer({ dbFile, migrationsFolder, logger: !app.isPackaged });
  registerIpc();
  mainWindow = new BrowserWindow({
    width: 1366, height: 800, minWidth: 1100, minHeight: 700,
    title: 'حرز الله — عالم النظافة', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.cjs'), devTools: !app.isPackaged },
  });
  if (devUrl) await mainWindow.loadURL(devUrl);
  else await mainWindow.loadFile(path.join(__dirname, '../web/index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  void app.whenReady().then(createWindow).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== 'initialization cancelled') dialog.showErrorBox('تعذر بدء البرنامج', message);
    app.quit();
  });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (!localServer) return;
  event.preventDefault();
  const server = localServer;
  localServer = null;
  void server.close().finally(() => app.quit());
});
