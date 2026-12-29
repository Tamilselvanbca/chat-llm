'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Database,
  FileText,
  Globe,
  Search,
  ShieldAlert,
  Terminal,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { Markdown } from './Markdown';
import { HtmlPreviewDrawer } from './HtmlPreviewDrawer';
import type { Citation, Message } from '@/lib/types';

function extractHtml(content: string): string | null {
  if (!content) return null;

  // 1) Prefer fenced ```html blocks
  const htmlFence = content.match(/```[\t ]*html[\t ]*\n([\s\S]*?)```/i);
  if (htmlFence?.[1]) return htmlFence[1].trim();

  // 2) Otherwise, if there is any fenced block that looks like HTML, use it
  const anyFence = content.match(/```\s*(\w+)?\s*\n([\s\S]*?)```/);
  if (anyFence?.[2]) {
    const code = anyFence[2].trim();
    if (
      /<!doctype html/i.test(code) ||
      /<html[\s>]/i.test(code) ||
      (/<[a-z][\w-]*[^>]*>/i.test(code) && (/<\/[a-z][\w-]*\s*>/i.test(code) || /<[^>]+\/>/.test(code)))
    ) {
      return code;
    }
  }

  // 3) Full document present in the raw content
  if (/<!doctype html/i.test(content) || /<html[\s>]/i.test(content)) {
    return content.trim();
  }

  // 4) Likely HTML snippet in the raw content (starts with a tag and has a closing or self-closing tag)
  const trimmed = content.trim();
  if (
    trimmed.startsWith('<') &&
    (/<\/[a-z][\w-]*\s*>/i.test(trimmed) || /<[^>]+\/>/.test(trimmed) || /<(body|head|div|section|main|nav|footer|style|script|title)\b/i.test(trimmed))
  ) {
    return trimmed;
  }

  return null;
}

