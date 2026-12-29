/**
 * Editor context attached to a question.
 *
 * Retrieval alone cannot answer "why is this failing?" about the file on
 * screen: the index holds chunks of committed text, not the buffer you are
 * editing, your current selection, or the squiggles under it. Clients send
 * that state with the question, and it is injected as an ephemeral turn —
 * present for this answer, never written to conversation history, so a long
 * chat doesn't carry stale copies of files you've since changed.
 */

export type AttachedFile = {
  path: string;
  content: string;
  language?: string;
  /** 1-indexed inclusive line range the user had selected. */
  selection?: { start: number; end: number; text: string };
  /** True when `content` is only part of the file. */
  truncated?: boolean;
};

export type Diagnostic = {
  path: string;
  line: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  source?: string;
};

export type EditorContext = {
  workspace?: string;
  active?: AttachedFile;
  files?: AttachedFile[];
  /** Shallow list of source files, so the model can see the project shape. */
  tree?: string[];
  diagnostics?: Diagnostic[];
  openTabs?: string[];
};

const MAX_FILE_CHARS = 60_000;
const MAX_TOTAL_CHARS = 140_000;

function fence(file: AttachedFile): string {
  const lang = file.language ?? '';
  const head = `${file.path}${file.truncated ? ' (truncated)' : ''}`;
  return `${head}\n\`\`\`${lang}\n${file.content}\n\`\`\``;
}

export function clampFile(file: AttachedFile): AttachedFile {
  if (file.content.length <= MAX_FILE_CHARS) return file;

  // Keep the selection in view when the file is too big to send whole —
  // the middle of a 5,000-line file is useless, the part they highlighted
  // is the entire point.
  if (file.selection) {
    const lines = file.content.split('\n');
    const pad = 200;
    const start = Math.max(0, file.selection.start - 1 - pad);
    const end = Math.min(lines.length, file.selection.end + pad);
    const slice = lines.slice(start, end).join('\n');
    if (slice.length <= MAX_FILE_CHARS) {
      return { ...file, content: slice, truncated: true };
    }
  }
  return {
    ...file,
    content: file.content.slice(0, MAX_FILE_CHARS),
    truncated: true,
  };
}

/** Renders the context block the model reads. Returns null when there's nothing useful. */
export function renderContext(ctx: EditorContext): string | null {
  const parts: string[] = [];

  if (ctx.active) {
    const f = clampFile(ctx.active);
    if (f.selection?.text) {
      parts.push(
        `The user is looking at \`${f.path}\` and has selected lines ` +
          `${f.selection.start}–${f.selection.end}:\n\`\`\`${f.language ?? ''}\n` +
          `${f.selection.text}\n\`\`\`\n\nFull file for context:\n${fence(f)}`,
      );
    } else {
      parts.push(`The user's active file is:\n${fence(f)}`);
    }
  }

  for (const f of ctx.files ?? []) {
    if (f.path === ctx.active?.path) continue;
    parts.push(fence(clampFile(f)));
  }

  if (ctx.tree?.length) {
    parts.push(
      `Files in this project (${ctx.tree.length} shown):\n` +
        ctx.tree.slice(0, 200).join('\n'),
    );
  }

  if (ctx.diagnostics?.length) {
    const lines = ctx.diagnostics
      .slice(0, 40)
      .map(
        (d) =>
          `${d.severity.toUpperCase()} ${d.path}:${d.line} — ${d.message}` +
          (d.source ? ` (${d.source})` : ''),
      );
    parts.push(
      `Problems currently reported in the editor:\n${lines.join('\n')}`,
    );
  }

  if (ctx.openTabs?.length) {
    parts.push(`Other files open: ${ctx.openTabs.slice(0, 25).join(', ')}`);
  }

  if (!parts.length) return null;

  let body = parts.join('\n\n');
  if (body.length > MAX_TOTAL_CHARS) body = body.slice(0, MAX_TOTAL_CHARS) + '\n…';

  const project = ctx.workspace ?? 'the open workspace';

  return (
    `<editor_context>\n` +
    (ctx.workspace ? `Workspace: ${ctx.workspace}\n\n` : '') +
    body +
    `\n</editor_context>\n\n` +
    `This is the user's live editor state, not a search result. Use it directly — ` +
    `it needs no citation.\n\n` +
    `"This project", "the project", "here" and "my code" all mean **${project}**, ` +
    `shown above. The knowledge base may also contain entirely unrelated ` +
    `projects; never describe one of those as if it were ${project}. If the ` +
    `attached files do not answer the question, say what is missing and offer to ` +
    `index the workspace — do not substitute another repository's setup, ` +
    `commands, ports or dependencies.`
  );
}
