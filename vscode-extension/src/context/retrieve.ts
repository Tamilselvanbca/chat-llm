import * as vscode from 'vscode';
import { indexWorkspace } from './indexer';

export async function buildContext(opts: { selection?: string; uri?: vscode.Uri }) {
  const idx = await indexWorkspace();
  return {
    selection: opts.selection ?? '',
    currentFile: opts.uri?.fsPath,
    files: idx.files
      .map((f) => ({ path: f.uri.fsPath, content: f.text }))
      .slice(0, 20),
  };
}
