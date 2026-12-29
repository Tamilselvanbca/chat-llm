# தமிழ் Desktop

The Tamil UI in its own window, with the Docker stack managed for you.

```bash
npm install
npm start
```

## What it does on launch

1. Checks whether Tamil is already answering on `http://localhost:3002`. If it
   is, the app just attaches — it will not touch your containers.
2. Otherwise checks Docker is running, and says so plainly if it isn't.
3. Runs `docker compose up -d` and waits until the app actually responds
   (a cold start is ~30s; the splash shows real progress, not a fake bar).
4. Opens the window.

On quit it offers to stop the containers — **only if it was the one that
started them**. If you had the stack running already, it leaves it alone.

## Building an installer

```bash
npm run dist            # NSIS installer -> release/
npm run dist:portable   # single portable .exe
```

The unpacked app also runs directly from `release/win-unpacked/Tamil.exe`
without installing anything.

### If `npm run dist` fails on Windows

electron-builder downloads a code-signing helper whose archive contains macOS
symlinks. Extracting those needs a privilege Windows withholds by default, and
the build dies with:

```
ERROR: Cannot create symbolic link : A required privilege is not held by the client.
```

This build sets `"signAndEditExecutable": false`, which skips that helper. If
you later want signed executables, either turn on **Settings → Privacy &
Security → For developers → Developer Mode**, or run the build from an elevated
terminal, then remove that flag.

## Why `npm start` goes through `launch.js`

VS Code sets `ELECTRON_RUN_AS_NODE=1` in its integrated terminal — it runs on
Electron itself and needs child processes to behave as plain Node. Any Electron
app launched from that terminal inherits the variable, boots as Node, and
`require('electron')` returns a path string instead of the API. The app then
dies on its first `ipcMain` call with a thoroughly unhelpful *"cannot read
properties of undefined"*.

`launch.js` strips the variable before spawning Electron, so `npm start` behaves
the same from a VS Code terminal, Windows Terminal, or a desktop shortcut.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `TAMIL_URL` | `http://localhost:3002` | Where to find the app |

The window points at whatever `TAMIL_URL` says, so you can also aim the desktop
shell at an Tamil running on another machine and skip the Docker management
entirely.

## Regenerating the icon

`icon.png` is generated, not hand-drawn — same glyph as the VS Code extension:

```bash
docker run --rm -v "$PWD/..:/work" python:3.12-slim python /work/desktop/make_icon.py
```
