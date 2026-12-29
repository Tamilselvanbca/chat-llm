import * as vscode from 'vscode';

/**
 * Runs commands in the user's workspace.
 *
 * "Run this project" should start the project, not describe how. That means
 * executing shell commands on the user's machine, so how much it may do without
 * asking is a setting the user owns, not a decision taken for them:
 *
 *   tamil.commandApproval = "always"   approve every command
 *                           "session"  approve once, then run freely until the
 *                                      window is closed (default)
 *                           "never"    never ask
 *
 * Whatever the mode, two things hold:
 *   - it runs in a visible terminal the user can watch, interrupt and scroll;
 *   - the destructive denylist still applies unless explicitly switched off.
 *     That list exists to catch a confused model, not to restrain the user —
 *     anyone who can type in the chat box can already open a terminal.
 */

const OUTPUT_LIMIT = 20_000;

/** Shapes that are refused unless tamil.blockDestructive is turned off. */
const DENY = [
  /\brm\s+(-[a-zA-Z]*\s+)*-?[rRf]/,
  /\brmdir\s+\/s/i,
  /\bdel\s+\/[sqf]/i,
  /\bRemove-Item\b.*-Recurse.*-Force.*[A-Za-z]:\\?\s*$/i,
  /\bformat\s+[a-z]:/i,
  /\bmkfs\b/,
  /\bdd\s+if=/,
  /:\(\)\s*\{.*\}\s*;/,
  /\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|push\s+.*--force)/,
  />\s*\/dev\/sd[a-z]/,
  /\bcurl\b[^|]*\|\s*(ba)?sh/,
  /\bwget\b[^|]*\|\s*(ba)?sh/,
  /\biwr\b.*\|\s*iex\b/i,
  /\bInvoke-Expression\b.*\bInvoke-WebRequest\b/i,
  /\bchmod\s+-R\s+777\s+\//,
  /\bnpm\s+publish\b/,
  /\b(aws|az|gcloud)\s+.*\b(delete|destroy|rm)\b/,
];

/** Commands that start a server and never exit on their own. */
const LONG_RUNNING =
  /\b(dev|start|serve|watch|runserver|nodemon|vite|uvicorn|gunicorn|tsc\s+--watch)\b|\bnext\s+dev\b|\bflask\s+run\b|\bdocker\s+compose\s+up(?!\s+-d)\b/;

/** Commands that are slow but do finish — they need a longer leash. */
const SLOW =
  /\b(install|ci|build|test|compile|bundle|publish|migrate|pull|clone|fetch|restore)\b/;

export type RunResult = {
  ok: boolean;
  command: string;
  output?: string;
  exitCode?: number;
  detached?: boolean;
  error?: string;
};

export type Approval = 'allow' | 'always' | 'deny';

/**
 * Something that can ask the user for permission.
 *
 * The chat panel implements this so the prompt appears inline in the
 * conversation, where the user is already looking, instead of a modal dialog
 * that covers the editor and interrupts whatever they were reading. The modal
 * remains the fallback for when the panel isn't open.
 */
export interface ApprovalHost {
  requestApproval(command: string, cwd: string): Promise<Approval> | null;
}

export class CommandRunner {
  private terminal?: vscode.Terminal;
  /** Set once the user picks "Allow for this session". */
  private sessionApproved = false;

  /** Set by the chat panel once it exists, so prompts can appear inline. */
  private approvalHost?: ApprovalHost;

  constructor(private readonly output: vscode.OutputChannel) {}

  setApprovalHost(host: ApprovalHost) {
    this.approvalHost = host;
  }

  dispose() {
    this.terminal?.dispose();
    this.terminal = undefined;
  }

  private cwd(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private cfg<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration('tamil').get<T>(key, fallback);
  }

  private getTerminal(): vscode.Terminal {
    if (!this.terminal || this.terminal.exitStatus !== undefined) {
      // An explicit shell beats the editor default, so behaviour does not
      // change with whatever profile the user last selected.
      const configured = this.cfg<string>('shell', '').trim();
      const shellPath =
        configured ||
        (process.platform === 'win32'
          ? (process.env.ComSpec?.toLowerCase().includes('powershell')
              ? process.env.ComSpec
              : 'powershell.exe')
          : undefined);

      this.terminal = vscode.window.createTerminal({
        name: 'தமிழ்',
        cwd: this.cwd(),
        shellPath,
        iconPath: new vscode.ThemeIcon('search'),
      });
    }
    return this.terminal;
  }

