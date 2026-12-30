import { app, BrowserWindow, dialog, ipcMain, net, safeStorage, screen, session, shell, type WebContentsPrintOptions } from 'electron';
import { autoUpdater, type NsisUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSafeStoragePassphraseStore, createSafeStorageSecretStore, openDb, seedDemo, startServer } from '@herzallah/server';
import { isUiZoomPreference, uiZoomFor, type UiZoomPreference } from '@herzallah/shared';

let mainWindow: BrowserWindow | null = null;
let localServer: Awaited<ReturnType<typeof startServer>> | null = null;
/**
 * Per-launch secret (3.2): the local API answers only requests that carry it, and only the app window gets it
 * (preload asks once, synchronously). A web page, a sandboxed iframe or a local .html file (`Origin: null`) cannot.
 */
const launchToken = randomBytes(32).toString('hex');
/** Raw release notes, passed on whole: a Markdown/HTML string, or one entry per version (`fullChangelog`). */
type ReleaseNotesPayload = string | { version: string; note: string }[];
let updateState: {
  status: 'idle' | 'available' | 'downloading' | 'downloaded'; version?: string; currentVersion?: string;
  releaseNotes?: ReleaseNotesPayload; percent?: number; error?: string;
} = { status: 'idle' };

/**
 * Nothing is cleaned or cut here: the update dialog parses the notes (`parseReleaseNotes`, packages/shared) and shows
 * them in full. (Before 1.5.1 the HTML was flattened here and again in the banner, which kept one line only.)
 */
