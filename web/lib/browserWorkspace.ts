import type { BrowserWorkspaceOutcome } from './browserWorkspaceRequests';

export type BrowserWorkspaceHandle = FileSystemDirectoryHandle;

export type FileProposal = {
  path: string;
  before: string;
  after: string;
  why: string;
};

const MAX_FILE_BYTES = 400_000;
const MAX_READ_CHARS = 50_000;
const MAX_LIST = 600;
const MAX_GREP_HITS = 200;
const MAX_RESULT_CHARS = 50_000;
const SKIP_DIRS = new Set([
  '.git',
  '.next',
  '.venv',
  '__pycache__',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'release',
  'target',
  'vendor',
]);

type DirectoryEntriesHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

function safeParts(path: string): string[] {
  const parts = path.replace(/\\/g, '/').split('/');
  if (
    !path.trim() ||
    path.startsWith('/') ||
    /^[a-z]:/i.test(path) ||
    parts.some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error(`Refused unsafe workspace path: ${path}`);
  }
  return parts;
}

async function fileHandle(
  root: BrowserWorkspaceHandle,
  path: string,
): Promise<FileSystemFileHandle> {
  const parts = safeParts(path);
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(part);
  }
  return directory.getFileHandle(parts[parts.length - 1]);
}

async function readText(root: BrowserWorkspaceHandle, path: string): Promise<string> {
  assertSafeSourcePath(path);
  const file = await (await fileHandle(root, path)).getFile();
  if (file.size > MAX_FILE_BYTES) {
    throw new Error(`${path} exceeds the 400 KB safe read limit.`);
  }
  return file.text();
}

function assertSafeSourcePath(path: string) {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  const baseName = normalized.split('/').pop() ?? '';
  const secretEnv =
    /^\.env(?:\..+)?$/.test(baseName) &&
    !['.env.example', '.env.sample', '.env.template'].includes(baseName);
  const secretPath =
    normalized.split('/').some((part) =>
      ['.aws', '.ssh', '.azure', 'secrets', 'credentials'].includes(part),
    ) ||
    /(^|\/)(id_rsa|id_ed25519)(\.|$)/.test(normalized) ||
    /\.(pem|p12|pfx|key)$/.test(baseName) ||
    ['.npmrc', '.pypirc', '.netrc', 'credentials.json'].includes(baseName);
  if (secretEnv || secretPath) {
    throw new Error(`Refused access to sensitive file: ${path}`);
  }
}

async function listFiles(
  root: BrowserWorkspaceHandle,
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const isDirectory = (
    handle: FileSystemHandle,
  ): handle is FileSystemDirectoryHandle => handle.kind === 'directory';
  async function visit(directory: FileSystemDirectoryHandle, prefix: string) {
    if (files.length >= MAX_LIST) {
      truncated = true;
      return;
    }
    for await (const [name, handle] of (directory as DirectoryEntriesHandle).entries()) {
      if (isDirectory(handle)) {
        if (!SKIP_DIRS.has(name.toLowerCase())) {
          await visit(handle, prefix ? `${prefix}/${name}` : name);
        }
      } else {
        const path = prefix ? `${prefix}/${name}` : name;
        try {
          assertSafeSourcePath(path);
          files.push(path);
        } catch {
          continue;
        }
        if (files.length >= MAX_LIST) {
          truncated = true;
          return;
        }
      }
    }
  }
  await visit(root, '');
  return { files: files.sort(), truncated };
}

function matchesGlob(path: string, glob: string): boolean {
  if (!glob || glob === '**/*' || glob === '*') return true;
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        pattern += '(?:.*/)?';
      } else {
        pattern += '.*';
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
    }
  }
  return new RegExp(`^${pattern}$`).test(path);
}

async function writeText(
  root: BrowserWorkspaceHandle,
  path: string,
  content: string,
): Promise<void> {
  const parts = safeParts(path);
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(part, { create: true });
  }
  const target = await directory.getFileHandle(parts[parts.length - 1], {
    create: true,
  });
  const writable = await target.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    await writable.abort();
    throw error;
  }
}

