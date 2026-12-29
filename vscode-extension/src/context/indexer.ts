import * as vscode from 'vscode';

export type IndexedFile = { uri: vscode.Uri; text: string };

export async function indexWorkspace(maxFiles = 12) {
  // Start with real open documents to be project-aware without extra IO.
  const openDocs = vscode.workspace.textDocuments.filter(
    (d) => !d.isUntitled && d.uri.scheme === 'file',
  );
  const candidates: IndexedFile[] = openDocs
    .slice(0, maxFiles)
    .map((d) => ({ uri: d.uri, text: d.getText() }));

  // Pull in a few key config files if present (package.json, tsconfig*…)
  const configs = await vscode.workspace.findFiles(
    '{package.json,tsconfig*.json,pyproject.toml}',
    '/node_modules/',
    5,
  );
  const configTexts = await Promise.all(
    configs.map(async (uri) => ({
      uri,
      text: (await vscode.workspace.openTextDocument(uri)).getText(),
    })),
  );

  return { files: [...candidates, ...configTexts] };
}