function releaseNotes(info: UpdateInfo): ReleaseNotesPayload {
  const raw = info.releaseNotes;
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  return raw.map((n) => ({ version: String(n?.version ?? ''), note: typeof n?.note === 'string' ? n.note : '' }));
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
  // every version between the installed one and the newest, each with its own notes (not only the newest release's)
  autoUpdater.fullChangelog = true;
  if (process.platform === 'win32') (autoUpdater as NsisUpdater).verifyUpdateCodeSignature = async () => null;
  autoUpdater.on('update-available', (info) => {
    updateState = { status: 'available', version: info.version, currentVersion: app.getVersion(), releaseNotes: releaseNotes(info), error: undefined };
    publishUpdateState();
  });
  autoUpdater.on('download-progress', (progress: ProgressInfo) => {
    updateState = { ...updateState, status: 'downloading', percent: progress.percent, error: undefined };
    publishUpdateState();
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateState = { status: 'downloaded', version: info.version, currentVersion: app.getVersion(), releaseNotes: releaseNotes(info), percent: 100, error: undefined };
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

/**
 * Hidden window that renders a print/PDF document. The templates (lib/print.ts) are static HTML + CSS + inline SVG,
 * so JavaScript is off; it may not open windows or navigate anywhere.
 */
function renderWindow(html: string) {
  // zoomFactor 1: print and PDF never follow «حجم الواجهة» (the main window's zoom is set on its own webContents)
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, javascript: false, zoomFactor: 1 } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  const loaded = win.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`).then(() => { win.webContents.setZoomFactor(1); });
  return { win, loaded };
}

function printPageSize(pageSize: '80mm' | 'A4'): WebContentsPrintOptions['pageSize'] {
  return pageSize === 'A4' ? 'A4' : { width: 80_000, height: 297_000 };
}

/** Only http(s) links leave the app, and only to the system browser. */
function openInBrowser(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') void shell.openExternal(parsed.toString());
  } catch { /* not a URL: ignore */ }
}

/** The main window never opens child windows and never navigates away from the app page. */
function guardNavigation(win: BrowserWindow, appUrl: string) {
  const appOrigin = new URL(appUrl);
  // The install folder is Arabic and the drive letter's case varies: compare decoded, case-insensitive paths.
  const filePath = (u: URL) => decodeURIComponent(u.pathname).toLowerCase();
  const isApp = (url: string) => {
    try {
      const u = new URL(url);
      return appOrigin.protocol === 'file:' ? u.protocol === 'file:' && filePath(u) === filePath(appOrigin) : u.origin === appOrigin.origin;
    } catch { return false; }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isApp(url)) return;
    event.preventDefault();
    openInBrowser(url);
  });
  win.webContents.on('will-redirect', (event, url) => { if (!isApp(url)) event.preventDefault(); });
}

// ---------------------------------------------------------------- interface size («حجم الواجهة»)
// Per computer (userData), not per shop database: the same data may be opened on a big and a small screen.
const uiSettingsFile = () => path.join(app.getPath('userData'), 'ui-settings.json');
/** Saved choice (read from disk once) and the slider's live preview while it is dragged (never written until released). */
let savedZoom: UiZoomPreference | null = null;
let previewZoom: UiZoomPreference | null = null;
let lastZoomSent = '';

function currentZoomPreference(): UiZoomPreference {
  if (previewZoom !== null) return previewZoom;
  savedZoom ??= readZoomPreference();
  return savedZoom;
}

function readZoomPreference(): UiZoomPreference {
  try {
    const value = (JSON.parse(fs.readFileSync(uiSettingsFile(), 'utf8')) as { zoom?: unknown }).zoom;
    return isUiZoomPreference(value) ? value : 'auto';
  } catch {
    return 'auto';
  }
}

function saveZoomPreference(zoom: UiZoomPreference) {
  savedZoom = zoom;
  const file = uiSettingsFile();
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ zoom }));
  fs.renameSync(`${file}.tmp`, file);
}

/** The page's area is the display's work area minus this window's frame (title bar), in DIPs. */
function zoomFactorFor(win: BrowserWindow) {
  const { workAreaSize } = screen.getDisplayMatching(win.getBounds());
  const [outerW, outerH] = win.getSize();
  const [innerW, innerH] = win.getContentSize();
  return uiZoomFor({ width: workAreaSize.width - (outerW! - innerW!), height: workAreaSize.height - (outerH! - innerH!) }, currentZoomPreference());
}

function zoomState(win: BrowserWindow | null) {
  return { preference: currentZoomPreference(), factor: win && !win.isDestroyed() ? zoomFactorFor(win) : 1 };
}

/** Sets the factor and tells the page when it changed (header button and Settings show the live %). */
function applyZoom(win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) return zoomState(win);
  const state = zoomState(win);
  win.webContents.setZoomFactor(state.factor);
  const key = `${state.preference}|${state.factor}`;
  if (key !== lastZoomSent) {
    lastZoomSent = key;
    win.webContents.send('ui:zoom', state);
  }
  return state;
}

/** A preview still showing when the window closes (slider grabbed, app closed) is kept. */
function flushZoomPreview() {
  if (previewZoom === null) return;
  const zoom = previewZoom;
  previewZoom = null;
  if (zoom !== savedZoom) { try { saveZoomPreference(zoom); } catch { /* the size is cosmetic: never block closing */ } }
}

/** Defence in depth: the app needs no camera, microphone, location, notifications…; only clipboard writes (WhatsApp card, copy buttons). */
function lockPermissions() {
  const allowed = new Set(['clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
}

function registerIpc() {
  ipcMain.on('app:launch-token', (event) => {
    // only our own window (its preload) receives the secret
    event.returnValue = mainWindow && event.sender === mainWindow.webContents ? launchToken : null;
  });
  ipcMain.handle('ui:get-zoom', () => zoomState(mainWindow));
  // while the slider is dragged: apply at once, write nothing (the old shop laptop's disk is slow)
  ipcMain.handle('ui:preview-zoom', (_event, preference: unknown) => {
    if (!isUiZoomPreference(preference)) throw new Error('حجم الواجهة غير صالح');
    previewZoom = preference;
    return applyZoom(mainWindow);
  });
  // released / a button: save once, then apply
  ipcMain.handle('ui:set-zoom', (_event, preference: unknown) => {
    if (!isUiZoomPreference(preference)) throw new Error('حجم الواجهة غير صالح');
    previewZoom = null;
    if (preference !== savedZoom) saveZoomPreference(preference);
    return applyZoom(mainWindow);
  });
  ipcMain.handle('external:open', async (_event, url: string) => {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('رابط غير مسموح');
    await shell.openExternal(parsed.toString());
  });
  ipcMain.handle('backup:open-folder', async () => {
    const folder = path.join(app.getPath('documents'), 'حرز الله - عالم النظافة', 'Backups');
    fs.mkdirSync(folder, { recursive: true });
    await shell.openPath(folder);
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
  // The cloud-backup passphrase, saved by the owner, encrypted by Windows (DPAPI) in userData: decrypted here and
  // handed to the in-process server in memory only, so the automatic backup runs right after every restart.
  // Without OS encryption the store reports unavailable and the passphrase is typed once per session as before.
  const passphraseStore = createSafeStoragePassphraseStore(path.join(app.getPath('userData'), 'backup-passphrase.bin'), safeStorage);
  // The Supabase key (3.3) is kept the same way; an older key saved in SQLite is moved here at start.
  const cloudKeyStore = createSafeStorageSecretStore(path.join(app.getPath('userData'), 'supabase-key.bin'), safeStorage);
  // Built-in locked local backup folder inside Documents (cannot be changed or disabled by the user).
  const fixedBackupFolder = path.join(app.getPath('documents'), 'حرز الله - عالم النظافة', 'Backups');
  localServer = await startServer({ dbFile, migrationsFolder, logger: !app.isPackaged, passphraseStore, cloudKeyStore, launchToken, fixedBackupFolder });
  lockPermissions();
  registerIpc();
  // Sized from the real screen: a 1366 × 768 laptop at 125 % leaves only ~1093 × 575 DIPs, smaller than the old
  // fixed 1100 × 700 minimum, which pushed the window (and the POS pay buttons) off the screen.
  const { workAreaSize: area } = screen.getPrimaryDisplay();
  mainWindow = new BrowserWindow({
    show: false,
    width: Math.min(1366, area.width), height: Math.min(800, area.height),
    minWidth: Math.min(960, area.width), minHeight: Math.min(560, area.height),
    title: 'حرز الله — عالم النظافة', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(__dirname, 'preload.cjs'), devTools: !app.isPackaged },
  });
  const win = mainWindow;
  win.once('ready-to-show', () => { win.maximize(); win.show(); }); // full screen, without a flash of the small size
  win.webContents.on('did-finish-load', () => { lastZoomSent = ''; applyZoom(win); });
  // keep the chosen size: Ctrl + / − / 0 and Ctrl + wheel would otherwise zoom the page by accident
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.control && ['0', '=', '+', '-', '_'].includes(input.key)) event.preventDefault();
  });
  void win.webContents.setVisualZoomLevelLimits(1, 1); // no pinch zoom on a touchpad / touch screen either
  win.webContents.on('zoom-changed', () => setImmediate(() => applyZoom(win)));
  const onDisplayChange = () => applyZoom(win);
  screen.on('display-metrics-changed', onDisplayChange);
  win.on('moved', onDisplayChange);
  win.on('close', flushZoomPreview);
  win.on('closed', () => screen.removeListener('display-metrics-changed', onDisplayChange));
  const indexFile = path.join(__dirname, '../web/index.html');
  guardNavigation(mainWindow, devUrl ?? pathToFileURL(indexFile).toString());
  if (devUrl) await mainWindow.loadURL(devUrl);
  else await mainWindow.loadFile(indexFile);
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
