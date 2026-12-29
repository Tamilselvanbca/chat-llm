/**
 * Tamil client — talk to a local தமிழ் instance from any Node or browser project.
 *
 *   import { Tamil } from '@tamil/sdk';
 *
 *   const tamil = new Tamil();                       // http://localhost:3002
 *   await tamil.indexFolder('./docs', { name: 'Docs' });
 *
 *   for await (const ev of tamil.chatStream('What does the policy say?')) {
 *     if (ev.type === 'delta') process.stdout.write(ev.text);
 *   }
 */

export type Mode = 'auto' | 'knowledge' | 'web' | 'off';

export type Citation = {
  n: number;
  kind: 'knowledge' | 'web';
  title: string;
  uri: string | null;
  snippet: string;
  score?: number;
  chunkId?: number;
  sourceTitle?: string;
};

export type Verification = {
  checked: number;
  supported: number;
  partial: number;
  unsupported: number;
  problems: {
    claim: string;
    cites: number[];
    verdict: 'supported' | 'partial' | 'unsupported';
    reason?: string;
  }[];
};

export type ChatEvent =
  | { type: 'meta'; conversationId: string; isNewConversation: boolean }
  | { type: 'ttft'; ms: number }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; args: any; status: 'running' | 'done'; ms?: number; results?: number }
  | { type: 'citations'; citations: Citation[] }
  | { type: 'verifying' }
  | { type: 'verification'; verification: Verification | null }
  | { type: 'title'; title: string }
  | { type: 'done'; totalMs: number; ttftMs: number | null; citations: Citation[] }
  | { type: 'error'; message: string };

/** A file sent along with a question, so the model can read what you're editing. */
export type AttachedFile = {
  path: string;
  content: string;
  language?: string;
  selection?: { start: number; end: number; text: string };
  truncated?: boolean;
};

export type EditorContext = {
  workspace?: string;
  active?: AttachedFile;
  files?: AttachedFile[];
  /** Shallow list of source files, so the model can see the project shape. */
  tree?: string[];
  diagnostics?: {
    path: string;
    line: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
    source?: string;
  }[];
  openTabs?: string[];
};

export type SearchResult = {
  chunk_id: number;
  document_id: string;
  source_id: string;
  title: string | null;
  uri: string | null;
  source_kind: string;
  source_title: string;
  context: string;
  content: string;
  expanded?: string;
  score: number;
  meta: Record<string, any>;
};

export type Source = {
  id: string;
  kind: 'file' | 'web' | 'connector' | 'manual';
  title: string;
  uri: string | null;
  status: 'pending' | 'processing' | 'ready' | 'error';
  error: string | null;
  n_documents: number;
  n_chunks: number;
  meta: Record<string, any>;
};

export type ChatResult = {
  conversationId: string;
  answer: string;
  citations: Citation[];
  verification: Verification | null;
  ttftMs: number | null;
  totalMs: number;
};

export type TamilOptions = {
  /** Base URL of the Tamil web app. Defaults to TAMIL_URL or http://localhost:3002 */
  url?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export class TamilError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'TamilError';
  }
}

