# தமிழ் for VS Code

Ask questions about your workspace, your indexed documents and the live web —
answered with citations that jump straight to the file and line they came from.

## Requirements

A local Tamil instance. From the Tamil project folder:

```bash
docker compose up -d
```

## Use it

1. Open the **Tamil** icon in the activity bar.
2. Ask about the project. Tamil can inspect and search project files directly; indexing is optional and enables semantic search over the workspace.

Select code and press `Ctrl+Alt+A` (`Cmd+Alt+A` on macOS) to ask about it
directly, or right-click for **Ask About Selection** / **Explain Selection**.

For coding tasks, the extension can inspect the workspace on demand, propose
file edits in a VS Code diff, and asks before applying them. Shell commands are
shown for approval before they run. By default, choose **Allow all this session**
on the first command prompt to approve follow-up commands until the VS Code
window closes; destructive commands remain blocked. File edits still require
review in the VS Code diff. The web app offers workspace file
access through **Connect folder**, with before/after review before writes; shell
commands and editor diagnostics remain available in VS Code only.

Re-indexing is cheap: unchanged files are content-hashed and skipped before
they ever reach the embedding model.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `tamil.url` | `http://localhost:3002` | Where your Tamil instance runs |
| `tamil.mode` | `auto` | `auto`, `knowledge`, `web`, or `off` |
| `tamil.scope` | `workspace` | `everything` also searches other indexed sources |
| `tamil.indexOnStartup` | `false` | Index automatically when the folder opens |
| `tamil.commandApproval` | `session` | `always` asks for every command; `session` asks once per VS Code window; `never` skips prompts |
| `tamil.maxFiles` | `3000` | Cap on files indexed per workspace |
| `tamil.exclude` | `[]` | Extra globs to skip, on top of `.gitignore` |