  /** Returns null when approved, or a reason string when refused. */
  private async approve(cmd: string, cwd: string): Promise<string | null> {
    const mode = this.cfg<string>('commandApproval', 'session');

    if (mode === 'never') return null;
    if (this.sessionApproved) return null;

    // Prefer the inline prompt in the chat panel; it appears where the user is
    // already reading. Falls through to a modal when the panel isn't open.
    const inline = this.approvalHost?.requestApproval(cmd, cwd);
    if (inline) {
      const choice = await inline;
      if (choice === 'always') {
        this.sessionApproved = true;
        return null;
      }
      return choice === 'allow' ? null : 'the user declined to run this command';
    }

    const choice = await vscode.window.showWarningMessage(
      `Run this command?\n\n${cmd}`,
      { modal: true, detail: `Working directory: ${cwd}` },
      'Run',
      'Allow for this session',
    );

    if (choice === 'Allow for this session') {
      this.sessionApproved = true;
      return null;
    }
    if (choice === 'Run') return null;
    return 'the user declined to run this command';
  }

  async run(command: string, timeoutMs?: number): Promise<RunResult> {
    const cmd = (command ?? '').trim();
    if (!cmd) return { ok: false, command, error: 'empty command' };

    const cwd = this.cwd();
    if (!cwd) return { ok: false, command: cmd, error: 'no folder is open' };

    if (!this.cfg<boolean>('allowCommands', true)) {
      return {
        ok: false,
        command: cmd,
        error: 'command execution is disabled (tamil.allowCommands)',
      };
    }

    if (this.cfg<boolean>('blockDestructive', true)) {
      const blocked = DENY.find((re) => re.test(cmd));
      if (blocked) {
        this.output.appendLine(`refused destructive command: ${cmd}`);
        return {
          ok: false,
          command: cmd,
          error:
            'refused: this matches a destructive pattern and will not be run. ' +
            'Tell the user what you wanted to do and let them run it themselves.',
        };
      }
    }

    const refusal = await this.approve(cmd, cwd);
    if (refusal) return { ok: false, command: cmd, error: refusal };

    const terminal = this.getTerminal();
    terminal.show(true);
    this.output.appendLine(`> ${cmd}`);

    const detached = LONG_RUNNING.test(cmd);
    const budget =
      timeoutMs ??
      this.cfg<number>('commandTimeout', 300) * 1000 * (SLOW.test(cmd) ? 2 : 1);

    const shell = (terminal as any).shellIntegration;
    if (!shell?.executeCommand) {
      // No shell integration: still run it, but say plainly that the output
      // cannot be read back rather than pretending it succeeded.
      terminal.sendText(cmd, true);
      return {
        ok: true,
        command: cmd,
        detached: true,
        output:
          'Started in the terminal. This shell does not report output back, so ' +
          'ask the user what it printed if you need to know.',
      };
    }

    try {
      const execution = shell.executeCommand(cmd);

      if (detached) {
        // A dev server never exits; waiting on it would only time out. Give it
        // a moment to fail fast (bad script, port in use) and report that.
        const early = await this.readFor(execution, 6000);
        return {
          ok: true,
          command: cmd,
          detached: true,
          output: early.trim() || 'Started. It is still running in the தமிழ் terminal.',
        };
      }

      const text = await Promise.race([
        this.readAll(execution),
        new Promise<string>((r) => setTimeout(() => r('__TIMEOUT__'), budget)),
      ]);

      if (text === '__TIMEOUT__') {
        return {
          ok: true,
          command: cmd,
          detached: true,
          output:
            `Still running after ${Math.round(budget / 1000)}s — left in the தமிழ் terminal. ` +
            `Raise tamil.commandTimeout if this command legitimately takes longer.`,
        };
      }

      const exitCode = (execution as any).exitCode;
      return {
        ok: true,
        command: cmd,
        exitCode: typeof exitCode === 'number' ? exitCode : undefined,
        output: text.slice(0, OUTPUT_LIMIT) || '(no output)',
      };
    } catch (err: any) {
      return { ok: false, command: cmd, error: String(err?.message ?? err) };
    }
  }

  private async readAll(execution: any): Promise<string> {
    let out = '';
    for await (const chunk of execution.read()) out += chunk;
    return stripAnsi(out);
  }

  /** Reads whatever arrives within a window, then returns. */
  private async readFor(execution: any, ms: number): Promise<string> {
    let out = '';
    const done = (async () => {
      for await (const chunk of execution.read()) out += chunk;
    })();
    await Promise.race([done, new Promise((r) => setTimeout(r, ms))]);
    return stripAnsi(out).slice(0, 4000);
  }
}

function stripAnsi(s: string): string {
  // Terminal output is full of escape sequences that waste tokens and read as
  // program output to a model that has never seen a terminal.
  return s
    .replace(/\][^]*(|\\)/g, '')
    .replace(/\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\r/g, '');
}
