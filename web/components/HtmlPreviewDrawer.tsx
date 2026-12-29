'use client';

import { useEffect, useMemo, useState } from 'react';
import { Download, ExternalLink, FileText, X } from 'lucide-react';

export function HtmlPreviewDrawer({
  html,
  onClose,
  filename = 'artifact.html',
}: {
  html: string | null;
  onClose: () => void;
  filename?: string;
}) {
  const [format, setFormat] = useState<'html' | 'md' | 'txt'>('html');

  useEffect(() => {
    // Reset format when content changes
    setFormat('html');
  }, [html]);

  // Close on Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const srcDoc = useMemo(() => html ?? '', [html]);

  if (!html) return null;

  const download = () => {
    let data = html as string;
    let mime = 'text/html;charset=utf-8';
    let name = filename;
    if (format === 'md') {
      data = '```html\n' + data + '\n```\n';
      mime = 'text/markdown;charset=utf-8';
      name = filename.replace(/\.[^.]+$/, '') + '.md';
    } else if (format === 'txt') {
      data = html as string;
      mime = 'text/plain;charset=utf-8';
      name = filename.replace(/\.[^.]+$/, '') + '.txt';
    } else {
      name = filename.replace(/\.[^.]+$/, '') + '.html';
    }

    const blob = new Blob([data], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const openInNewTab = () => {
    // Open a new window and write the HTML directly
    const w = window.open('about:blank', '_blank');
    if (!w) return;
    try {
      w.document.open();
      w.document.write(html);
      w.document.close();
    } catch {
      // Fallback to blob URL if direct write is blocked
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      w.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  };

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed right-0 top-0 z-50 flex h-full w-full max-w-3xl flex-col border-l border-border bg-bg shadow-2xl">
        <header className="flex items-center gap-3 border-b border-border px-4 py-3">
          <FileText size={16} className="text-muted" />
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">HTML Preview</h3>
          <button
            onClick={openInNewTab}
            className="rounded-md p-1.5 text-muted transition hover:bg-surface hover:text-fg"
            title="Open in new tab"
          >
            <ExternalLink size={16} />
          </button>
          <button
            onClick={onClose}
            className="rounded-md p-1.5 text-muted transition hover:bg-surface hover:text-fg"
            aria-label="Close preview"
          >
            <X size={16} />
          </button>
        </header>

        <div className="flex-1 overflow-hidden">
          <iframe
            title="HTML preview"
            sandbox="allow-forms allow-modals allow-pointer-lock allow-popups allow-presentation allow-same-origin allow-scripts"
            className="h-full w-full bg-white"
            srcDoc={srcDoc}
          />
        </div>

        <footer className="flex items-center gap-2 border-t border-border p-3">
          <label className="text-xs text-muted">Download as</label>
          <select
            value={format}
            onChange={(e) => setFormat(e.target.value as any)}
            className="rounded-md border border-border bg-surface px-2 py-1 text-xs"
          >
            <option value="html">HTML (.html)</option>
            <option value="md">Markdown (.md)</option>
            <option value="txt">Text (.txt)</option>
          </select>
          <button
            onClick={download}
            className="ml-auto inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs transition hover:border-accent/50 hover:text-accent"
          >
            <Download size={14} /> Download
          </button>
        </footer>
      </div>
    </>
  );
}