export async function runBrowserWorkspaceTool(
  root: BrowserWorkspaceHandle,
  name: string,
  args: Record<string, any>,
  approve: (proposal: FileProposal) => Promise<boolean>,
): Promise<BrowserWorkspaceOutcome> {
  try {
    if (name === 'list_files') {
      const result = await listFiles(root);
      const matches = result.files.filter((path) =>
        matchesGlob(path, String(args.glob ?? '')),
      );
      const files: string[] = [];
      let resultTruncated = result.truncated;
      let used = 0;
      for (const path of matches) {
        if (used + path.length + 1 > MAX_RESULT_CHARS) {
          resultTruncated = true;
          break;
        }
        files.push(path);
        used += path.length + 1;
      }
      return {
        content: files.length
          ? `${files.length} file(s)${resultTruncated ? ' (list capped)' : ''}:\n${files.join('\n')}`
          : 'No files matched.',
        detail: `${files.length} files${resultTruncated ? ' · capped' : ''}`,
        ok: files.length > 0,
      };
    }

    if (name === 'read_file') {
      const path = String(args.path ?? '');
      const content = await readText(root, path);
      const lines = content.split('\n');
      const from = Math.max(1, Math.floor(Number(args.start_line) || 1));
      const until = Math.min(lines.length, Math.floor(Number(args.end_line) || lines.length));
      if (from > lines.length) {
        return {
          content: `${path} has only ${lines.length} lines; start_line ${from} is past the end.`,
          detail: 'past end of file',
          ok: false,
        };
      }

      let last = from - 1;
      const numbered: string[] = [];
      let used = 0;
      for (let line = from; line <= until; line++) {
        const row = `${String(line).padStart(String(until).length)}\t${lines[line - 1].replace(/\r$/, '')}`;
        if (used + row.length > MAX_READ_CHARS && numbered.length) break;
        numbered.push(row);
        used += row.length + 1;
        last = line;
      }
      return {
        content:
          `${path} (lines ${from}-${last} of ${lines.length})\n` +
          'Line-number prefixes are not part of the file.\n```\n' +
          numbered.join('\n') +
          '\n```' +
          (last < until ? `\nPage limit reached; read again from line ${last + 1}.` : ''),
        detail: `${from > 1 || last < lines.length ? `lines ${from}-${last} of ${lines.length}` : `${lines.length} lines`}`,
        ok: true,
        path,
      };
    }

    if (name === 'grep_workspace') {
      const query = String(args.query ?? '');
      if (!query) return { content: 'Search query is required.', detail: 'empty query', ok: false };
      if (args.regex === true) {
        return {
          content: 'Regex search is unavailable in browser workspaces. Retry with a literal search phrase.',
          detail: 'regex unavailable',
          ok: false,
        };
      }
      if (query.length > 500) {
        return { content: 'Search query is too long (maximum 500 characters).', detail: 'query too long', ok: false };
      }
      let pattern: RegExp;
      try {
        pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      } catch (error) {
        return { content: `Invalid search phrase: ${String(error)}`, detail: 'invalid search', ok: false };
      }
      const paths = (await listFiles(root)).files.filter((path) =>
        matchesGlob(path, String(args.glob ?? '')),
      );
      const hits: string[] = [];
      for (const path of paths) {
        try {
          const text = await readText(root, path);
          text.split('\n').some((line, index) => {
            const hit = `${path}:${index + 1}: ${line.slice(0, 500)}`;
            if (pattern.test(line) && hits.join('\n').length + hit.length < MAX_RESULT_CHARS) {
              hits.push(hit);
            }
            return hits.length >= MAX_GREP_HITS;
          });
        } catch {
          continue;
        }
        if (hits.length >= MAX_GREP_HITS) break;
      }
      return {
        content: hits.length ? `${hits.length} match(es):\n${hits.join('\n')}` : `No matches for "${query}".`,
        detail: `${hits.length} matches`,
        ok: hits.length > 0,
      };
    }

    if (name === 'edit_file' || name === 'write_file') {
      const path = String(args.path ?? '').trim();
      if (!path) return { content: 'No path given.', detail: 'no path', ok: false };
      const before = await readText(root, path).catch((error) => {
        if (error instanceof DOMException && error.name === 'NotFoundError') return null;
        throw error;
      });
      let after: string;
      if (name === 'edit_file') {
        const oldText = String(args.old_text ?? '');
        if (!oldText) return { content: 'old_text is required.', detail: 'no old_text', ok: false };
        if (before === null) return { content: `Could not read ${path}.`, detail: 'file not found', ok: false };
        const find = before.includes('\r\n') ? oldText.replace(/\r?\n/g, '\r\n') : oldText;
        const occurrences = before.split(find).length - 1;
        if (occurrences !== 1) {
          return {
            content: occurrences
              ? `The snippet appears ${occurrences} times in ${path}; include more surrounding context.`
              : `The snippet does not appear in ${path}; re-read and copy it exactly.`,
            detail: occurrences ? 'ambiguous snippet' : 'snippet not found',
            ok: false,
          };
        }
        const replacement = String(args.new_text ?? '');
        after = before.replace(find, () =>
          before.includes('\r\n') ? replacement.replace(/\r?\n/g, '\r\n') : replacement,
        );
      } else {
        after = String(args.content ?? '');
      }
      if (new TextEncoder().encode(after).length > MAX_FILE_BYTES) {
        return { content: `Proposed file ${path} exceeds the 400 KB write limit.`, detail: 'file too large', ok: false };
      }
      const approved = await approve({
        path,
        before: before ?? '',
        after,
        why: String(args.why ?? 'Review proposed file change'),
      });
      if (!approved) {
        return {
          content: `The user declined the change to ${path}. Do not retry it; ask what they want changed.`,
          detail: 'declined',
          ok: false,
          path,
        };
      }
      const current = await readText(root, path).catch((error) => {
        if (error instanceof DOMException && error.name === 'NotFoundError') return null;
        throw error;
      });
      if (current !== before) {
        return {
          content: `${path} changed after the review opened. Re-read it and create a fresh proposal; nothing was written.`,
          detail: 'file changed during review',
          ok: false,
          path,
        };
      }
      await writeText(root, path, after);
      return {
        content: `${before === null ? 'Created' : 'Updated'} ${path} (${after.split('\n').length} lines).`,
        detail: `${before === null ? 'created' : 'applied'} · ${after.split('\n').length} lines`,
        ok: true,
        path,
      };
    }

    return {
      content: `${name} is unavailable in browser workspaces. Use the VS Code extension for editor diagnostics and approved shell commands.`,
      detail: 'unavailable in browser',
      ok: false,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { content: `Workspace operation failed: ${detail}`, detail, ok: false };
  }
}
