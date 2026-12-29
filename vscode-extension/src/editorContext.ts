import * as vscode from 'vscode';
import * as path from 'node:path';

/**
 * Snapshots what the user is actually looking at.
 *
 * The index holds committed text; it does not know which file is open, what is
 * selected, or that the editor is showing three type errors. Without that, the
 * assistant can only answer "what does the codebase say about X", never "why is
 * this failing". This is the difference between a search box and something
 * worth asking for help.
 */

export type AttachedFile = {
  path: string;
  content: string;
  language?: string;
  selection?: { start: number; end: number; text: string };
  truncated?: boolean;
};

export type EditorContext = {
  workspace?: string;
  active?: AttachedFile;
  files?: AttachedFile[];
  /** Shallow list of source files, so the model can see the project shape. */
  tree?: string[];
  diagnostics?: {
    path: string;
    line: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
    source?: string;
  }[];
  openTabs?: string[];
};

/** Short label the UI shows so the user can see exactly what was attached. */
export type ContextChip = { label: string; detail?: string };

const MAX_FILE_CHARS = 60_000;

function rel(uri: vscode.Uri): string {
  const root = vscode.workspace.getWorkspaceFolder(uri);
  return root
    ? path.relative(root.uri.fsPath, uri.fsPath).split(path.sep).join('/')
    : path.basename(uri.fsPath);
}

function severityOf(s: vscode.DiagnosticSeverity): 'error' | 'warning' | 'info' {
  if (s === vscode.DiagnosticSeverity.Error) return 'error';
  if (s === vscode.DiagnosticSeverity.Warning) return 'warning';
  return 'info';
}

/** True for editors that aren't real files — output panes, diffs, git views. */
function isRealFile(doc: vscode.TextDocument): boolean {
  return doc.uri.scheme === 'file' && !doc.isUntitled;
}

/** Files that describe how a project is built and run. */
const MANIFESTS = [
  "package.json", "requirements.txt", "pyproject.toml", "Cargo.toml", "go.mod",
  "composer.json", "Gemfile", "pom.xml", "build.gradle", "Makefile",
  "docker-compose.yml", "docker-compose.yaml", "Dockerfile", "README.md",
  ".env.example", "next.config.js", "vite.config.ts", "tsconfig.json",
];

const MANIFEST_MAX = 8;
const MANIFEST_CHARS = 12_000;
const TREE_MAX_ENTRIES = 200;

/**
 * A snapshot of the project itself: its name, its manifests, and a shallow
 * file tree.
 *
 * Without this, a question like "how do I run this project?" has nothing local
 * to work from when no file happens to be open — the Welcome tab is not a
 * file — and the model falls back to whatever else is indexed. That is how you
 * get a confident answer about somebody else's repository.
 */
async function collectProjectOverview(): Promise<{
  files: AttachedFile[];
  tree: string[];
}> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return { files: [], tree: [] };

  const files: AttachedFile[] = [];

  for (const name of MANIFESTS) {
    if (files.length >= MANIFEST_MAX) break;
    const uri = vscode.Uri.joinPath(folder.uri, name);
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (!bytes.length) continue;
      const text = Buffer.from(bytes).toString("utf8");
      files.push({
        path: name,
        content: text.slice(0, MANIFEST_CHARS),
        language: name.endsWith(".json")
          ? "json"
          : name.endsWith(".md")
            ? "markdown"
            : name.includes("docker-compose")
              ? "yaml"
              : undefined,
        truncated: text.length > MANIFEST_CHARS,
      });
    } catch {
      continue; // not present in this project
    }
  }

  // A shallow tree: enough to see the shape without shipping the repo.
  let tree: string[] = [];
  try {
    const found = await vscode.workspace.findFiles(
      "**/*.{js,jsx,ts,tsx,py,go,rs,java,rb,php,cs,sql,md,json,yml,yaml,sh}",
      "**/{node_modules,.git,dist,build,out,.next,__pycache__,venv,.venv,target,vendor,coverage}/**",
      TREE_MAX_ENTRIES,
    );
    tree = found
      .map((u) => vscode.workspace.asRelativePath(u, false))
      .sort();
  } catch {
    /* a missing tree is survivable; the manifests still describe the project */
  }

  return { files, tree };
}

