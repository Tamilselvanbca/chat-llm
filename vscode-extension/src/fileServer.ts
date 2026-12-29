import * as vscode from 'vscode';
import * as http from 'node:http';
import * as path from 'node:path';
import { AddressInfo } from 'node:net';

import type { CommandRunner } from './commandRunner';

/**
 * A read-only door into the open workspace.
 *
 * The agent loop runs in the web service, which has no access to this machine's
 * disk. Pre-sending files cannot work — nobody knows which files matter until
 * the model has started reasoning. So the extension serves the workspace over
 * loopback and hands the service a one-shot address, letting the model pull any
 * file it needs mid-answer.
 *
 * Security, since this exposes source code over HTTP:
 *   - bound to 127.0.0.1 on an ephemeral port, never a routable interface;
 *   - every request must carry a random per-session bearer token;
 *   - paths are resolved and confined to the workspace root, so `..` and
 *     absolute paths cannot escape;
 *   - writes and commands exist, but only through the chat panel's reviewed
 *     diff and the command runner's approval prompt.
 */

const MAX_FILE_BYTES = 400_000;
const MAX_LIST = 600;
const MAX_GREP_HITS = 200;
const MAX_DIAGNOSTICS = 100;
/** How long to wait for a language server to re-check a file it was just handed. */
const DIAGNOSTIC_SETTLE_MS = 4000;

const SKIP_DIR =
  /(^|\/)(node_modules|\.git|dist|build|out|\.next|__pycache__|\.venv|venv|target|vendor|coverage|\.turbo|release)(\/|$)/;

export type WriteResult = {
  ok?: boolean;
  created?: boolean;
  lines?: number;
  delta?: string;
  declined?: boolean;
  error?: string;
  /** Errors and warnings the editor reports for the file after the write. */
  diagnostics?: Diagnostic[];
};

