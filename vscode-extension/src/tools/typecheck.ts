import * as vscode from 'vscode';
import { runCmd } from './exec';

export async function runTypecheck(cmd: string, cwd?: string) {
  const r = await runCmd(cmd, { cwd });
  const chan = getChan();
  chan.appendLine('Typecheck:\n' + (r.stdout || r.stderr));
  return { ok: r.ok } as const;
}

function getChan() {
  return vscode.window.createOutputChannel('TamilCoder');
}
