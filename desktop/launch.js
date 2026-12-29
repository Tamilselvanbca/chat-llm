#!/usr/bin/env node
/**
 * Launcher for the desktop app.
 *
 * VS Code sets ELECTRON_RUN_AS_NODE=1 in its integrated terminal (it runs on
 * Electron itself and needs its child processes to behave as plain Node). Any
 * Electron app started from that terminal inherits the variable, silently boots
 * as Node, and `require('electron')` hands back a path string instead of the
 * API — so the app dies on the first `ipcMain` call with a confusing
 * "cannot read properties of undefined".
 *
 * Launching through here strips the variable, so `npm start` works the same
 * from VS Code, Windows Terminal or a desktop shortcut.
 */
const { spawn } = require('node:child_process');
const path = require('node:path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_NO_ATTACH_CONSOLE;

let electron;
try {
  electron = require('electron');
} catch {
  console.error(
    'Electron is not installed. Run "npm install" in the desktop/ folder first.',
  );
  process.exit(1);
}

if (typeof electron !== 'string') {
  console.error(
    'Unexpected: electron did not resolve to a binary path. Try reinstalling: rm -rf node_modules && npm install',
  );
  process.exit(1);
}

const child = spawn(electron, [path.join(__dirname), ...process.argv.slice(2)], {
  env,
  stdio: 'inherit',
  windowsHide: false,
});

child.on('close', (code) => process.exit(code ?? 0));
child.on('error', (err) => {
  console.error(`Could not start Electron: ${err.message}`);
  process.exit(1);
});
