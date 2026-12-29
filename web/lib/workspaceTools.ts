import type { ChatCompletionTool } from 'openai/resources/chat/completions';

/**
 * Tools that reach back into the user's open workspace.
 *
 * Retrieval returns chunks, which is right for "what does the project say about
 * X" and wrong for "change this function" — you cannot safely rewrite a file
 * you have only seen fragments of. These let the model open whole files,
 * enumerate the tree and grep for usages, the same way a person would before
 * editing.
 *
 * They exist when the client offers workspace access: the VS Code extension
 * serves it over a token-protected local endpoint, and the web UI brokers
 * browser File System Access API requests.
 */

export type FileAccess = { url: string; token: string };

/**
 * The extension binds its workspace server to 127.0.0.1 — correct, because it
 * should not be reachable from the network. But this service usually runs in a
 * container, where 127.0.0.1 is the container itself, so the address the
 * extension truthfully reports is not one we can dial.
 *
 * Rather than making the extension guess how it is being hosted, try the
 * address it gave and then the host-gateway alias for the same port. Whichever
 * answers is remembered, so the fallback costs one failed connection per
 * session, not one per tool call.
 */
const reachable = new Map<string, string>();

function candidates(url: string): string[] {
  const out = [url];
  try {
    const u = new URL(url);
    if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) {
      const alias = new URL(url);
      alias.hostname = 'host.docker.internal';
      out.push(alias.toString().replace(/\/$/, ''));
    }
  } catch {
    /* a malformed URL fails on the first attempt with a clear message */
  }
  return out;
}

async function base(access: FileAccess): Promise<string> {
  const cached = reachable.get(access.url);
  if (cached) return cached;

  for (const candidate of candidates(access.url)) {
    try {
      const probe = new URL('/list', candidate);
      probe.searchParams.set('glob', 'package.json');
      const res = await fetch(probe, {
        headers: { Authorization: `Bearer ${access.token}` },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok || res.status === 401) {
        reachable.set(access.url, candidate);
        return candidate;
      }
    } catch {
      continue;
    }
  }

  // Nothing answered. Return the original so the error names the real address.
  return access.url;
}

export const WORKSPACE_TOOLS: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        "Read a file from the user's open workspace, with line numbers. Use this before changing any file, and whenever you need more than the fragments retrieval returned. Reflects unsaved editor changes. Large files come back in pages — the result says which lines you have and how to get the rest.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path relative to the workspace root, e.g. "src/agent.js".',
          },
          start_line: {
            type: 'integer',
            description: 'First line to return (1-based). Omit to start at the top.',
          },
          end_line: {
            type: 'integer',
            description: 'Last line to return, inclusive. Omit to read as far as a page allows.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        "List files in the user's workspace. Use it to learn the project's layout before answering questions about how it is structured, built or run.",
      parameters: {
        type: 'object',
        properties: {
          glob: {
            type: 'string',
            description:
              'Optional glob, e.g. "src/**/*.ts" or "**/*.json". Defaults to everything.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        "Change part of an existing file by replacing an exact snippet. PREFER THIS over write_file for any file you are modifying — it sends only the lines that change, so it is far faster and cannot truncate a large file. Read the file first and copy old_text from it exactly, including indentation. old_text must appear exactly once; include a line or two of surrounding context to make it unique.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path relative to the workspace root.',
          },
          old_text: {
            type: 'string',
            description:
              'The exact snippet to replace, copied verbatim from the file. Must match once and only once.',
          },
          new_text: {
            type: 'string',
            description: 'What replaces it. Use an empty string to delete the snippet.',
          },
          why: {
            type: 'string',
            description: 'One short line on what this change does.',
          },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        "Create a new file, or replace a small file wholesale. For modifying an EXISTING file, use edit_file instead — re-sending a large file here is slow and can be truncated mid-argument. What you send replaces the file entirely; anything omitted is deleted. The user reviews a diff and approves before anything is written.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Path relative to the workspace root, e.g. "src/planner.js". Parent folders are created as needed.',
          },
          content: {
            type: 'string',
            description:
              'The entire file after your change. Not a diff, not an excerpt — anything you leave out is deleted.',
          },
          why: {
            type: 'string',
            description: 'One short line on what this change does, shown to the user.',
          },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        "Run a shell command in the user's workspace and get its output. Use it to actually do things — install dependencies, start the app, run tests, check a version — rather than only describing the steps. The user sees the exact command and must approve it, so propose one concrete command at a time and read its output before deciding the next. Servers that keep running are left running and reported as such.",
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description:
              'One shell command, e.g. "npm install" or "npm test". Do not chain unrelated commands with && — run them separately so a failure is attributable.',
          },
          why: {
            type: 'string',
            description: 'One short line on what this is for, shown to the user.',
          },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_workspace',
      description:
        'Find where text appears across the workspace — a function name, an import, an env var. Use it to find callers and usages before changing a signature.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text to find (case-insensitive). Literal unless regex is true.',
          },
          regex: {
            type: 'boolean',
            description:
              'Treat query as a JavaScript regular expression, e.g. "function\\s+handle\\w*". Default false.',
          },
          glob: { type: 'string', description: 'Optional glob to narrow the search.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_diagnostics',
      description:
        "Get the errors and warnings the editor's language servers report — the same list as VS Code's Problems panel (type errors, undefined names, lint failures). Pass a path to check one file, or omit it for the whole workspace. Use it to find what is broken before fixing, and to confirm a multi-file change left no errors behind.",
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Optional file path relative to the workspace root.',
          },
        },
      },
    },
  },
];

