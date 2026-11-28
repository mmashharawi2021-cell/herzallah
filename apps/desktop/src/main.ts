import { app, BrowserWindow } from 'electron';
import path from 'node:path';

// Phase 1 skeleton: opens the window. The Fastify server + openDb() are wired in the next phase.
function createWindow() {
  const win = new BrowserWindow({
    width: 1366,
    height: 800,
    title: 'حرز الله — عالم النظافة',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  const devUrl = process.env.VITE_DEV_URL;
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(path.join(__dirname, '../web/index.html'));
}

void app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