export type Diagnostic = {
  path: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
  code?: string;
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      // Commands are short, but a file write carries whole file contents.
      if (data.length > 8_000_000) req.destroy();
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export class WorkspaceFileServer {
  private server?: http.Server;
  private token = '';
  private port = 0;

  /** Set by the chat panel, which owns the diff-and-approve flow. */
  private writer?: (path: string, content: string) => Promise<WriteResult>;

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly runner?: CommandRunner,
  ) {}

  setWriter(fn: (path: string, content: string) => Promise<WriteResult>) {
    this.writer = fn;
  }

  /** Address the web service should call, or undefined when unavailable. */
  get access(): { url: string; token: string } | undefined {
    if (!this.server || !this.port) return undefined;
    return { url: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  private root(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  /** Resolves a client path inside the workspace, or null if it escapes. */
  private resolve(rel: string): string | null {
    const root = this.root();
    if (!root) return null;
    const full = path.resolve(root, rel.replace(/^[/\\]+/, ''));
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (full !== root && !full.startsWith(rootWithSep)) return null;
    return full;
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.token = [...crypto.getRandomValues(new Uint8Array(24))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      // Port 0 = let the OS pick a free one; 127.0.0.1 = loopback only.
      this.server!.listen(0, '127.0.0.1', () => {
        this.port = (this.server!.address() as AddressInfo).port;
        this.output.appendLine(`workspace file server on 127.0.0.1:${this.port}`);
        resolve();
      });
    });
  }

  dispose(): void {
    this.server?.close();
    this.server = undefined;
    this.port = 0;
    this.token = '';
  }

  private json(res: http.ServerResponse, code: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(code, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const auth = req.headers.authorization ?? '';
      if (auth !== `Bearer ${this.token}`) {
        return this.json(res, 401, { error: 'unauthorized' });
      }

      const root = this.root();
      if (!root) return this.json(res, 400, { error: 'no folder is open' });

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname === '/file') {
        return this.json(res, 200, await this.readFile(url.searchParams.get('path') ?? ''));
      }
      if (url.pathname === '/list') {
        return this.json(res, 200, await this.list(url.searchParams.get('glob') ?? ''));
      }
      if (url.pathname === '/grep') {
        return this.json(
          res,
          200,
          await this.grep(
            url.searchParams.get('q') ?? '',
            url.searchParams.get('glob') ?? '',
            url.searchParams.get('regex') === 'true',
          ),
        );
      }
      if (url.pathname === '/diagnostics') {
        return this.json(res, 200, await this.diagnostics(url.searchParams.get('path') ?? ''));
      }

      // Writes go through the same review the chat panel uses: a real diff,
      // then an explicit approval. The agent never silently overwrites work.
      if (url.pathname === '/write' && req.method === 'POST') {
        const body = await readBody(req);
        let parsed: any = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          return this.json(res, 400, { error: 'invalid JSON body' });
        }
        if (!this.writer) {
          return this.json(res, 200, { error: 'editing is unavailable' });
        }
        const rel = String(parsed.path ?? '');
        const result = await this.writer(rel, String(parsed.content ?? ''));
        // Hand back what the compiler now thinks of the file, so the agent sees
        // the error it just introduced instead of announcing success over it.
        if (result.ok) {
          const after = await this.diagnostics(rel);
          if (!after.error) result.diagnostics = after.diagnostics;
        }
        return this.json(res, 200, result);
      }

      // The only other non-read endpoint, and the only one that runs anything.
      // Kept on POST so it can never be triggered by a stray GET.
      if (url.pathname === '/run' && req.method === 'POST') {
        const body = await readBody(req);
        let parsed: any = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          return this.json(res, 400, { error: 'invalid JSON body' });
        }
        if (!this.runner) {
          return this.json(res, 200, { error: 'command execution is unavailable' });
        }
        return this.json(res, 200, await this.runner.run(String(parsed.command ?? '')));
      }

      return this.json(res, 404, { error: 'not found' });
    } catch (err: any) {
      this.output.appendLine(`file server error: ${err?.message ?? err}`);
      this.json(res, 500, { error: String(err?.message ?? err) });
    }
  }

  /* ── operations ─────────────────────────────────────────────────────── */

  private async readFile(rel: string) {
    if (!rel) return { error: 'path is required' };
    const full = this.resolve(rel);
    if (!full) return { error: `path escapes the workspace: ${rel}` };

    const uri = vscode.Uri.file(full);
    try {
      // Read through the editor, not the disk, so unsaved edits are visible —
      // otherwise the model reasons about a stale version of the file the user
      // is actively changing.
      const open = vscode.workspace.textDocuments.find(
        (d) => d.uri.fsPath === full && d.isDirty,
      );
      if (open) {
        const text = open.getText();
        return {
          path: rel,
          content: text.slice(0, MAX_FILE_BYTES),
          truncated: text.length > MAX_FILE_BYTES,
          unsaved: true,
        };
      }

      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type === vscode.FileType.Directory) {
        return { error: `${rel} is a directory` };
      }

      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.includes(0)) return { error: `${rel} is a binary file` };

      const text = Buffer.from(bytes).toString('utf8');
      return {
        path: rel,
        content: text.slice(0, MAX_FILE_BYTES),
        truncated: text.length > MAX_FILE_BYTES,
        bytes: stat.size,
      };
    } catch {
      return { error: `no such file: ${rel}` };
    }
  }

  private async list(glob: string) {
    const pattern = glob || '**/*';
    try {
      const found = await vscode.workspace.findFiles(
        pattern,
        '**/{node_modules,.git,dist,build,out,.next,__pycache__,venv,.venv,target,vendor,coverage}/**',
        MAX_LIST,
      );
      const files = found
        .map((u) => vscode.workspace.asRelativePath(u, false))
        .filter((p) => !SKIP_DIR.test(p))
        .sort();
      return { files, truncated: found.length >= MAX_LIST };
    } catch (err: any) {
      return { error: String(err?.message ?? err) };
    }
  }

  /**
   * Errors and warnings from the editor's language servers — the same list the
   * Problems panel shows. With a path, that file is opened (invisibly) so its
   * language server checks it, and we wait for the result to settle; without
   * one, everything currently known across the workspace.
   */
  private async diagnostics(rel: string) {
    const toItem = (uri: vscode.Uri, d: vscode.Diagnostic): Diagnostic => ({
      path: vscode.workspace.asRelativePath(uri, false),
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
      message: d.message,
      source: d.source,
      code:
        d.code === undefined
          ? undefined
          : String(typeof d.code === 'object' ? d.code.value : d.code),
    });
    const relevant = (d: vscode.Diagnostic) =>
      d.severity <= vscode.DiagnosticSeverity.Warning;

    if (!rel) {
      const all = vscode.languages
        .getDiagnostics()
        .filter(([uri]) => !SKIP_DIR.test(vscode.workspace.asRelativePath(uri, false)))
        .flatMap(([uri, ds]) => ds.filter(relevant).map((d) => toItem(uri, d)))
        // Errors first: they are what breaks the build.
        .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
      return {
        diagnostics: all.slice(0, MAX_DIAGNOSTICS),
        truncated: all.length > MAX_DIAGNOSTICS,
      };
    }

    const full = this.resolve(rel);
    if (!full) return { error: `path escapes the workspace: ${rel}` };
    const uri = vscode.Uri.file(full);

    // Language servers report asynchronously after a file opens or changes.
    // Wait for this file's diagnostics to change, then a beat more for the
    // follow-up passes (a linter after the type checker); give up after a few
    // seconds, since a clean file may never fire an event at all.
    const settled = new Promise<void>((resolve) => {
      let quiet: NodeJS.Timeout | undefined;
      const done = () => {
        sub.dispose();
        clearTimeout(cap);
        clearTimeout(quiet);
        resolve();
      };
      const sub = vscode.languages.onDidChangeDiagnostics((e) => {
        if (!e.uris.some((u) => u.fsPath === uri.fsPath)) return;
        clearTimeout(quiet);
        quiet = setTimeout(done, 600);
      });
      const cap = setTimeout(done, DIAGNOSTIC_SETTLE_MS);
    });

    try {
      await vscode.workspace.openTextDocument(uri);
    } catch {
      return { error: `no such file: ${rel}` };
    }
    await settled;

    const diagnostics = vscode.languages
      .getDiagnostics(uri)
      .filter(relevant)
      .map((d) => toItem(uri, d))
      .slice(0, MAX_DIAGNOSTICS);
    return { diagnostics };
  }

  /** Text search across the workspace — "where is this used?". */
  private async grep(query: string, glob: string, regex = false) {
    if (!query) return { error: 'q is required' };

    let pattern: RegExp | null = null;
    if (regex) {
      try {
        pattern = new RegExp(query, 'i');
      } catch (err: any) {
        return { error: `invalid regex: ${err?.message ?? err}` };
      }
    }

    const { files } = await this.list(glob || '**/*');
    if (!files) return { error: 'could not list files' };

    const needle = query.toLowerCase();
    const hits: { path: string; line: number; text: string }[] = [];

    for (const rel of files) {
      if (hits.length >= MAX_GREP_HITS) break;
      const full = this.resolve(rel);
      if (!full) continue;
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(full));
        if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) continue;
        const lines = Buffer.from(bytes).toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (pattern ? pattern.test(lines[i]) : lines[i].toLowerCase().includes(needle)) {
            hits.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 300) });
            if (hits.length >= MAX_GREP_HITS) break;
          }
        }
      } catch {
        continue;
      }
    }

    return { hits, truncated: hits.length >= MAX_GREP_HITS };
  }
}
