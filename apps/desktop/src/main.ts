import { app, BrowserWindow, dialog, ipcMain, net, shell, type WebContentsPrintOptions } from 'electron';
import { autoUpdater, type NsisUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, seedDemo, startServer } from '@herzallah/server';

let mainWindow: BrowserWindow | null = null;
let localServer: Awaited<ReturnType<typeof startServer>> | null = null;
let updateState: { status: 'idle' | 'available' | 'downloading' | 'downloaded'; version?: string; releaseNotes?: string; percent?: number; error?: string } = { status: 'idle' };

function cleanReleaseNotes(raw?: string) {
  if (!raw) return '';
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n\s*\n/g, '\n')
    .trim();
}

function releaseNotes(info: UpdateInfo) {
  let notes = '';
  if (typeof info.releaseNotes === 'string') notes = info.releaseNotes;
  else notes = info.releaseNotes?.map((note) => note.note).filter(Boolean).join('\n') ?? '';
  return cleanReleaseNotes(notes);
}

function publishUpdateState() {
  mainWindow?.webContents.send('updater:state', updateState);
}

async function checkForUpdates() {
  if (!app.isPackaged) return { status: 'development' as const };
  if (!net.isOnline()) return { status: 'offline' as const };
  await autoUpdater.checkForUpdates();
  return { status: 'checked' as const };
}

function configureUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  if (process.platform === 'win32') (autoUpdater as NsisUpdater).verifyUpdateCodeSignature = async () => null;
  autoUpdater.on('update-available', (info) => {
    updateState = { status: 'available', version: info.version, releaseNotes: releaseNotes(info), error: undefined };
    publishUpdateState();
  });
  autoUpdater.on('download-progress', (progress: ProgressInfo) => {
    updateState = { ...updateState, status: 'downloading', percent: progress.percent, error: undefined };
    publishUpdateState();
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateState = { status: 'downloaded', version: info.version, releaseNotes: releaseNotes(info), percent: 100, error: undefined };
    publishUpdateState();
  });
  autoUpdater.on('error', (err) => {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('autoUpdater error:', errorMsg);
    updateState = {
      ...updateState,
      status: updateState.status === 'downloading' ? 'available' : updateState.status,
      error: errorMsg,
    };
    publishUpdateState();
  });
  const timer = setTimeout(() => { if (net.isOnline()) void checkForUpdates().catch(() => undefined); }, 10_000);
  timer.unref();
}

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
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('updater:state', () => updateState);
  ipcMain.handle('updater:check', () => checkForUpdates());
  ipcMain.handle('updater:download', async () => {
    try {
      updateState = { ...updateState, status: 'downloading', percent: 0, error: undefined };
      publishUpdateState();
      return await autoUpdater.downloadUpdate();
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error('autoUpdater downloadUpdate error:', errorMsg);
      updateState = { ...updateState, status: 'available', error: errorMsg };
      publishUpdateState();
      throw err;
    }
  });
  ipcMain.handle('updater:install', async () => {
    if (!localServer || updateState.status !== 'downloaded') throw new Error('التحديث غير جاهز للتثبيت');
    localServer.prepareForUpdate(app.getVersion());
    const server = localServer;
    localServer = null;
    await server.close();
    autoUpdater.quitAndInstall(false, true);
  });
}

async function chooseInitialData(dbFile: string, migrationsFolder: string) {
  if (fs.existsSync(dbFile)) {
    const opened = openDb(dbFile, { migrationsFolder });
    try {
      const userCount = opened.sqlite.prepare('SELECT COUNT(*) FROM users').pluck().get() as number;
      if (userCount > 0) return;
    } finally { opened.sqlite.close(); }
  }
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
  configureUpdater();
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