export class Tamil {
  readonly url: string;
  private readonly _fetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: TamilOptions = {}) {
    const envUrl =
      typeof process !== 'undefined' ? process.env?.TAMIL_URL : undefined;
    this.url = (opts.url ?? envUrl ?? 'http://localhost:3002').replace(/\/$/, '');
    this._fetch = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 300_000;
    if (!this._fetch) {
      throw new TamilError(
        'No fetch implementation available. Use Node 18+ or pass one via options.',
      );
    }
  }

  /* ── internals ──────────────────────────────────────────────────────── */

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this._fetch(`${this.url}${path}`, {
        ...init,
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      });
      const text = await res.text();
      const data = text ? safeJson(text) : null;
      if (!res.ok) {
        const msg =
          (data as any)?.error ?? (data as any)?.detail ?? text ?? res.statusText;
        throw new TamilError(
          typeof msg === 'string' ? msg : JSON.stringify(msg),
          res.status,
        );
      }
      return data as T;
    } catch (err: any) {
      if (err instanceof TamilError) throw err;
      if (err?.name === 'AbortError') {
        throw new TamilError(`Request to ${path} timed out`);
      }
      throw new TamilError(
        `Cannot reach தமிழ் at ${this.url}. Is it running? (${err?.message ?? err})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /* ── health ─────────────────────────────────────────────────────────── */

  async isUp(): Promise<boolean> {
    try {
      await this.stats();
      return true;
    } catch {
      return false;
    }
  }

  stats(): Promise<{
    sources: number;
    documents: number;
    chunks: number;
    cached_embeddings: number;
    tokens: number;
  }> {
    return this.request('/api/stats');
  }

  /* ── retrieval ──────────────────────────────────────────────────────── */

  /** Hybrid search with no LLM generation — fast and cheap. */
  async search(
    query: string,
    opts: { topK?: number; sourceIds?: string[]; rerank?: boolean } = {},
  ): Promise<SearchResult[]> {
    const data = await this.request<{ results: SearchResult[] }>('/api/search', {
      method: 'POST',
      body: JSON.stringify({
        query,
        top_k: opts.topK,
        source_ids: opts.sourceIds,
        rerank: opts.rerank,
      }),
    });
    return data.results ?? [];
  }

  /* ── chat ───────────────────────────────────────────────────────────── */

  /** Streaming chat. Yields events as they arrive. */
  async *chatStream(
    message: string,
    opts: {
      conversationId?: string;
      mode?: Mode;
      sourceIds?: string[];
      signal?: AbortSignal;
      /**
       * Live editor state (open file, selection, diagnostics). Sent with this
       * turn only and never stored, so it always reflects the buffer as it is
       * now rather than whenever it was last indexed.
       */
      context?: EditorContext;
      /** Loopback endpoint the agent may use to read workspace files. */
      fileAccess?: { url: string; token: string };
      /**
       * Images and documents for this question only. Unlike an indexed source,
       * they are read once and never become searchable.
       */
      attachments?: (
        | { kind: 'image'; name: string; dataUrl: string; bytes?: number }
        | { kind: 'document'; name: string; text: string; chars?: number }
      )[];
    } = {},
  ): AsyncGenerator<ChatEvent> {
    const res = await this._fetch(`${this.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        conversationId: opts.conversationId,
        mode: opts.mode ?? 'auto',
        sourceIds: opts.sourceIds,
        context: opts.context,
        fileAccess: opts.fileAccess,
        attachments: opts.attachments,
      }),
      signal: opts.signal,
    }).catch((err) => {
      throw new TamilError(
        `Cannot reach தமிழ் at ${this.url}. Is it running? (${err?.message ?? err})`,
      );
    });

    if (!res.ok || !res.body) {
      throw new TamilError(await res.text().catch(() => res.statusText), res.status);
    }

    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.trim();
        if (!line.startsWith('data:')) continue;
        try {
          yield JSON.parse(line.slice(5).trim()) as ChatEvent;
        } catch {
          /* ignore partial frames */
        }
      }
    }
  }

  /** Non-streaming chat — collects the stream and returns the finished answer. */
  async chat(
    message: string,
    opts: { conversationId?: string; mode?: Mode; sourceIds?: string[] } = {},
  ): Promise<ChatResult> {
    const out: ChatResult = {
      conversationId: opts.conversationId ?? '',
      answer: '',
      citations: [],
      verification: null,
      ttftMs: null,
      totalMs: 0,
    };

    for await (const ev of this.chatStream(message, opts)) {
      switch (ev.type) {
        case 'meta':
          out.conversationId = ev.conversationId;
          break;
        case 'delta':
          out.answer += ev.text;
          break;
        case 'ttft':
          out.ttftMs = ev.ms;
          break;
        case 'citations':
          out.citations.push(...ev.citations);
          break;
        case 'verification':
          out.verification = ev.verification;
          break;
        case 'done':
          out.totalMs = ev.totalMs;
          if (ev.citations?.length) out.citations = ev.citations;
          break;
        case 'error':
          throw new TamilError(ev.message);
      }
    }
    return out;
  }

  /* ── voice ──────────────────────────────────────────────────────────── */

  /**
   * Speech to text, for voice search.
   *
   * `audio` is a Blob (browser) or Buffer/Uint8Array (Node). The filename's
   * extension decides the format, so pass a real one — Whisper dispatches on
   * it. `hint` biases spelling toward your vocabulary, which is what keeps
   * "pgvector" from coming back as "PG vector" and missing the index.
   */
  async transcribe(
    audio: Blob | Uint8Array | ArrayBuffer,
    opts: { filename?: string; language?: string; hint?: string } = {},
  ): Promise<{ text: string }> {
    const filename = opts.filename ?? 'audio.webm';
    const blob =
      audio instanceof Blob
        ? audio
        : new Blob([audio instanceof Uint8Array ? audio : new Uint8Array(audio)]);

    const form = new FormData();
    form.append('file', blob, filename);
    if (opts.language) form.append('language', opts.language);
    if (opts.hint) form.append('hint', opts.hint);

    const res = await this._fetch(`${this.url}/api/transcribe`, {
      method: 'POST',
      body: form,
    }).catch((err) => {
      throw new TamilError(
        `Cannot reach தமிழ் at ${this.url}. Is it running? (${err?.message ?? err})`,
      );
    });

    const text = await res.text();
    const data = text ? safeJson(text) : null;
    if (!res.ok) {
      throw new TamilError(
        (data as any)?.detail ?? (data as any)?.error ?? text,
        res.status,
      );
    }
    return data as { text: string };
  }

  /* ── ingestion ──────────────────────────────────────────────────────── */

  addText(title: string, text: string, meta: Record<string, any> = {}) {
    return this.request<{ source_id: string; chunks: number }>('/api/ingest/text', {
      method: 'POST',
      body: JSON.stringify({ title, text, meta }),
    });
  }

  /** Index many files under one source. `files` are path/content pairs. */
  addFiles(
    name: string,
    files: { path: string; content: string }[],
    opts: { sourceId?: string; meta?: Record<string, any> } = {},
  ) {
    return this.request<{
      source_id: string;
      indexed: number;
      skipped: number;
      failed: number;
      errors: string[];
    }>('/api/ingest/batch', {
      method: 'POST',
      body: JSON.stringify({
        name,
        files,
        source_id: opts.sourceId,
        meta: opts.meta ?? {},
      }),
    });
  }

  crawl(url: string, opts: { maxPages?: number; maxDepth?: number } = {}) {
    return this.request<{ source_id: string; status: string }>('/api/ingest/crawl', {
      method: 'POST',
      body: JSON.stringify({
        url,
        max_pages: opts.maxPages,
        max_depth: opts.maxDepth,
      }),
    });
  }

  connect(
    name: string,
    kind: 'postgres' | 'mysql' | 'rest',
    config: Record<string, any>,
  ) {
    return this.request<{ source_id: string; status: string }>(
      '/api/ingest/connector',
      { method: 'POST', body: JSON.stringify({ name, kind, config }) },
    );
  }

  /* ── sources ────────────────────────────────────────────────────────── */

  async sources(): Promise<Source[]> {
    const data = await this.request<{ sources: Source[] }>('/api/sources');
    return data.sources ?? [];
  }

  deleteSource(id: string) {
    return this.request<{ deleted: string }>(`/api/sources/${id}`, {
      method: 'DELETE',
    });
  }

  /** Waits for an async source (crawl, connector) to finish processing. */
  async waitForSource(id: string, timeoutMs = 600_000): Promise<Source> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = (await this.sources()).find((s) => s.id === id);
      if (found && found.status !== 'processing' && found.status !== 'pending') {
        return found;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new TamilError(`Source ${id} did not finish within ${timeoutMs}ms`);
  }
}

function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export default Tamil;
