'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Database,
  Globe,
  Loader2,
  Mic,
  Paperclip,
  Send,
  Sparkles,
  Square,
  FileText,
  X,
} from 'lucide-react';
import type { Mode } from '@/lib/types';
import { useVoice } from '@/lib/useVoice';
import { useAttachments } from '@/lib/useAttachments';

const MODES: { id: Mode; label: string; icon: any; hint: string }[] = [
  { id: 'auto', label: 'Auto', icon: Sparkles, hint: 'Let the model pick its tools' },
  { id: 'knowledge', label: 'Knowledge', icon: Database, hint: 'Only your indexed sources' },
  { id: 'web', label: 'Web', icon: Globe, hint: 'Only live web search' },
  { id: 'off', label: 'Direct', icon: Send, hint: 'No retrieval, model only' },
];

export function Composer({
  onSend,
  onStop,
  onUpload,
  busy,
  mode,
  setMode,
}: {
  onSend: (text: string, attachments?: any[]) => void;
  onStop: () => void;
  onUpload: (files: FileList) => void;
  busy: boolean;
  mode: Mode;
  setMode: (m: Mode) => void;
}) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const indexRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  // Attached for this question only. Distinct from the paperclip, which adds a
  // file to the searchable index forever — two different intentions that look
  // identical if you give them the same button.
  const attach = useAttachments();

  // Dictation appends to whatever is already typed, so you can speak a
  // follow-up clause onto a half-written question instead of starting over.
  const voice = useVoice((spoken) => {
    setText((prev) => (prev.trim() ? `${prev.trim()} ${spoken}` : spoken));
    ref.current?.focus();
  });

  // Grow with content up to a ceiling, then scroll — same feel as ChatGPT.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  const submit = () => {
    const value = text.trim();
    if (!value || busy || attach.busy) return;
    onSend(value, attach.payload());
    setText('');
    attach.clear();
  };

  return (
    <div className="px-4 pb-4 pt-2">
      <div className="mx-auto w-full max-w-3xl">
        <div className="mb-2 flex items-center gap-1">
          {MODES.map((m) => {
            const Icon = m.icon;
            const active = mode === m.id;
            return (
              <button
                key={m.id}
                onClick={() => setMode(m.id)}
                title={m.hint}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition ${
                  active
                    ? 'bg-accent/15 text-accent'
                    : 'text-muted hover:bg-surface hover:text-fg'
                }`}
              >
                <Icon size={12} />
                {m.label}
              </button>
            );
          })}
        </div>

        {attach.items.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {attach.items.map((a) => (
              <div
                key={a.id}
                className={`group relative flex items-center gap-2 rounded-lg border px-2 py-1.5 text-xs ${
                  a.status === 'error'
                    ? 'border-red-500/40 bg-red-500/5 text-red-400'
                    : 'border-border bg-surface'
                }`}
              >
                {a.kind === 'image' && a.dataUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={a.dataUrl}
                    alt={a.name}
                    className="h-9 w-9 rounded object-cover"
                  />
                ) : (
                  <FileText size={15} className="shrink-0 text-muted" />
                )}

                <span className="max-w-[160px] truncate">{a.name}</span>

                <span className="text-[10px] text-muted">
                  {a.status === 'reading'
                    ? 'reading…'
                    : a.status === 'error'
                      ? a.error
                      : a.kind === 'document' && a.chars
                        ? `${(a.chars / 1000).toFixed(0)}k chars`
                        : `${(a.bytes / 1024).toFixed(0)} KB`}
                </span>

                <button
                  onClick={() => attach.remove(a.id)}
                  className="rounded p-0.5 text-muted transition hover:text-fg"
                  title="Remove"
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            // A dropped file is almost always "look at this", not "remember
            // this forever" — so it attaches. The paperclip still indexes.
            if (e.dataTransfer.files?.length) void attach.add(e.dataTransfer.files);
          }}
          className={`relative flex items-end gap-2 rounded-2xl border bg-elevated p-2 shadow-sm transition ${
            dragging ? 'border-accent ring-2 ring-accent/20' : 'border-border'
          }`}
        >
          <button
            onClick={() => fileRef.current?.click()}
            title="Attach an image or document to this question"
            className="rounded-lg p-2 text-muted transition hover:bg-surface hover:text-fg"
          >
            <Paperclip size={17} />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.docx,.pptx,.xlsx,.csv,.tsv,.txt,.md,.html,.json,.log,.py,.js,.ts,.sql,.yaml,.yml"
            onChange={(e) => {
              if (e.target.files?.length) void attach.add(e.target.files);
              e.target.value = '';
            }}
          />

          <button
            onClick={() => indexRef.current?.click()}
            title="Add documents to the searchable knowledge base"
            className="rounded-lg p-2 text-muted transition hover:bg-surface hover:text-fg"
          >
            <Database size={17} />
          </button>
          <input
            ref={indexRef}
            type="file"
            multiple
            hidden
            accept=".pdf,.docx,.pptx,.xlsx,.csv,.tsv,.txt,.md,.html,.json,.log,.py,.js,.ts,.sql,.yaml,.yml"
            onChange={(e) => {
              if (e.target.files?.length) onUpload(e.target.files);
              e.target.value = '';
            }}
          />

          <textarea
            ref={ref}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            onPaste={attach.handlePaste}
            rows={1}
            placeholder={
              voice.state === 'recording'
                ? 'Listening…'
                : voice.state === 'transcribing'
                  ? 'Transcribing…'
                  : dragging
                    ? 'Drop files to index them…'
                    : 'Ask anything — paste or drop an image, speak it, or attach a PDF'
            }
            className="max-h-[220px] flex-1 resize-none bg-transparent py-2 text-[0.9375rem] leading-relaxed outline-none placeholder:text-muted"
          />

          {voice.supported && (
            <button
              onClick={voice.toggle}
              disabled={busy}
              title={
                voice.state === 'recording'
                  ? 'Stop and transcribe'
                  : 'Search by voice'
              }
              className={`relative rounded-lg p-2 transition disabled:opacity-30 ${
                voice.state === 'recording'
                  ? 'bg-red-500/15 text-red-500'
                  : 'text-muted hover:bg-surface hover:text-fg'
              }`}
            >
              {voice.state === 'transcribing' ? (
                <Loader2 size={17} className="animate-spin" />
              ) : (
                <Mic size={17} />
              )}
              {voice.state === 'recording' && (
                <span
                  // Scales with live input level, so a muted mic is obvious
                  // rather than looking like a silent failure.
                  className="pointer-events-none absolute inset-0 rounded-lg ring-2 ring-red-500/60"
                  style={{
                    transform: `scale(${1 + Math.min(voice.level, 0.5) * 0.5})`,
                    opacity: 0.35 + Math.min(voice.level, 0.5),
                    transition: 'transform 80ms linear, opacity 80ms linear',
                  }}
                />
              )}
            </button>
          )}

          {busy ? (
            <button
              onClick={onStop}
              title="Stop generating"
              className="rounded-lg bg-surface p-2 text-fg transition hover:bg-border"
            >
              <Square size={15} fill="currentColor" />
            </button>
          ) : (
            <button
              onClick={submit}
              disabled={!text.trim() || attach.busy}
              className="rounded-lg bg-accent p-2 text-white transition disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ArrowUp size={17} />
            </button>
          )}
        </div>

        {voice.error && (
          <p className="mt-2 text-center text-[11px] text-red-400">
            {voice.error}{' '}
            <button onClick={voice.clearError} className="underline">
              dismiss
            </button>
          </p>
        )}

        <p className="mt-2 text-center text-[11px] text-muted">
          தமிழ் retrieves before it answers — check the cited sources for anything
          that matters.
        </p>
      </div>
    </div>
  );
}