export const WORKSPACE_TOOL_NAMES = new Set(
  WORKSPACE_TOOLS.map((t) => t.function.name),
);

async function call(
  access: FileAccess,
  path: string,
  params: Record<string, string>,
): Promise<any> {
  const url = new URL(path, await base(access));
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${access.token}` },
      signal: ctrl.signal,
    });
    if (!res.ok) return { error: `workspace returned ${res.status}` };
    return await res.json();
  } catch (err: any) {
    // The editor may have closed since the turn began; say so rather than
    // letting the model invent the file's contents.
    return {
      error:
        err?.name === 'AbortError'
          ? 'the editor did not respond in time'
          : `cannot reach the editor: ${err?.message ?? err}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST variant, for the one endpoint that changes something.
 *
 * The timeout is generous because the extension blocks on a human clicking
 * "Run" in a modal — a short timeout would abandon commands the user was in
 * the middle of approving.
 */
async function post(
  access: FileAccess,
  path: string,
  body: unknown,
  timeoutMs = 600_000,
): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(new URL(path, await base(access)), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) return { error: `workspace returned ${res.status}` };
    return await res.json();
  } catch (err: any) {
    return {
      error:
        err?.name === 'AbortError'
          ? 'the editor did not respond (the approval prompt may still be open)'
          : `cannot reach the editor: ${err?.message ?? err}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The outcome of a tool call: `content` is what the model reads, `detail` is
 * the one-line result the user sees in the activity trace, and `ok` colours it.
 *
 * They are produced together on purpose. A trace built by guessing from the
 * arguments can say "Read src/agent.js" for a file that did not exist; only the
 * code that saw the response knows it was 142 lines or a 404.
 */
export type ToolOutcome = {
  content: string;
  detail?: string;
  ok?: boolean;
  /** Set for file reads, so the trace row can open the file. */
  path?: string;
};

/**
 * Most characters of file text one read hands the model. The chat loop caps
 * every tool result at 60k; a file longer than that used to be cut off there
 * without a word, so the model edited a file it believed it had read in full.
 */
const READ_PAGE_CHARS = 50_000;

type Diag = {
  path: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
  code?: string;
};

function formatDiagnostics(diags: Diag[]): string {
  return diags
    .map(
      (d) =>
        `${d.path}:${d.line}:${d.column} ${d.severity}` +
        `${d.source ? ` [${d.source}${d.code ? ` ${d.code}` : ''}]` : ''} ${d.message}`,
    )
    .join('\n');
}

/** Post-write compiler feedback, phrased so the model acts on it. */
function diagnosticsNote(path: string, diags: Diag[] | undefined): string {
  if (!diags) return '';
  if (!diags.length) return `\nThe editor reports no errors or warnings in ${path}.`;
  const errors = diags.filter((d) => d.severity === 'error').length;
  return (
    `\nThe editor now reports ${errors} error(s) and ` +
    `${diags.length - errors} warning(s) in ${path}` +
    (errors ? ' — fix any you introduced before moving on' : '') +
    `:\n${formatDiagnostics(diags)}`
  );
}

function diagnosticsDetail(diags: Diag[] | undefined): string {
  if (!diags) return '';
  const errors = diags.filter((d) => d.severity === 'error').length;
  return errors ? ` · ${errors} error${errors > 1 ? 's' : ''}` : ' · no errors';
}

/** Runs a workspace tool, returning both model text and a user-facing summary. */
export async function runWorkspaceTool(
  name: string,
  args: any,
  access: FileAccess,
): Promise<ToolOutcome> {
  if (name === 'read_file') {
    const path = String(args.path ?? '');
    const data = await call(access, '/file', { path });
    if (data.error) {
      return {
        content: `Could not read ${path}: ${data.error}`,
        detail: data.error,
        ok: false,
      };
    }
    const all: string[] = String(data.content).split('\n');
    const total = all.length;
    const from = Math.max(1, Math.floor(Number(args.start_line) || 1));
    const until = Math.min(total, Math.floor(Number(args.end_line) || total));
    if (from > total) {
      return {
        content: `${path} has only ${total} lines; start_line ${from} is past the end.`,
        detail: 'past end of file',
        ok: false,
      };
    }

    // Number every line so findings and edits can point at exact locations,
    // and stop at a page boundary rather than let the result be cut mid-line.
    const width = String(until).length;
    const out: string[] = [];
    let used = 0;
    let last = from - 1;
    for (let n = from; n <= until; n++) {
      const line = `${String(n).padStart(width)}\t${all[n - 1].replace(/\r$/, '')}`;
      if (used + line.length > READ_PAGE_CHARS && out.length) break;
      out.push(line);
      used += line.length + 1;
      last = n;
    }

    const notes = [
      data.unsaved ? 'unsaved changes' : '',
      `lines ${from}-${last} of ${total}`,
      data.truncated ? 'file exceeds the 400 KB read limit; its end is missing' : '',
    ].filter(Boolean);

    return {
      content:
        `${data.path} (${notes.join('; ')})\n` +
        'Each line is prefixed with its number and a tab. The prefix is not part ' +
        'of the file — never copy it into edit_file.\n' +
        '```\n' +
        out.join('\n') +
        '\n```' +
        (last < until
          ? `\nPage limit reached: call read_file with start_line ${last + 1} to continue.`
          : ''),
      detail:
        (from > 1 || last < total ? `lines ${from}-${last} of ${total}` : `${total} lines`) +
        (data.unsaved ? ' · unsaved' : '') +
        (data.truncated ? ' · truncated' : ''),
      ok: true,
      path: data.path,
    };
  }

  if (name === 'list_files') {
    const data = await call(access, '/list', { glob: String(args.glob ?? '') });
    if (data.error) {
      return { content: `Could not list files: ${data.error}`, detail: data.error, ok: false };
    }
    if (!data.files?.length) {
      return { content: 'No files matched.', detail: 'no matches', ok: false };
    }
    return {
      content:
        `${data.files.length} file(s)${data.truncated ? ' (truncated)' : ''}:\n` +
        data.files.join('\n'),
      detail: `${data.files.length} files${data.truncated ? ' (truncated)' : ''}`,
      ok: true,
    };
  }

  if (name === 'edit_file') {
    const path = String(args.path ?? '').trim();
    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');

    if (!path) return { content: 'No path given.', detail: 'no path', ok: false };
    if (!oldText) {
      return {
        content: 'old_text is required — use write_file to create a file.',
        detail: 'no old_text',
        ok: false,
      };
    }

    const file = await call(access, '/file', { path });
    if (file.error) {
      return { content: `Could not read ${path}: ${file.error}`, detail: file.error, ok: false };
    }

    // Rewriting from a truncated read would silently delete the file's tail.
    if (file.truncated) {
      return {
        content:
          `${path} is larger than the 400 KB the editor will hand over, so it ` +
          `cannot be edited safely from here. Tell the user which change to make.`,
        detail: 'file too large to edit',
        ok: false,
      };
    }

    const current: string = file.content ?? '';

    // read_file shows lines without their \r, so on a CRLF file (most Windows
    // projects) a multi-line snippet from the model could never match. Speak
    // the file's own line ending, and write it back in the same one.
    const toEol = (t: string) =>
      current.includes('\r\n') ? t.replace(/\r?\n/g, '\r\n') : t;
    const find = toEol(oldText);
    const occurrences = current.split(find).length - 1;

    // Ambiguity here is dangerous: replacing the wrong occurrence silently
    // corrupts the file, so refuse and say how to disambiguate.
    if (occurrences === 0) {
      const numbered = oldText
        .split('\n')
        .filter((l) => l.trim())
        .every((l) => /^\s*\d+\t/.test(l));
      return {
        content:
          `That snippet does not appear in ${path}. ` +
          (numbered
            ? 'It still carries the line-number prefixes from read_file — remove them. '
            : '') +
          `Re-read the file and copy the text exactly, including indentation and line breaks.`,
        detail: 'snippet not found',
        ok: false,
      };
    }
    if (occurrences > 1) {
      return {
        content:
          `That snippet appears ${occurrences} times in ${path}. Include more ` +
          `surrounding context so it matches exactly once.`,
        detail: `${occurrences} matches — ambiguous`,
        ok: false,
      };
    }

    // A function replacer: a string one would expand "$&", "$1" etc. in the new code.
    const updated = current.replace(find, () => toEol(newText));
    const data = await post(access, '/write', { path, content: updated }, 600_000);

    if (data.error) {
      return { content: `Could not write ${path}: ${data.error}`, detail: data.error, ok: false };
    }
    if (data.declined) {
      return {
        content:
          `The user declined the change to ${path}. Do not retry it — ask what ` +
          `they want different.`,
        detail: 'declined',
        ok: false,
      };
    }

    const removed = oldText.split('\n').length;
    const added = newText ? newText.split('\n').length : 0;
    return {
      content:
        `Edited ${path}: replaced ${removed} line(s) with ${added}.` +
        diagnosticsNote(path, data.diagnostics),
      detail: `−${removed} +${added} lines` + diagnosticsDetail(data.diagnostics),
      ok: true,
      path,
    };
  }

  if (name === 'write_file') {
    const path = String(args.path ?? '').trim();
    const content = String(args.content ?? '');
    if (!path) return { content: 'No path given.', detail: 'no path', ok: false };

    const data = await post(access, '/write', { path, content }, 600_000);
    if (data.error) {
      return {
        content: `Could not write ${path}: ${data.error}`,
        detail: data.error,
        ok: false,
      };
    }
    if (data.declined) {
      return {
        content:
          `The user declined the change to ${path}. Do not try to write it again — ` +
          `ask what they want different, or explain why you proposed it.`,
        detail: 'declined',
        ok: false,
      };
    }
    return {
      content:
        `Wrote ${path} (${data.created ? 'created' : 'updated'}, ${data.lines} lines).` +
        diagnosticsNote(path, data.diagnostics),
      detail:
        (data.created ? `created · ${data.lines} lines` : data.delta) +
        diagnosticsDetail(data.diagnostics),
      ok: true,
      path,
    };
  }

  if (name === 'run_command') {
    const command = String(args.command ?? '').trim();
    if (!command) return { content: 'No command given.', detail: 'empty', ok: false };

    const data = await post(access, '/run', { command }, 600_000);
    if (data.error) {
      return {
        content: `Command not run: ${data.error}`,
        detail: data.error,
        ok: false,
      };
    }

    if (data.detached) {
      return {
        content:
          `Started \`${data.command}\` — still running.\n` +
          (data.output ? `Output so far:\n${data.output}` : ''),
        detail: 'started, still running',
        ok: true,
      };
    }

    const failed = typeof data.exitCode === 'number' && data.exitCode !== 0;
    const status =
      typeof data.exitCode === 'number'
        ? data.exitCode === 0
          ? 'exit 0 (success)'
          : `exit ${data.exitCode} (FAILED)`
        : 'finished';

    return {
      content: `\`${data.command}\` — ${status}\n\n${data.output ?? '(no output)'}`,
      detail: status,
      ok: !failed,
    };
  }

  if (name === 'grep_workspace') {
    const data = await call(access, '/grep', {
      q: String(args.query ?? ''),
      glob: String(args.glob ?? ''),
      regex: args.regex === true ? 'true' : '',
    });
    if (data.error) return { content: `Search failed: ${data.error}`, detail: data.error, ok: false };
    if (!data.hits?.length) {
      return {
        content: `No matches for "${args.query}".`,
        detail: 'no matches',
        ok: false,
      };
    }
    return {
      content:
        `${data.hits.length} match(es)${data.truncated ? ' (truncated)' : ''}:\n` +
        data.hits.map((h: any) => `${h.path}:${h.line}: ${h.text}`).join('\n'),
      detail: `${data.hits.length} matches`,
      ok: true,
    };
  }

  if (name === 'get_diagnostics') {
    const path = String(args.path ?? '').trim();
    const data = await call(access, '/diagnostics', { path });
    if (data.error) {
      return { content: `Could not get diagnostics: ${data.error}`, detail: data.error, ok: false };
    }
    const diags: Diag[] = data.diagnostics ?? [];
    const where = path || 'the workspace';
    if (!diags.length) {
      return {
        content:
          `The editor reports no errors or warnings in ${where}. Only files a ` +
          `language server has checked are covered; run the project's typecheck ` +
          `or tests for a complete answer.`,
        detail: 'no problems',
        ok: true,
      };
    }
    const errors = diags.filter((d) => d.severity === 'error').length;
    return {
      content:
        `${errors} error(s), ${diags.length - errors} warning(s) in ${where}` +
        `${data.truncated ? ' (truncated)' : ''}:\n${formatDiagnostics(diags)}`,
      detail: `${errors} errors · ${diags.length - errors} warnings`,
      ok: true,
    };
  }

  return { content: `Unknown workspace tool: ${name}`, detail: 'unknown tool', ok: false };
}
