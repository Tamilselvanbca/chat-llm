'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Database,
  FileText,
  Globe,
  Loader2,
  Plug,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { Source, Stats } from '@/lib/types';

type Tab = 'sources' | 'upload' | 'crawl' | 'connector';

const KIND_ICON = {
  file: FileText,
  web: Globe,
  connector: Plug,
  manual: Database,
} as const;

export function SourcesPanel({
  open,
  onClose,
  selected,
  setSelected,
}: {
  open: boolean;
  onClose: () => void;
  selected: string[];
  setSelected: (ids: string[]) => void;
}) {
  const [tab, setTab] = useState<Tab>('sources');
  const [sources, setSources] = useState<Source[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [s, st] = await Promise.all([
        fetch('/api/sources').then((r) => r.json()),
        fetch('/api/stats').then((r) => r.json()),
      ]);
      setSources(s.sources ?? []);
      setStats(st?.error ? null : st);
    } catch {
      /* panel is non-critical; leave the last good state on screen */
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    refresh();
    // Uploads, crawls and connector runs all finish asynchronously, so keep
    // refreshing while the panel is open and let the UI settle on its own.
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [open, refresh]);

  const flash = (ok: boolean, text: string) => {
    setToast({ ok, text });
    setTimeout(() => setToast(null), 4000);
  };

  const remove = async (id: string) => {
    if (!confirm('Delete this source and everything indexed from it?')) return;
    await fetch(`/api/sources/${id}`, { method: 'DELETE' });
    setSelected(selected.filter((s) => s !== id));
    refresh();
  };

  const toggle = (id: string) =>
    setSelected(
      selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id],
    );

  if (!open) return null;

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="fixed right-0 top-0 z-50 flex h-full w-full max-w-md flex-col border-l border-border bg-bg shadow-2xl">
        <header className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Database size={16} className="text-accent" />
          <h2 className="flex-1 text-sm font-semibold">Knowledge base</h2>
          <button
            onClick={onClose}
            className="rounded-md p-1.5 text-muted transition hover:bg-surface hover:text-fg"
          >
            <X size={16} />
          </button>
        </header>

        {stats && (
          <div className="grid grid-cols-3 gap-px border-b border-border bg-border text-center">
            {[
              ['Sources', stats.sources],
              ['Documents', stats.documents],
              ['Chunks', stats.chunks],
            ].map(([label, value]) => (
              <div key={label as string} className="bg-bg px-2 py-2.5">
                <div className="text-lg font-semibold tabular-nums">
                  {Number(value).toLocaleString()}
                </div>
                <div className="text-[10px] uppercase tracking-wide text-muted">
                  {label as string}
                </div>
              </div>
            ))}
          </div>
        )}

        <nav className="flex border-b border-border px-2">
          {(['sources', 'upload', 'crawl', 'connector'] as Tab[]).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`relative px-3 py-2.5 text-xs capitalize transition ${
                tab === t ? 'text-fg' : 'text-muted hover:text-fg'
              }`}
            >
              {t}
              {tab === t && (
                <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" />
              )}
            </button>
          ))}
        </nav>

        <div className="flex-1 overflow-y-auto p-4">
          {tab === 'sources' && (
            <SourceList
              sources={sources}
              selected={selected}
              onToggle={toggle}
              onRemove={remove}
              onClearFilter={() => setSelected([])}
            />
          )}
          {tab === 'upload' && (
            <UploadTab
              onDone={(msg, ok) => {
                flash(ok, msg);
                refresh();
                if (ok) setTab('sources');
              }}
              loading={loading}
              setLoading={setLoading}
            />
          )}
          {tab === 'crawl' && (
            <CrawlTab
              onDone={(msg, ok) => {
                flash(ok, msg);
                refresh();
                if (ok) setTab('sources');
              }}
            />
          )}
          {tab === 'connector' && (
            <ConnectorTab
              onDone={(msg, ok) => {
                flash(ok, msg);
                refresh();
                if (ok) setTab('sources');
              }}
            />
          )}
        </div>

        {toast && (
          <div
            className={`m-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
              toast.ok
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                : 'border-red-500/30 bg-red-500/10 text-red-400'
            }`}
          >
            {toast.ok ? (
              <CheckCircle2 size={14} className="mt-px shrink-0" />
            ) : (
              <AlertCircle size={14} className="mt-px shrink-0" />
            )}
            <span>{toast.text}</span>
          </div>
        )}
      </div>
    </>
  );
}

/* ── Tabs ──────────────────────────────────────────────────────────────── */

