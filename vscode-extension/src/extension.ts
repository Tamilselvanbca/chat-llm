import * as vscode from 'vscode';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { Tamil } from '@tamil/sdk';
import { collectFiles } from '@tamil/sdk/files';

import { ChatViewProvider } from './chatView';
import { WorkspaceFileServer } from './fileServer';
import { CommandRunner } from './commandRunner';
import { selectionContext } from './editorContext';

// Tamil Coder (patch-only loop)
import { buildContext } from './context/retrieve';
import { planPrompt, patchPrompt } from './agent/prompts';
import { callLLM } from './agent/llm';
import { applyUnifiedDiff, enforceGuardrails } from './agent/patch';
import { runTypecheck } from './tools/typecheck';
import { runTests } from './tools/testRunner';

/** Per-workspace source id, so re-indexing updates rather than duplicates. */
const SOURCE_KEY = 'tamil.sourceId';

export function client(): Tamil {
  const url = vscode.workspace.getConfiguration('tamil').get<string>('url');
  return new Tamil({ url });
}

export function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** `viewsContainers.secondarySidebar` landed in VS Code 1.94. */
function hasSecondarySidebar(): boolean {
  const m = /^(\d+)\.(\d+)/.exec(vscode.version);
  if (!m) return true; // unknown host: assume modern, fall back if the view never renders
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 1 || (major === 1 && minor >= 94);
}