function ToolTrace({ steps }: { steps: NonNullable<Message['steps']> }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;

  const running = steps.some((s) => s.status === 'running');
  const total = steps.reduce((a, s) => a + (s.results ?? 0), 0);

  return (
    <div className="mb-3">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs text-muted transition hover:text-fg"
      >
        {running ? (
          <>
            <Search size={12} className="animate-pulse" />
            <span className="shimmer">
              {steps[steps.length - 1]?.name === 'search_web'
                ? 'Searching the web'
                : 'Searching your knowledge base'}
              …
            </span>
          </>
        ) : (
          <>
            <Zap size={12} />
            <span>
              {steps.length} search{steps.length > 1 ? 'es' : ''} · {total} passages
            </span>
            <ChevronDown
              size={12}
              className={`transition ${open ? 'rotate-180' : ''}`}
            />
          </>
        )}
      </button>

      {open && !running && (
        <ul className="mt-2 space-y-1 border-l-2 border-border pl-3 text-xs text-muted">
          {steps.map((s, i) => (
            <li key={i} className="flex items-center gap-2">
              {s.name === 'search_web' ? (
                <Globe size={11} />
              ) : s.name === 'fetch_url' || s.name === 'read_file' ? (
                <FileText size={11} />
              ) : s.name === 'run_command' ? (
                <Terminal size={11} />
              ) : (
                <Database size={11} />
              )}
              <span className="truncate font-mono text-[11px] text-fg/70">
                {String(
                  s.args?.query ??
                    s.args?.path ??
                    s.args?.command ??
                    s.args?.url ??
                    s.args?.glob ??
                    '',
                )}
              </span>
              <span
                className={`ml-auto whitespace-nowrap tabular-nums ${
                  s.ok === false ? 'text-amber-500' : ''
                }`}
              >
                {/* The tool reports its own outcome; only it knows whether a
                    read was 200 lines or a 404. */}
                {s.detail ?? `${s.results ?? 0} hits`} · {s.ms ?? 0}ms
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CitationList({
  citations,
  onCite,
}: {
  citations: Citation[];
  onCite: (c: Citation) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!citations.length) return null;

  const shown = expanded ? citations : citations.slice(0, 4);

  return (
    <div className="mt-4 border-t border-border pt-3">
      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted">
        Sources
      </div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {shown.map((c) => (
          <button
            key={c.n}
            onClick={() => onCite(c)}
            className="flex items-start gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-left transition hover:border-accent/40 hover:bg-elevated"
          >
            <span className="citation-chip mt-0.5 shrink-0">{c.n}</span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                {c.kind === 'web' ? (
                  <Globe size={11} className="shrink-0 text-muted" />
                ) : (
                  <FileText size={11} className="shrink-0 text-muted" />
                )}
                <span className="truncate text-xs font-medium">{c.title}</span>
              </span>
              <span className="mt-0.5 block truncate text-[11px] text-muted">
                {c.uri ?? c.sourceTitle ?? c.snippet.slice(0, 60)}
              </span>
            </span>
          </button>
        ))}
      </div>
      {citations.length > 4 && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="mt-2 text-xs text-muted hover:text-fg"
        >
          {expanded ? 'Show fewer' : `Show all ${citations.length} sources`}
        </button>
      )}
    </div>
  );
}

function GroundingBadge({ message }: { message: Message }) {
  const [open, setOpen] = useState(false);

  if (message.verifying) {
    return (
      <div className="mt-3 flex items-center gap-1.5 text-xs text-muted">
        <ShieldCheck size={12} className="animate-pulse" />
        <span className="shimmer">Checking answer against sources…</span>
      </div>
    );
  }

  const v = message.verification;
  if (!v || !v.checked) return null;

  const clean = v.problems.length === 0;

  return (
    <div className="mt-3">
      <button
        onClick={() => !clean && setOpen((o) => !o)}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
          clean
            ? 'cursor-default border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
            : 'border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20'
        }`}
      >
        {clean ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
        {clean
          ? `All ${v.checked} cited claim${v.checked > 1 ? 's' : ''} verified against sources`
          : `${v.problems.length} of ${v.checked} claims not fully supported`}
        {!clean && (
          <ChevronDown size={11} className={`transition ${open ? 'rotate-180' : ''}`} />
        )}
      </button>

      {open && !clean && (
        <ul className="mt-2 space-y-2 border-l-2 border-amber-500/40 pl-3">
          {v.problems.map((p, i) => (
            <li key={i} className="text-xs">
              <span
                className={`mr-1.5 rounded px-1 py-0.5 text-[10px] font-semibold uppercase ${
                  p.verdict === 'unsupported'
                    ? 'bg-red-500/15 text-red-400'
                    : 'bg-amber-500/15 text-amber-500'
                }`}
              >
                {p.verdict}
              </span>
              <span className="text-fg/80">{p.claim}</span>
              {p.reason && (
                <span className="mt-0.5 block text-muted">{p.reason}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MessageView({
  message,
  onCite,
}: {
  message: Message;
  onCite: (c: Citation) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);

  if (message.role === 'user') {
    return (
      <div className="flex justify-end animate-fade-up">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-surface px-4 py-2.5 text-[0.9375rem] leading-relaxed">
          {message.content}
        </div>
      </div>
    );
  }

  const empty = !message.content && !message.error;

  return (
    <div className="group animate-fade-up">
      {!!message.steps?.length && <ToolTrace steps={message.steps} />}

      {empty && message.streaming && !message.steps?.length && (
        <div className="flex items-center gap-2 text-sm text-muted">
          <span className="shimmer">Thinking…</span>
        </div>
      )}

      {message.content && (
        <div className={message.streaming ? 'caret' : ''}>
          <Markdown
            content={message.content}
            citations={message.citations}
            onCite={onCite}
          />
        </div>
      )}

      {message.error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-sm text-red-400">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>{message.error}</span>
        </div>
      )}

      {!message.streaming && message.content && (
        <>
          <GroundingBadge message={message} />
          <CitationList citations={message.citations} onCite={onCite} />
          <div className="mt-2 flex items-center gap-3 opacity-0 transition group-hover:opacity-100">
            <button
              onClick={async () => {
                const text = message.content;
                try {
                  if (
                    typeof navigator !== 'undefined' &&
                    navigator.clipboard &&
                    typeof navigator.clipboard.writeText === 'function'
                  ) {
                    await navigator.clipboard.writeText(text);
                  } else {
                    const ta = document.createElement('textarea');
                    ta.value = text ?? '';
                    ta.setAttribute('readonly', '');
                    ta.style.position = 'absolute';
                    ta.style.left = '-9999px';
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                  }
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                } catch (e) {
                  console.error('Copy failed', e);
                }
              }}
              className="flex items-center gap-1 text-xs text-muted hover:text-fg"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            {/* HTML preview if this answer contains HTML */}
            {extractHtml(message.content) && (
              <button
                onClick={() => setPreviewHtml(extractHtml(message.content))}
                className="text-xs text-muted hover:text-fg"
                title="Preview HTML"
              >
                Preview
              </button>
            )}
            {!!message.latency_ms && (
              <span className="text-[11px] tabular-nums text-muted">
                {(message.latency_ms / 1000).toFixed(1)}s
              </span>
            )}
          </div>
          <HtmlPreviewDrawer
            html={previewHtml}
            onClose={() => setPreviewHtml(null)}
            filename={message.id ? `${message.id}.html` : 'artifact.html'}
          />
        </>
      )}
    </div>
  );
}
