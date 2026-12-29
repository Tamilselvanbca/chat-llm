'use client';

import { useEffect, useState } from 'react';
import { ExternalLink, FileText, Globe, Loader2, X } from 'lucide-react';
import type { Citation } from '@/lib/types';

/**
 * Opens the passage behind a citation. For knowledge-base hits we re-fetch the
 * chunk with its neighbours, so the user sees the quote in its surrounding
 * context rather than the cropped snippet the model was given.
 */
export function CitationDrawer({
  citation,
  onClose,
}: {
  citation: Citation | null;
  onClose: () => void;
}) {
  const [full, setFull] = useState<{
    content: string;
    neighbours: { id: number; ord: number; content: string }[];
  } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setFull(null);
    if (!citation?.chunkId) return;
    setLoading(true);
    fetch(`/api/chunk/${citation.chunkId}`)
      .then((r) => r.json())
      .then((d) => {
        if (d?.chunk) {
          setFull({ content: d.chunk.content, neighbours: d.neighbours ?? [] });
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [citation?.chunkId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!citation) return null;

  const isWeb = citation.kind === 'web';

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed right-0 top-0 z-50 flex h-full w-full max-w-lg flex-col border-l border-border bg-bg shadow-2xl">
        <header className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="citation-chip mt-1 shrink-0">{citation.n}</span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold">{citation.title}</h3>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
              {isWeb ? <Globe size={11} /> : <FileText size={11} />}
              <span className="truncate">
                {citation.uri ?? citation.sourceTitle ?? 'Indexed document'}
              </span>
              {typeof citation.score === 'number' && (
                <span className="ml-auto shrink-0 tabular-nums">
                  relevance {citation.score.toFixed(2)}
                </span>
              )}
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-1.5 text-muted transition hover:bg-surface hover:text-fg"
          >
            <X size={16} />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-4">
          {loading && (
            <div className="flex items-center gap-2 text-sm text-muted">
              <Loader2 size={14} className="animate-spin" />
              Loading passage…
            </div>
          )}

          {full ? (
            <div className="space-y-3 text-sm leading-relaxed">
              {full.neighbours.map((n) => {
                const isMatch = n.content === full.content;
                return (
                  <p
                    key={n.id}
                    className={
                      isMatch
                        ? 'whitespace-pre-wrap rounded-lg border-l-2 border-accent bg-accent/5 px-3 py-2'
                        : 'whitespace-pre-wrap px-3 text-muted'
                    }
                  >
                    {n.content}
                  </p>
                );
              })}
            </div>
          ) : (
            !loading && (
              <p className="whitespace-pre-wrap text-sm leading-relaxed">
                {citation.snippet}
              </p>
            )
          )}
        </div>

        {citation.uri && (
          <footer className="border-t border-border p-3">
            <a
              href={isWeb ? citation.uri : undefined}
              target="_blank"
              rel="noreferrer noopener"
              className={`flex items-center justify-center gap-2 rounded-lg border border-border px-3 py-2 text-xs transition ${
                isWeb ? 'hover:border-accent/50 hover:text-accent' : 'cursor-default text-muted'
              }`}
            >
              {isWeb ? (
                <>
                  <ExternalLink size={13} />
                  Open source
                </>
              ) : (
                <>
                  <FileText size={13} />
                  {citation.uri}
                </>
              )}
            </a>
          </footer>
        )}
      </div>
    </>
  );
}
