import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCmd } from '../tools/exec';

export type GuardrailsResult = { ok: true } | { ok: false; reason: string };

/**
 * Applies a unified diff by delegating to `git apply` for correctness.
 * Returns a revert() that calls `git apply -R` on the same patch.
 */
export async function applyUnifiedDiff(diffText: string) {
  try {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!cwd) return { ok: false as const, error: 'no folder is open' };

    const body = extractDiffBody(diffText);
    if (!/\bdiff --git\s+/m.test(body)) {
      return { ok: false as const, error: 'no diff content found' };
    }

    const tmp = path.join(os.tmpdir(), `tamil_patch_${Date.now()}_${Math.random().toString(16).slice(2)}.patch`);
    fs.writeFileSync(tmp, body, 'utf8');

    const res = await runCmd(`git apply --reject --whitespace=nowarn "${tmp}"`, { cwd });
    if (!res.ok) {
      return { ok: false as const, error: res.stderr || res.stdout || 'git apply failed' };
    }

    const reverted = async () => {
      await runCmd(`git apply -R "${tmp}"`, { cwd });
    };
    return { ok: true as const, revert: reverted };
  } catch (e: any) {
    return { ok: false as const, error: e?.message || String(e) };
  }
}

export function enforceGuardrails(diffText: string, opts: { allowNewDeps: boolean }): GuardrailsResult {
  if (!diffText.includes('*** PATCH') || !diffText.includes('*** END')) return { ok: false, reason: 'No patch markers' };

  if (!opts.allowNewDeps && /\bpackage.json\b[\s\S]*?\"dependencies\"\s*:/m.test(diffText)) {
    return { ok: false, reason: 'New dependencies not allowed' };
  }

  const changedFiles = (diffText.match(/^diff --git .*$/gm) || []).length;
  if (changedFiles > 6) return { ok: false, reason: 'Too many files changed' };

  return { ok: true } as const;
}

function extractDiffBody(text: string): string {
  const start = text.indexOf('*** PATCH');
  const end = text.lastIndexOf('*** END');
  if (start >= 0 && end > start) {
    return text.slice(start + '*** PATCH'.length, end).trim();
  }
  return text.trim();
}