export function projectName(): string {
  const root = workspaceRoot();
  return root ? path.basename(root) : 'Workspace';
}

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Tamil');
  context.subscriptions.push(output);

  // The chat lives in the secondary (right) side bar, which VS Code has
  // supported as a contribution target since 1.94. Older hosts and forks that
  // lack it fall back to the activity bar; the context key decides which of the
  // two declared containers renders, and only one ever does.
  const supportsSecondary = hasSecondarySidebar();
  await vscode.commands.executeCommand(
    'setContext',
    'tamil:noSecondarySidebar',
    !supportsSecondary,
  );
  output.appendLine(
    `VS Code ${vscode.version} — chat in ${supportsSecondary ? 'secondary side bar' : 'activity bar'}`,
  );

  // Read-only loopback door into the workspace, so the agent can open any file
  // it needs mid-answer instead of guessing from pre-sent fragments.
  const runner = new CommandRunner(output);
  context.subscriptions.push({ dispose: () => runner.dispose() });
  const fileServer = new WorkspaceFileServer(output, runner);
  try {
    await fileServer.start();
  } catch (err: any) {
    output.appendLine(
      `could not start the workspace file server: ${err?.message ?? err}`,
    );
  }
  context.subscriptions.push({ dispose: () => fileServer.dispose() });

  const provider = new ChatViewProvider(context, output, fileServer, runner);
  // Prompts appear in the chat panel; the modal is only a fallback.
  runner.setApprovalHost(provider);
  // The agent's write_file tool lands in the same reviewed diff the Apply
  // button uses, rather than a second, unreviewed way to change files.
  fileServer.setWriter((p, c) => provider.writeFromAgent(p, c));
  for (const viewId of ChatViewProvider.viewIds) {
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(viewId, provider, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
    );
  }

  /** Reveals whichever of the two views is actually mounted. */
  async function focusChat() {
    for (const viewId of ChatViewProvider.viewIds) {
      try {
        await vscode.commands.executeCommand(`${viewId}.focus`);
        return;
      } catch {
        /* the other container is the live one */
      }
    }
  }

  /* ── status bar ─────────────────────────────────────────────────────── */
  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  status.command = 'tamil.status';
  context.subscriptions.push(status);

  async function refreshStatus() {
    const a = client();
    if (await a.isUp()) {
      try {
        const s = await a.stats();
        status.text = `$(database) Tamil ${s.chunks.toLocaleString()}`;
        status.tooltip = `Tamil is running at ${a.url}\n${s.sources} sources · ${s.documents} documents · ${s.chunks} chunks`;
      } catch {
        status.text = '$(database) Tamil';
      }
    } else {
      status.text = '$(debug-disconnect) Tamil offline';
      status.tooltip = `தமிழ் is not reachable at ${a.url}. Run "தமிழ்: Start Services".`;
    }
    status.show();
  }
  refreshStatus();
  const statusTimer = setInterval(refreshStatus, 30_000);
  context.subscriptions.push({ dispose: () => clearInterval(statusTimer) });

  /* ── indexing ───────────────────────────────────────────────────────── */

  async function indexWorkspace(silent = false) {
    const root = workspaceRoot();
    if (!root) {
      vscode.window.showWarningMessage('தமிழ்: open a folder first.');
      return;
    }

    const a = client();
    if (!(await a.isUp())) {
      const pick = await vscode.window.showErrorMessage(
        `தமிழ் is not running at ${a.url}.`,
        'Start Services',
      );
      if (pick === 'Start Services') vscode.commands.executeCommand('tamil.start');
      return;
    }

    const cfg = vscode.workspace.getConfiguration('tamil');

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'தமிழ்: indexing workspace',
        cancellable: true,
      },
      async (progress, token) => {
        progress.report({ message: 'scanning files…' });

        const files = await collectFiles(root, {
          maxFiles: cfg.get<number>('maxFiles') ?? 3000,
          exclude: cfg.get<string[]>('exclude') ?? [],
        });

        if (!files.length) {
          vscode.window.showWarningMessage(
            'தமிழ்: found no indexable text files in this workspace.',
          );
          return;
        }

        output.appendLine(`indexing ${files.length} files from ${root}`);

        // Batched so a large repo streams in rather than arriving as one
        // enormous request that times out.
        const BATCH = 150;
        let sourceId = context.workspaceState.get<string>(SOURCE_KEY);
        let indexed = 0;
        let skipped = 0;

        for (let i = 0; i < files.length; i += BATCH) {
          if (token.isCancellationRequested) {
            output.appendLine('indexing cancelled');
            return;
          }
          const slice = files.slice(i, i + BATCH);
          progress.report({
            message: `embedding ${i + slice.length} / ${files.length}`,
            increment: (slice.length / files.length) * 100,
          });

          try {
            const res = await a.addFiles(
              projectName(),
              slice.map((f) => ({ path: f.path, content: f.content })),
              { sourceId, meta: { root, editor: 'vscode' } },
            );
            sourceId = res.source_id;
            indexed += res.indexed;
            skipped += res.skipped;
            for (const e of res.errors ?? []) output.appendLine(`  skipped ${e}`);
          } catch (err: any) {
            output.appendLine(`error: ${err.message}`);
            vscode.window.showErrorMessage(`தமிழ்: indexing failed — ${err.message}`);
            return;
          }
        }

        if (sourceId) await context.workspaceState.update(SOURCE_KEY, sourceId);
        provider.setWorkspaceSource(sourceId);
        refreshStatus();

        const msg = `தமிழ்: indexed ${indexed} files${skipped ? ` (${skipped} unchanged)` : ''}`;
        output.appendLine(msg);
        if (!silent) vscode.window.showInformationMessage(msg);
      },
    );
  }

  /* ── docker lifecycle ───────────────────────────────────────────────── */

  function runCompose(args: string[], label: string) {
    // The extension may be installed anywhere, so the compose project lives
    // wherever the user put it — ask once and remember.
    const dir = context.globalState.get<string>('tamil.composeDir');
    const go = (cwd: string) => {
      const term = vscode.window.createTerminal({ name: `Tamil ${label}`, cwd });
      term.sendText(`docker compose ${args.join(' ')}`);
      term.show();
    };
    if (dir) return go(dir);

    vscode.window
      .showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        title: 'Select the Tamil project folder (the one with docker-compose.yml)',
      })
      .then((picked) => {
        if (!picked?.[0]) return;
        const cwd = picked[0].fsPath;
        context.globalState.update('tamil.composeDir', cwd);
        go(cwd);
      });
  }

  /* ── commands ───────────────────────────────────────────────────────── */

  context.subscriptions.push(
    vscode.commands.registerCommand('tamil.indexWorkspace', () => indexWorkspace()),

    vscode.commands.registerCommand('tamil.newChat', () => provider.newChat()),

    vscode.commands.registerCommand('tamil.openApp', () => {
      vscode.env.openExternal(vscode.Uri.parse(client().url));
    }),

    vscode.commands.registerCommand('tamil.start', () => runCompose(['up', '-d'], 'start')),
    vscode.commands.registerCommand('tamil.stop', () => runCompose(['down'], 'stop')),

    vscode.commands.registerCommand('tamil.status', async () => {
      const a = client();
      if (!(await a.isUp())) {
        const pick = await vscode.window.showWarningMessage(
          `தமிழ் is not reachable at ${a.url}.`,
          'Start Services',
          'Open Settings',
        );
        if (pick === 'Start Services') vscode.commands.executeCommand('tamil.start');
        if (pick === 'Open Settings') {
          vscode.commands.executeCommand('workbench.action.openSettings', 'tamil.url');
        }
        return;
      }
      const s = await a.stats();
      vscode.window.showInformationMessage(
        `தமிழ்: ${s.sources} sources · ${s.documents} documents · ${s.chunks.toLocaleString()} chunks`,
      );
    }),

    vscode.commands.registerCommand('tamil.focus', focusChat),

    vscode.commands.registerCommand('tamil.askSelection', async () => {
      const sel = selectionContext();
      if (!sel) {
        vscode.window.showWarningMessage('தமிழ்: select some code first.');
        return;
      }
      const question = await vscode.window.showInputBox({
        prompt: `Ask about ${sel.where}`,
        placeHolder: 'What does this do? Where else is it used?',
      });
      if (!question) return;
      await focusChat();
      // The selection rides along as editor context automatically; naming the
      // range here keeps the transcript readable without duplicating the code.
      provider.ask(`${question}\n\n(About \`${sel.where}\`)`);
    }),

    vscode.commands.registerCommand('tamil.explainSelection', async () => {
      const sel = selectionContext();
      if (!sel) {
        vscode.window.showWarningMessage('தமிழ்: select some code first.');
        return;
      }
      await focusChat();
      provider.ask(
        `Explain the selected code in \`${sel.where}\`: what it does, why it is written ` +
          `this way, and how it fits into the rest of the project.`,
      );
    }),

    vscode.commands.registerCommand('tamil.reviewFile', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        vscode.window.showWarningMessage('தமிழ்: open a file first.');
        return;
      }
      await focusChat();
      provider.ask(
        'Review this file for bugs, edge cases and anything that will bite later. ' +
          'Be specific: name the symbol and line, say what goes wrong and when.',
      );
    }),

    // Tamil Coder commands
    vscode.commands.registerCommand('tamilCoder.planChange', async () => {
      const editor = vscode.window.activeTextEditor;
      const selection = editor?.document.getText(editor.selection) ?? '';
      const task = await vscode.window.showInputBox({ prompt: 'Describe the change precisely' });
      if (!task) return;
      const ctx = await buildContext({ selection, uri: editor?.document.uri });
      const prompt = planPrompt(task, ctx);
      const plan = await callLLM(prompt, { mode: 'plan' });
      vscode.workspace
        .openTextDocument({ content: plan, language: 'markdown' })
        .then(vscode.window.showTextDocument);
    }),

    vscode.commands.registerCommand('tamilCoder.fixTask', async () => {
      const editor = vscode.window.activeTextEditor;
      const selection = editor?.document.getText(editor.selection) ?? '';
      const task = await vscode.window.showInputBox({ prompt: 'Task (inputs/outputs, constraints)' });
      if (!task) return;
      const ctx = await buildContext({ selection, uri: editor?.document.uri });
      const prompt = patchPrompt(task, ctx);
      const diffText = await callLLM(prompt, { mode: 'patchOnly' });

      const allowNewDeps = vscode.workspace.getConfiguration().get<boolean>('tamilCoder.allowNewDeps', false);
      const guard = await enforceGuardrails(diffText, { allowNewDeps });
      if (!guard.ok) {
        vscode.window.showErrorMessage(guard.reason);
        return;
      }

      const applied = await applyUnifiedDiff(diffText);
      if (!(applied as any).ok) {
        vscode.window.showErrorMessage((applied as any).error || 'Patch failed to apply');
        return;
      }

      const cwd = workspaceRoot();
      const tcCmd = vscode.workspace.getConfiguration().get<string>('tamilCoder.typecheckCommand', 'npm run -s typecheck');
      const tc = await runTypecheck(tcCmd, cwd);
      if (!tc.ok) {
        vscode.window.showWarningMessage('Typecheck failed; reverting changes');
        await (applied as any).revert?.();
        return;
      }

      const testCmd = vscode.workspace.getConfiguration().get<string>('tamilCoder.testCommand', 'npm test --silent');
      const tests = await runTests(testCmd, cwd);
      if (!tests.ok) {
        vscode.window.showWarningMessage('Tests failed; see output');
      } else {
        vscode.window.showInformationMessage('Patch applied and tests passed');
      }
    }),

    vscode.commands.registerCommand('tamilCoder.runEval', async () => {
      const { runEvalSuite } = await import('./eval/harness.js');
      await runEvalSuite();
    }),
  );

  /* ── restore workspace source + optional auto-index ─────────────────── */
  provider.setWorkspaceSource(context.workspaceState.get<string>(SOURCE_KEY));

  if (vscode.workspace.getConfiguration('tamil').get<boolean>('indexOnStartup')) {
    indexWorkspace(true).catch(() => {});
  }
}

export function deactivate() {}