export async function collectEditorContext(): Promise<{
  context: EditorContext | undefined;
  chips: ContextChip[];
}> {
  const cfg = vscode.workspace.getConfiguration('tamil');
  const chips: ContextChip[] = [];
  const ctx: EditorContext = {};

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) ctx.workspace = folder.name;

  const editor = vscode.window.activeTextEditor;

  if (cfg.get<boolean>('attachActiveFile') !== false && editor) {
    const doc = editor.document;
    if (isRealFile(doc) || doc.isUntitled) {
      const filePath = doc.isUntitled ? `${doc.languageId} (unsaved)` : rel(doc.uri);
      const text = doc.getText();

      const file: AttachedFile = {
        path: filePath,
        content: text.slice(0, MAX_FILE_CHARS),
        language: doc.languageId,
        truncated: text.length > MAX_FILE_CHARS,
      };

      if (!editor.selection.isEmpty) {
        file.selection = {
          start: editor.selection.start.line + 1,
          end: editor.selection.end.line + 1,
          text: doc.getText(editor.selection),
        };
        chips.push({
          label: `${filePath}:${file.selection.start}-${file.selection.end}`,
          detail: 'selection',
        });
      } else {
        chips.push({ label: filePath, detail: 'active file' });
      }

      ctx.active = file;

      // Diagnostics for this file only — the whole-workspace list is mostly
      // noise from files the user isn't thinking about.
      if (cfg.get<boolean>('attachDiagnostics') !== false) {
        const diags = vscode.languages
          .getDiagnostics(doc.uri)
          .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
          .slice(0, 40)
          .map((d) => ({
            path: filePath,
            line: d.range.start.line + 1,
            severity: severityOf(d.severity),
            message: d.message,
            source: d.source,
          }));
        if (diags.length) {
          ctx.diagnostics = diags;
          const errors = diags.filter((d) => d.severity === 'error').length;
          chips.push({
            label: `${diags.length} problem${diags.length > 1 ? 's' : ''}`,
            detail: errors ? `${errors} error${errors > 1 ? 's' : ''}` : 'warnings',
          });
        }
      }
    }
  }

  if (cfg.get<boolean>('attachOpenTabs') !== false) {
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .map((t) => (t.input as any)?.uri as vscode.Uri | undefined)
      .filter((u): u is vscode.Uri => !!u && u.scheme === 'file')
      .map(rel)
      .filter((p) => p !== ctx.active?.path);

    const unique = [...new Set(tabs)].slice(0, 25);
    if (unique.length) ctx.openTabs = unique;
  }

  // Always describe the project, even with no file open. "Run this project"
  // must be answerable from the Welcome tab.
  const overview = await collectProjectOverview();
  if (overview.files.length) {
    ctx.files = [...(ctx.files ?? []), ...overview.files];
    chips.push({
      label: overview.files.map((f) => f.path).join(", "),
      detail: "project files",
    });
  }
  if (overview.tree.length) {
    ctx.tree = overview.tree;
    chips.push({ label: `${overview.tree.length} files`, detail: "tree" });
  }

  const hasAnything =
    ctx.active ||
    ctx.files?.length ||
    ctx.tree?.length ||
    ctx.diagnostics?.length ||
    ctx.openTabs?.length;

  return { context: hasAnything ? ctx : undefined, chips };
}

/** Context for an explicit selection action, regardless of the attach settings. */
export function selectionContext():
  | { code: string; where: string; language: string }
  | undefined {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.selection.isEmpty) return undefined;
  return {
    code: ed.document.getText(ed.selection),
    where: `${rel(ed.document.uri)}:${ed.selection.start.line + 1}-${
      ed.selection.end.line + 1
    }`,
    language: ed.document.languageId,
  };
}
