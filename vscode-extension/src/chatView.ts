import * as vscode from 'vscode';
import * as path from 'node:path';
import type { ChatEvent, Citation } from '@tamil/sdk';

import { client, workspaceRoot } from './extension';
import { collectEditorContext, type ContextChip } from './editorContext';
import type { WorkspaceFileServer, WriteResult } from './fileServer';
import type { ApprovalHost, Approval, CommandRunner } from './commandRunner';

/**
 * The chat panel.
 *
 * The webview only renders and posts intent; all network work happens in the
 * extension host, so a stream survives the panel being hidden and nothing about
 * the Tamil endpoint has to cross the CSP boundary.
 */
export class ChatViewProvider
  implements vscode.WebviewViewProvider, ApprovalHost
{
  /** Registered for both container placements; whichever renders wins. */
  static readonly viewIds = ['tamil.chatPanel', 'tamil.chatPanelAlt'];

  private view?: vscode.WebviewView;
  private conversationId?: string;
  private workspaceSourceId?: string;
  private abort?: AbortController;
  private citations = new Map<number, Citation>();
  /** Queued when a command fires before the view has been resolved. */
  private pending?: string;
  /** Chip labels the user removed from the composer; not sent next turn. */
  private dismissed = new Set<string>();
  /** Files explicitly attached via the + menu, on top of the automatic context. */
  private attached = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
    private readonly fileServer: WorkspaceFileServer,
    private readonly runner: CommandRunner,
  ) {}

  setWorkspaceSource(id?: string) {
    this.workspaceSourceId = id;
    this.post({ type: 'indexed', indexed: !!id });
  }

  newChat() {
    this.abort?.abort();
    this.conversationId = undefined;
    this.citations.clear();
    this.post({ type: 'clear' });
  }

  /** Ask a question programmatically (from a command or context menu). */
  ask(question: string) {
    if (!this.view) {
      this.pending = question;
      return;
    }
    this.post({ type: 'userMessage', text: question });
    void this.run(question);
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'ask':
          void this.run(msg.text, msg.attachments);
          break;
        case 'stop':
          this.abort?.abort();
          break;
        case 'newChat':
          this.newChat();
          break;
        case 'openCitation':
          await this.openCitation(msg.n);
          break;
        case 'indexWorkspace':
          void vscode.commands.executeCommand('tamil.indexWorkspace');
          break;
        case 'openApp':
          void vscode.commands.executeCommand('tamil.openApp');
          break;
        case 'setMode':
          await vscode.workspace
            .getConfiguration('tamil')
            .update('mode', msg.mode, vscode.ConfigurationTarget.Global);
          break;
        case 'requestContext':
          void this.postContextPreview();
          break;
        case 'transcribe':
          await this.transcribe(msg.audio, msg.filename);
          break;
        case 'applyEdit':
          await this.applyEdit(msg.path, msg.content);
          break;
        case 'openFile':
          await this.openWorkspaceFile(msg.path);
          break;
        case 'permissionResponse':
          this.resolveApproval(msg.id, msg.choice);
          break;
        case 'dismissContext':
          this.dismissed.add(msg.label);
          break;
        case 'extract': {
          // A PDF can only be parsed by the worker, so the bytes hop through
          // the host rather than the webview talking to the service directly.
          try {
            const form = new FormData();
            form.append(
              'file',
              new Blob([Uint8Array.from(msg.bytes ?? [])]),
              msg.name || 'attachment',
            );
            const res = await fetch(`${client().url}/api/extract`, {
              method: 'POST',
              body: form,
            });
            const data: any = await res.json();
            this.post(
              res.ok
                ? { type: 'extracted', id: msg.id, text: data.text, chars: data.chars }
                : {
                    type: 'extracted',
                    id: msg.id,
                    error: data?.detail ?? data?.error ?? `HTTP ${res.status}`,
                  },
            );
          } catch (err: any) {
            this.post({
              type: 'extracted',
              id: msg.id,
              error: err?.message ?? String(err),
            });
          }
          break;
        }
        case 'usage': {
          try {
            const res = await fetch(`${client().url}/api/usage`);
            this.post({ type: 'usageReport', report: await res.json() });
          } catch (err: any) {
            this.post({
              type: 'error',
              message: `Could not read usage: ${err?.message ?? err}`,
            });
          }
          break;
        }
        case 'attachFile': {
          const picked = await vscode.window.showOpenDialog({
            canSelectMany: true,
            openLabel: 'Attach',
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          });
          for (const uri of picked ?? []) {
            this.attached.add(vscode.workspace.asRelativePath(uri, false));
          }
          void this.postContextPreview();
          break;
        }
        case 'attachMedia':
          await this.pickMedia();
          break;
        case 'attachOpen': {
          for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
              const uri = (tab.input as any)?.uri as vscode.Uri | undefined;
              if (uri?.scheme === 'file') {
                this.attached.add(vscode.workspace.asRelativePath(uri, false));
              }
            }
          }
          void this.postContextPreview();
          break;
        }
        case 'ready':
          this.post({
            type: 'init',
            indexed: !!this.workspaceSourceId,
            mode: vscode.workspace.getConfiguration('tamil').get('mode') ?? 'auto',
            workspace: vscode.workspace.workspaceFolders?.[0]?.name ?? null,
          });
          void this.postContextPreview();
          if (this.pending) {
            const q = this.pending;
            this.pending = undefined;
            this.post({ type: 'userMessage', text: q });
            void this.run(q);
          }
          break;
      }
    });

    // Keep the "what will be sent" chips honest as the user moves around.
    const refresh = () => void this.postContextPreview();
    const subs = [
      vscode.window.onDidChangeActiveTextEditor(refresh),
      vscode.window.onDidChangeTextEditorSelection(refresh),
      vscode.languages.onDidChangeDiagnostics(refresh),
    ];
    view.onDidDispose(() => subs.forEach((s) => s.dispose()));
  }

  /**
   * Voice search. The webview records and hands over raw bytes; the upload
   * happens here in the extension host so the audio never has to cross the
   * webview's CSP, and a slow transcription can't be killed by the panel being
   * hidden.
   */
  private async transcribe(audio: number[] | undefined, filename?: string) {
    if (!audio?.length) {
      this.post({ type: 'voiceError', message: 'No audio was captured.' });
      return;
    }
    try {
      const bytes = Uint8Array.from(audio);
      const { text } = await client().transcribe(bytes, {
        filename: filename || 'voice.webm',
      });
      this.post({ type: 'voiceText', text });
    } catch (err: any) {
      this.output.appendLine(`transcription failed: ${err?.message ?? err}`);
      this.post({ type: 'voiceError', message: err?.message ?? String(err) });
    }
  }

  /**
   * Applies a proposed file edit — but shows it as a diff first.
   *
   * The model writes the whole file, so a silent write would be an unreviewed
   * overwrite of work in progress. Diff, then confirm, then a single
   * WorkspaceEdit so one Ctrl+Z puts it back.
   */
  /**
   * The agent's write path: same diff and approval as the Apply button.
   *
   * Reusing one implementation is the point — an agent write that skipped the
   * review the button gives you would be a different, much riskier operation
   * wearing the same name.
   */
  async writeFromAgent(relPath: string, content: string): Promise<WriteResult> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return { error: 'no folder is open' };

    const clean = relPath.replace(/^[./\\]+/, '').split('\\').join('/');
    if (!clean || clean.includes('..')) {
      return { error: `refused: ${relPath} is outside the workspace` };
    }

    const target = vscode.Uri.joinPath(folder.uri, ...clean.split('/'));
    let existing: string | null = null;
    try {
      existing = Buffer.from(await vscode.workspace.fs.readFile(target)).toString('utf8');
    } catch {
      existing = null;
    }

    if (existing === content) {
      return { ok: true, created: false, lines: content.split('\n').length, delta: 'no change' };
    }

    const applied = await this.reviewAndWrite(target, clean, existing, content);
    if (!applied) return { declined: true };

    const before = existing === null ? 0 : existing.split('\n').length;
    const after = content.split('\n').length;
    const delta = after - before;

    this.post({
      type: 'edited',
      path: clean,
      detail: existing === null ? `created · ${after} lines` : `${delta >= 0 ? '+' : ''}${delta} lines`,
    });

    return {
      ok: true,
      created: existing === null,
      lines: after,
      delta: `${delta >= 0 ? '+' : ''}${delta} lines`,
    };
  }

  /** Shows the diff, asks, and writes. Returns false when the user declines. */
  private async reviewAndWrite(
    target: vscode.Uri,
    label: string,
    existing: string | null,
    content: string,
  ): Promise<boolean> {
    const proposed = await vscode.workspace.openTextDocument({
      content,
      language: vscode.window.activeTextEditor?.document.languageId,
    });

    await vscode.commands.executeCommand(
      'vscode.diff',
      existing === null ? vscode.Uri.parse('untitled:' + label) : target,
      proposed.uri,
      `${label} ← தமிழ் proposal`,
      { preview: true },
    );

    const choice = await vscode.window.showInformationMessage(
      existing === null ? `Create ${label}?` : `Apply changes to ${label}?`,
      { modal: true },
      'Apply',
    );
    if (choice !== 'Apply') return false;

    const edit = new vscode.WorkspaceEdit();
    if (existing === null) {
      edit.createFile(target, { overwrite: false, ignoreIfExists: true });
      edit.insert(target, new vscode.Position(0, 0), content);
    } else {
      const doc = await vscode.workspace.openTextDocument(target);
      edit.replace(
        target,
        new vscode.Range(
          new vscode.Position(0, 0),
          doc.lineAt(doc.lineCount - 1).range.end,
        ),
        content,
      );
    }

    if (!(await vscode.workspace.applyEdit(edit))) return false;

    const doc = await vscode.workspace.openTextDocument(target);
    await doc.save();
    await vscode.window.showTextDocument(doc, { preview: false });
    this.output.appendLine(`wrote ${label}`);
    return true;
  }

  private async applyEdit(relPath: string, content: string) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage('தமிழ்: open a folder first.');
      return;
    }

    const clean = relPath.replace(/^[./\\]+/, '').split('\\').join('/');
    if (clean.includes('..')) {
      void vscode.window.showErrorMessage(
        `தமிழ்: refused to write outside the workspace (${relPath}).`,
      );
      return;
    }

    const target = vscode.Uri.joinPath(folder.uri, ...clean.split('/'));

    let existing: string | null = null;
    try {
      existing = Buffer.from(await vscode.workspace.fs.readFile(target)).toString('utf8');
    } catch {
      existing = null; // new file
    }

    if (existing !== null && existing === content) {
      void vscode.window.showInformationMessage(`தமிழ்: ${clean} is already up to date.`);
      return;
    }

    // Stage the proposal in a temp document so the diff is real, not a preview
    // rendered from a string.
    const proposed = await vscode.workspace.openTextDocument({
      content,
      language: vscode.window.activeTextEditor?.document.languageId,
    });

    await vscode.commands.executeCommand(
      'vscode.diff',
      existing === null ? vscode.Uri.parse('untitled:' + clean) : target,
      proposed.uri,
      `${clean} ← தமிழ் proposal`,
      { preview: true },
    );

    const choice = await vscode.window.showInformationMessage(
      existing === null ? `Create ${clean}?` : `Apply changes to ${clean}?`,
      { modal: true },
      'Apply',
    );
    if (choice !== 'Apply') return;

    const edit = new vscode.WorkspaceEdit();
    if (existing === null) {
      edit.createFile(target, { overwrite: false, ignoreIfExists: true });
      edit.insert(target, new vscode.Position(0, 0), content);
    } else {
      const doc = await vscode.workspace.openTextDocument(target);
      edit.replace(
        target,
        new vscode.Range(
          new vscode.Position(0, 0),
          doc.lineAt(doc.lineCount - 1).range.end,
        ),
        content,
      );
    }

    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) {
      void vscode.window.showErrorMessage(`தமிழ்: could not write ${clean}.`);
      return;
    }

    const doc = await vscode.workspace.openTextDocument(target);
    await doc.save();
    await vscode.window.showTextDocument(doc, { preview: false });
    this.output.appendLine(`applied edit to ${clean}`);

    // An applied edit is the most consequential thing a turn can do, so it
    // belongs in the trace alongside the reads and commands that led to it.
    const before = existing === null ? 0 : existing.split('\n').length;
    const after = content.split('\n').length;
    const delta = after - before;
    this.post({
      type: 'edited',
      path: clean,
      detail:
        existing === null
          ? `created · ${after} lines`
          : `${delta >= 0 ? '+' : ''}${delta} lines`,
    });
    this.post({ type: 'editApplied', path: clean });
  }

  /* ── image and document attachments ─────────────────────────────────── */

  private static readonly IMAGE_EXT: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
  };

  /**
   * Picks images or documents through the editor's own file dialog.
   *
   * The webview can in principle read a pasted or dropped file itself, but the
   * sandbox does not always deliver clipboard or drag payloads, and a button
   * that silently does nothing is worse than no button. Reading in the
   * extension host always works, so this is the path that is guaranteed.
   */
  private async pickMedia() {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: 'Attach',
      title: 'Attach images or documents to this question',
      filters: {
        'Images and documents': [
          'png', 'jpg', 'jpeg', 'webp', 'gif',
          'pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md', 'html', 'json',
        ],
        Images: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
        Documents: ['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md'],
      },
    });
    for (const uri of picked ?? []) await this.attachUri(uri);
  }

  /** Reads one file and hands the webview a ready-to-send attachment. */
  private async attachUri(uri: vscode.Uri) {
    const name = uri.path.split('/').pop() || 'attachment';
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
    const mime = ChatViewProvider.IMAGE_EXT[ext];
    const id = `h${Date.now()}${Math.random().toString(16).slice(2, 6)}`;

    this.post({
      type: 'attachPending',
      id,
      name,
      kind: mime ? 'image' : 'document',
    });

    try {
      const bytes = await vscode.workspace.fs.readFile(uri);

      if (mime) {
        const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
        this.post({
          type: 'attachReady',
          id,
          kind: 'image',
          name,
          dataUrl,
          bytes: bytes.byteLength,
        });
        return;
      }

      const text = await this.extractDocument(bytes, name);
      this.post({
        type: 'attachReady',
        id,
        kind: 'document',
        name,
        text,
        chars: text.length,
        bytes: bytes.byteLength,
      });
    } catch (err: any) {
      this.post({
        type: 'attachFailed',
        id,
        error: err?.message ?? String(err),
      });
    }
  }

  /** Parses a document through the worker — a PDF cannot be read here. */
  private async extractDocument(bytes: Uint8Array, name: string): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([bytes]), name);

    const res = await fetch(`${client().url}/api/extract`, {
      method: 'POST',
      body: form,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.detail ?? data?.error ?? `could not read ${name}`);
    }
    return String(data.text ?? '');
  }

  /* ── permission prompts ─────────────────────────────────────────────── */

  /** Pending inline approvals, keyed by request id. */
  private approvals = new Map<string, (choice: Approval) => void>();
  private approvalSeq = 0;

  /**
   * Asks for permission inside the conversation rather than in a modal.
   *
   * Returns null when the panel isn't showing, so the caller can fall back to a
   * dialog — an invisible prompt would hang the command forever.
   */
  requestApproval(command: string, cwd: string): Promise<Approval> | null {
    if (!this.view?.visible) return null;

    const id = `ap${++this.approvalSeq}`;
    this.post({ type: 'permission', id, command, cwd });

    return new Promise<Approval>((resolve) => {
      this.approvals.set(id, resolve);
      // If the panel is closed mid-prompt the promise would never settle and
      // the tool call would hang until its timeout.
      const dispose = this.view?.onDidChangeVisibility(() => {
        if (!this.view?.visible && this.approvals.has(id)) {
          this.approvals.delete(id);
          dispose?.dispose();
          resolve('deny');
        }
      });
    });
  }

  private resolveApproval(id: string, choice: Approval) {
    const resolve = this.approvals.get(id);
    if (!resolve) return;
    this.approvals.delete(id);
    resolve(choice);
  }

  /** Opens a file the agent touched, from a click on its trace row. */
  private async openWorkspaceFile(relPath: string) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || !relPath) return;

    const clean = relPath.replace(/^[./\\]+/, '').split('\\').join('/');
    if (clean.includes('..')) return;

    try {
      const doc = await vscode.workspace.openTextDocument(
        vscode.Uri.joinPath(folder.uri, ...clean.split('/')),
      );
      await vscode.window.showTextDocument(doc, {
        preview: true,
        viewColumn: vscode.ViewColumn.One,
      });
    } catch {
      void vscode.window.showWarningMessage(`தமிழ்: could not open ${clean}.`);
    }
  }

  /**
   * Builds the context for a turn, honouring what the user added or removed.
   *
   * Dismissals are respected exactly: if they took a file off the composer,
   * it is not sent — a chip that reappears silently would make the UI a lie.
   */
  private async buildContext() {
    const { context, chips } = await collectEditorContext();

    const keptChips = chips.filter((c) => !this.dismissed.has(c.label));

    if (context) {
      if (context.active && this.dismissed.has(context.active.path)) {
        delete context.active;
      }
      if (context.files) {
        context.files = context.files.filter((f) => !this.dismissed.has(f.path));
      }
      if (this.dismissed.has(context.active?.path ?? '')) delete context.active;

      // Files the user attached by hand, read fresh so unsaved edits count.
      for (const rel of this.attached) {
        if (this.dismissed.has(rel)) continue;
        if (context.files?.some((f) => f.path === rel)) continue;
        try {
          const uri = vscode.Uri.joinPath(
            vscode.workspace.workspaceFolders![0].uri,
            ...rel.split('/'),
          );
          const doc = await vscode.workspace.openTextDocument(uri);
          (context.files ??= []).push({
            path: rel,
            content: doc.getText(),
            language: doc.languageId,
          });
          keptChips.push({ label: rel, detail: 'attached' });
        } catch {
          this.attached.delete(rel);
        }
      }
    }

    return { context, chips: keptChips };
  }

  private async postContextPreview() {
    const { chips } = await this.buildContext();
    this.post({ type: 'context', chips });
  }

  /* ── networking ─────────────────────────────────────────────────────── */

  private async run(question: string, attachments?: any[]) {
    const a = client();
    if (!(await a.isUp())) {
      this.post({
        type: 'error',
        message: `தமிழ் is not running at ${a.url}. Run "தமிழ்: Start Services".`,
      });
      this.post({ type: 'end' });
      return;
    }

    const cfg = vscode.workspace.getConfiguration('tamil');
    const mode = (cfg.get<string>('mode') ?? 'auto') as any;
    const scope = cfg.get<string>('scope') ?? 'workspace';

    // Workspace scope means this workspace and nothing else. Direct workspace
    // file tools remain available even when it has not been indexed.
    const sourceIds =
      scope === 'workspace'
        ? this.workspaceSourceId
          ? [this.workspaceSourceId]
          : []
        : undefined;

    const { context, chips } = await this.buildContext();

    this.abort = new AbortController();
    this.citations.clear();
    this.post({ type: 'start', chips });

    try {
      for await (const ev of a.chatStream(question, {
        conversationId: this.conversationId,
        mode,
        sourceIds,
        signal: this.abort.signal,
        // Sent per-turn and never stored, so it always reflects the editor now.
        context,
        // Lets the agent read any file in this workspace on demand, rather than
        // being limited to whatever was attached up front.
        fileAccess: this.fileServer.access,
        // Pasted screenshots and dropped PDFs: read for this question only.
        attachments,
      } as any)) {
        this.handle(ev);
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        this.output.appendLine(`chat error: ${err?.message ?? err}`);
        this.post({ type: 'error', message: err?.message ?? String(err) });
      }
    } finally {
      this.post({ type: 'end' });
      this.abort = undefined;
    }
  }

  private handle(ev: ChatEvent) {
    if (ev.type === 'meta') {
      this.conversationId = ev.conversationId;
      return;
    }
    if (ev.type === 'citations') {
      for (const c of ev.citations) this.citations.set(c.n, c);
    }
    if (ev.type === 'done' && ev.citations?.length) {
      for (const c of ev.citations) this.citations.set(c.n, c);
    }
    this.post(ev);
  }

  /* ── citations → editor ─────────────────────────────────────────────── */

  private async openCitation(n: number) {
    const cite = this.citations.get(n);
    if (!cite) return;

    if (cite.kind === 'web' && cite.uri) {
      void vscode.env.openExternal(vscode.Uri.parse(cite.uri));
      return;
    }

    const root = workspaceRoot();
    const rel = cite.uri ?? '';

    if (root && rel && !rel.startsWith('http')) {
      const target = vscode.Uri.file(path.join(root, rel));
      try {
        const doc = await vscode.workspace.openTextDocument(target);
        const editor = await vscode.window.showTextDocument(doc, {
          preview: true,
          viewColumn: vscode.ViewColumn.One,
        });

        // Chunks carry no line numbers, but their text is exact — find the
        // first distinctive line and jump there.
        const needle = (cite.snippet ?? '')
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 20);

        if (needle) {
          const idx = doc.getText().indexOf(needle);
          if (idx >= 0) {
            const pos = doc.positionAt(idx);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(
              new vscode.Range(pos, pos),
              vscode.TextEditorRevealType.InCenter,
            );
          }
        }
        return;
      } catch {
        /* fall through to the read-only preview */
      }
    }

    const doc = await vscode.workspace.openTextDocument({
      content:
        `${cite.title}\n${'─'.repeat(Math.min(cite.title.length, 60))}\n` +
        `${cite.uri ?? ''}\n\n${cite.snippet}`,
      language: 'markdown',
    });
    void vscode.window.showTextDocument(doc, { preview: true });
  }

  private post(msg: unknown) {
    void this.view?.webview.postMessage(msg);
  }

  /* ── html ───────────────────────────────────────────────────────────── */

  private html(webview: vscode.Webview): string {
    const nonce = String(Math.random()).slice(2);
    const uri = (...p: string[]) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, ...p));

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};" />
<link rel="stylesheet" href="${uri('media', 'chat.css')}" />
<title>தமிழ்</title>
</head>
<body>
  <div id="empty" class="empty">
    <p class="empty-title">Ask about your code</p>
    <p class="empty-sub" id="emptySub">
      I can see the file you have open. Index the workspace too and I can search
      the whole project.
    </p>
    <button id="indexBtn" class="primary">Index this workspace</button>
    <div class="starters" id="starters">
      <button data-q="Explain what this file does and how it fits into the project.">Explain this file</button>
      <button data-q="Are there bugs or edge cases in the code I have open?">Find issues here</button>
      <button data-q="Where else in the codebase is this used?">Find usages</button>
    </div>
  </div>

  <div id="messages"></div>

  <div id="composer">
    <div id="chips" class="chips"></div>
    <div id="attachments" class="attachments" hidden></div>

    <div id="slash" class="menu" hidden></div>
    <div id="plusMenu" class="menu" hidden>
      <button data-act="attachMedia"><span class="mi">🖼</span> Attach image or PDF…</button>
      <button data-act="attachFile"><span class="mi">📄</span> Add a workspace file to context…</button>
      <button data-act="attachOpen"><span class="mi">🗂</span> Attach all open tabs</button>
      <button data-act="indexWorkspace"><span class="mi">📚</span> Index this workspace</button>
      <button data-act="openApp"><span class="mi">🌐</span> Open the full app</button>
    </div>

    <div class="row">
      <button id="plus" title="Add context">+</button>
      <textarea id="input" rows="1" placeholder="Ask about your code…   / for commands"></textarea>
      <button id="mic" title="Search by voice">🎤</button>
      <button id="send" title="Send (Enter)">➤</button>
      <button id="stop" title="Stop" hidden>■</button>
    </div>

    <div class="row toolbar">
      <select id="mode" title="What Tamil searches">
        <option value="auto">Auto</option>
        <option value="knowledge">Project only</option>
        <option value="web">Web only</option>
        <option value="off">No search</option>
      </select>
      <span id="badge" class="badge"></span>
      <span class="spacer"></span>
      <button id="newChatBtn" class="link">New chat</button>
    </div>
  </div>

<script nonce="${nonce}" src="${uri('media', 'chat.js')}"></script>
</body>
</html>`;
  }
}