function SourceList({
  sources,
  selected,
  onToggle,
  onRemove,
  onClearFilter,
}: {
  sources: Source[];
  selected: string[];
  onToggle: (id: string) => void;
  onRemove: (id: string) => void;
  onClearFilter: () => void;
}) {
  if (!sources.length) {
    return (
      <div className="py-12 text-center">
        <Database size={28} className="mx-auto mb-3 text-muted opacity-40" />
        <p className="text-sm text-muted">Nothing indexed yet.</p>
        <p className="mt-1 text-xs text-muted">
          Upload a document, crawl a site, or connect a database.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {selected.length > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-xs text-accent">
          <span className="flex-1">
            Searching only {selected.length} selected source
            {selected.length > 1 ? 's' : ''}
          </span>
          <button onClick={onClearFilter} className="underline">
            Clear
          </button>
        </div>
      )}

      {sources.map((s) => {
        const Icon = KIND_ICON[s.kind] ?? Database;
        const active = selected.includes(s.id);
        return (
          <div
            key={s.id}
            className={`group flex items-start gap-2.5 rounded-lg border p-2.5 transition ${
              active ? 'border-accent/50 bg-accent/5' : 'border-border bg-surface'
            }`}
          >
            <button
              onClick={() => onToggle(s.id)}
              className="mt-0.5 shrink-0"
              title={active ? 'Remove from filter' : 'Search only this source'}
            >
              <Icon size={15} className={active ? 'text-accent' : 'text-muted'} />
            </button>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-medium">{s.title}</span>
                {s.status === 'processing' && (
                  <Loader2 size={11} className="shrink-0 animate-spin text-accent" />
                )}
                {s.status === 'error' && (
                  <AlertCircle size={11} className="shrink-0 text-red-400" />
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-muted">
                {s.status === 'error' ? (
                  <span className="text-red-400">{s.error ?? 'failed'}</span>
                ) : (
                  <>
                    {s.n_documents.toLocaleString()} docs ·{' '}
                    {s.n_chunks.toLocaleString()} chunks
                  </>
                )}
              </div>
            </div>

            <button
              onClick={() => onRemove(s.id)}
              className="shrink-0 rounded p-1 text-muted opacity-0 transition hover:text-red-400 group-hover:opacity-100"
            >
              <Trash2 size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function UploadTab({
  onDone,
  loading,
  setLoading,
}: {
  onDone: (msg: string, ok: boolean) => void;
  loading: boolean;
  setLoading: (v: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const upload = async (files: FileList) => {
    setLoading(true);
    let ok = 0;
    const failures: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setProgress(`Indexing ${f.name} (${i + 1}/${files.length})…`);
      const fd = new FormData();
      fd.append('file', f);
      try {
        const res = await fetch('/api/ingest/upload', { method: 'POST', body: fd });
        const data = await res.json();
        if (!res.ok) failures.push(`${f.name}: ${data.detail ?? data.error ?? res.status}`);
        else ok++;
      } catch (e: any) {
        failures.push(`${f.name}: ${e.message}`);
      }
    }

    setProgress(null);
    setLoading(false);
    onDone(
      failures.length
        ? `${ok} indexed, ${failures.length} failed — ${failures[0]}`
        : `Indexed ${ok} file${ok > 1 ? 's' : ''}.`,
      failures.length === 0,
    );
  };

  return (
    <div>
      <button
        onClick={() => ref.current?.click()}
        disabled={loading}
        className="flex w-full flex-col items-center gap-2 rounded-xl border-2 border-dashed border-border px-4 py-10 text-center transition hover:border-accent/50 disabled:opacity-50"
      >
        {loading ? (
          <Loader2 size={24} className="animate-spin text-accent" />
        ) : (
          <Upload size={24} className="text-muted" />
        )}
        <span className="text-sm font-medium">
          {progress ?? 'Choose files to index'}
        </span>
        <span className="text-xs text-muted">
          PDF, DOCX, PPTX, XLSX, CSV, MD, TXT, HTML, code
        </span>
      </button>
      <input
        ref={ref}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) upload(e.target.files);
          e.target.value = '';
        }}
      />
      <p className="mt-3 text-[11px] leading-relaxed text-muted">
        Files are parsed, split on document structure, embedded, and stored in
        Postgres with a vector and a full-text index. Identical text is never
        embedded twice.
      </p>
    </div>
  );
}

function CrawlTab({ onDone }: { onDone: (msg: string, ok: boolean) => void }) {
  const [url, setUrl] = useState('');
  const [maxPages, setMaxPages] = useState(50);
  const [depth, setDepth] = useState(2);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    if (!url.trim()) return;
    setBusy(true);
    try {
      const res = await fetch('/api/ingest/crawl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim(), max_pages: maxPages, max_depth: depth }),
      });
      const data = await res.json();
      onDone(
        res.ok
          ? 'Crawl started — pages will appear as they are indexed.'
          : data.detail ?? data.error ?? 'Crawl failed to start.',
        res.ok,
      );
      if (res.ok) setUrl('');
    } catch (e: any) {
      onDone(e.message, false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Field label="Start URL">
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://docs.example.com"
          className="input"
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Max pages">
          <input
            type="number"
            value={maxPages}
            min={1}
            max={2000}
            onChange={(e) => setMaxPages(Number(e.target.value))}
            className="input"
          />
        </Field>
        <Field label="Max depth">
          <input
            type="number"
            value={depth}
            min={0}
            max={6}
            onChange={(e) => setDepth(Number(e.target.value))}
            className="input"
          />
        </Field>
      </div>
      <button onClick={start} disabled={busy || !url.trim()} className="btn-primary">
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Globe size={14} />}
        Start crawl
      </button>
      <p className="text-[11px] leading-relaxed text-muted">
        Same-origin only, robots.txt respected. If the site publishes a
        sitemap.xml it is used instead of link-following, which is both faster
        and more complete.
      </p>
    </div>
  );
}

const PRESETS: Record<string, any> = {
  postgres: {
    dsn: 'postgresql://user:password@host:5432/dbname',
    query: 'SELECT id, title, body, updated_at FROM articles',
    id_field: 'id',
    title_field: 'title',
    text_fields: ['body'],
  },
  mysql: {
    host: 'host',
    port: 3306,
    user: 'user',
    password: 'password',
    database: 'dbname',
    query: 'SELECT id, title, body FROM articles',
    id_field: 'id',
    title_field: 'title',
  },
  rest: {
    url: 'https://api.example.com/v1/articles',
    headers: { Authorization: 'Bearer TOKEN' },
    json_path: 'data.items',
    page_param: 'page',
    size_param: 'per_page',
    page_size: 100,
    id_field: 'id',
    title_field: 'title',
    text_fields: ['content'],
  },
};

function ConnectorTab({ onDone }: { onDone: (msg: string, ok: boolean) => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'postgres' | 'mysql' | 'rest'>('postgres');
  const [config, setConfig] = useState(JSON.stringify(PRESETS.postgres, null, 2));
  const [busy, setBusy] = useState(false);

  const pick = (k: 'postgres' | 'mysql' | 'rest') => {
    setKind(k);
    setConfig(JSON.stringify(PRESETS[k], null, 2));
  };

  const run = async () => {
    let parsed: any;
    try {
      parsed = JSON.parse(config);
    } catch (e: any) {
      onDone(`Config is not valid JSON: ${e.message}`, false);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/ingest/connector', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name || `${kind} source`, kind, config: parsed }),
      });
      const data = await res.json();
      onDone(
        res.ok ? 'Connector running — rows will appear as they index.' : data.detail ?? data.error,
        res.ok,
      );
    } catch (e: any) {
      onDone(e.message, false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Field label="Name">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Support tickets"
          className="input"
        />
      </Field>

      <Field label="Type">
        <div className="flex gap-1">
          {(['postgres', 'mysql', 'rest'] as const).map((k) => (
            <button
              key={k}
              onClick={() => pick(k)}
              className={`flex-1 rounded-lg border px-2 py-1.5 text-xs capitalize transition ${
                kind === k
                  ? 'border-accent/50 bg-accent/10 text-accent'
                  : 'border-border text-muted hover:text-fg'
              }`}
            >
              {k}
            </button>
          ))}
        </div>
      </Field>

      <Field label="Config">
        <textarea
          value={config}
          onChange={(e) => setConfig(e.target.value)}
          rows={14}
          spellCheck={false}
          className="input font-mono text-[11px] leading-relaxed"
        />
      </Field>

      <button onClick={run} disabled={busy} className="btn-primary">
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />}
        Connect and index
      </button>
      <p className="text-[11px] leading-relaxed text-muted">
        Each row becomes a document. Set <code className="text-fg/70">group_rows</code>{' '}
        to batch small records together — short rows embed poorly on their own.
      </p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-muted">
        {label}
      </span>
      {children}
    </label>
  );
}
