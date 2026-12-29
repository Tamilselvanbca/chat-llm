/**
 * Tamil desktop shell.
 *
 * A thin Electron window over the local web UI, plus lifecycle management for
 * the Docker stack it needs. The point is that launching Tamil is one icon
 * click rather than a terminal command, so the shell's real job is:
 *
 *   1. tell the user plainly when Docker isn't running,
 *   2. start the stack and wait for it to actually answer,
 *   3. show something honest while that happens (it takes ~30s cold),
 *   4. offer to stop the stack on quit rather than leaving it running.
 */
const { app, BrowserWindow, dialog, shell, Menu, ipcMain } = require('electron');
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');

const PROJECT_DIR = path.resolve(__dirname, '..');
const APP_URL = process.env.TAMIL_URL || 'http://localhost:3002';
const STARTUP_TIMEOUT_MS = 240_000;

let win = null;
let splash = null;
/** True only when this process started the stack, so we don't stop a stack the user was already running. */
let weStartedIt = false;

/* ── helpers ─────────────────────────────────────────────────────────── */

function ping(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode > 0 && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd: PROJECT_DIR, windowsHide: true, ...opts },
      (err, stdout, stderr) => resolve({ ok: !err, stdout, stderr: stderr || String(err ?? '') }),
    );
  });
}

const dockerAvailable = () => run('docker', ['info']).then((r) => r.ok);

function composeUp() {
  return new Promise((resolve) => {
    const p = spawn('docker', ['compose', 'up', '-d'], {
      cwd: PROJECT_DIR,
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    let err = '';
    p.stderr?.on('data', (d) => {
      err += d.toString();
      setStatus(lastLine(d.toString()) || 'starting services…');
    });
    p.on('close', (code) => resolve({ ok: code === 0, err }));
    p.on('error', (e) => resolve({ ok: false, err: String(e) }));
  });
}

const lastLine = (s) =>
  s.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';

function setStatus(text) {
  splash?.webContents.send('status', text);
}

/* ── windows ─────────────────────────────────────────────────────────── */

function createSplash() {
  splash = new BrowserWindow({
    width: 460,
    height: 260,
    frame: false,
    resizable: false,
    center: true,
    show: true,
    backgroundColor: '#141413',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  splash.loadFile(path.join(__dirname, 'splash.html'));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 520,
    show: false,
    backgroundColor: '#141413',
    title: 'தமிழ்',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  // Voice search needs the microphone, and Electron denies every permission by
  // default — without this the mic button fails silently in the desktop app
  // while working fine in a browser. Granted only for our own origin, and only
  // for media; everything else is still refused.
  win.webContents.session.setPermissionRequestHandler((wc, permission, cb) => {
    const fromApp = (wc.getURL() || '').startsWith(APP_URL);
    cb(fromApp && (permission === 'media' || permission === 'audioCapture'));
  });
  win.webContents.session.setPermissionCheckHandler((wc, permission, origin) => {
    return (origin || '').startsWith(APP_URL) &&
      (permission === 'media' || permission === 'audioCapture');
  });

  win.loadURL(APP_URL);

  win.once('ready-to-show', () => {
    splash?.destroy();
    splash = null;
    win.show();
  });

  // External links belong in the user's browser, not inside the app shell.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(APP_URL)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  win.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code === -3) return; // aborted, usually a redirect
    dialog.showErrorBox('தமிழ்', `Could not load ${APP_URL}\n\n${desc}`);
  });

  win.on('closed', () => {
    win = null;
  });
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'தமிழ்',
        submenu: [
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => win?.reload() },
          {
            label: 'Open in Browser',
            click: () => shell.openExternal(APP_URL),
          },
          {
            label: 'Developer Tools',
            accelerator: 'F12',
            click: () => win?.webContents.toggleDevTools(),
          },
          { type: 'separator' },
          {
            label: 'Stop தமிழ் Services',
            click: async () => {
              const r = await run('docker', ['compose', 'down']);
              dialog.showMessageBox({
                message: r.ok ? 'Tamil services stopped.' : 'Could not stop services.',
                detail: r.ok ? '' : r.stderr,
              });
            },
          },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
          { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' },
          { type: 'separator' }, { role: 'togglefullscreen' },
        ],
      },
    ]),
  );
}

/* ── startup ─────────────────────────────────────────────────────────── */

async function boot() {
  createSplash();
  buildMenu();

  setStatus('checking for a running instance…');
  if (await ping(APP_URL)) {
    // Already running — attach to it and leave it alone on quit.
    createWindow();
    return;
  }

  setStatus('checking Docker…');
  if (!(await dockerAvailable())) {
    splash?.destroy();
    const choice = dialog.showMessageBoxSync({
      type: 'error',
      title: 'Docker is not running',
      message: 'தமிழ் needs Docker Desktop to be running.',
      detail:
        'Start Docker Desktop, then reopen தமிழ்.\n\n' +
        'தமிழ் runs Postgres, the ingestion worker and a private search engine ' +
        'as local containers — nothing is sent anywhere except your configured ' +
        'LLM endpoint.',
      buttons: ['Get Docker Desktop', 'Quit'],
      defaultId: 1,
    });
    if (choice === 0) shell.openExternal('https://www.docker.com/products/docker-desktop/');
    app.quit();
    return;
  }

  setStatus('starting Tamil services…');
  const up = await composeUp();
  if (!up.ok) {
    splash?.destroy();
    dialog.showErrorBox(
      'தமிழ் could not start',
      `docker compose up failed.\n\n${up.err.slice(-1500)}`,
    );
    app.quit();
    return;
  }
  weStartedIt = true;

  setStatus('waiting for Tamil to be ready…');
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await ping(APP_URL)) {
      createWindow();
      return;
    }
    const left = Math.round((deadline - Date.now()) / 1000);
    setStatus(`waiting for Tamil to be ready… (${left}s)`);
    await new Promise((r) => setTimeout(r, 2000));
  }

  splash?.destroy();
  dialog.showErrorBox(
    'தமிழ் did not start in time',
    'The containers are up but the app never responded.\n\n' +
      `Check: docker compose logs  (in ${PROJECT_DIR})`,
  );
  app.quit();
}

/* ── lifecycle ───────────────────────────────────────────────────────── */

ipcMain.handle('quit', () => app.quit());

app.whenReady().then(boot);

app.on('window-all-closed', async () => {
  // Only offer to stop what we started; if the user had it running already,
  // shutting it down under them would be rude.
  if (weStartedIt) {
    const choice = dialog.showMessageBoxSync({
      type: 'question',
      message: 'Stop தமிழ் services?',
      detail:
        'The Docker containers are still running. Stopping frees memory; ' +
        'leaving them up makes the next launch instant.',
      buttons: ['Leave running', 'Stop services'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) await run('docker', ['compose', 'down']);
  }
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) boot();
});
