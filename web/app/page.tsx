'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Database, PanelLeftOpen, Sparkles } from 'lucide-react';

import { Sidebar } from '@/components/Sidebar';
import { Composer } from '@/components/Composer';
import { MessageView } from '@/components/MessageView';
import { SourcesPanel } from '@/components/SourcesPanel';
import { CitationDrawer } from '@/components/CitationDrawer';
import { WorkspaceAccess, useBrowserWorkspace } from '@/components/WorkspaceAccess';
import { useChat } from '@/lib/useChat';
import type { Citation, Conversation, Message, Mode } from '@/lib/types';

const STARTERS = [
  { icon: Database, text: 'What do my documents say about…' },
  { icon: Sparkles, text: 'Summarise everything indexed on this topic' },
];

export default function Page() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('auto');
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [citation, setCitation] = useState<Citation | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [theme, setThemeState] = useState<'dark' | 'light'>('dark');

  const { messages, send, stop, reset, busy } = useChat();
  const browserWorkspace = useBrowserWorkspace();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);

  /* ── Theme ─────────────────────────────────────────────────────────── */
  useEffect(() => {
    const saved = localStorage.getItem('tamil-theme') as 'dark' | 'light' | null;
    const initial =
      saved ??
      (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    setThemeState(initial);
    document.documentElement.classList.toggle('dark', initial === 'dark');
  }, []);

  const setTheme = (t: 'dark' | 'light') => {
    setThemeState(t);
    localStorage.setItem('tamil-theme', t);
    document.documentElement.classList.toggle('dark', t === 'dark');
  };

  /* ── Conversations ─────────────────────────────────────────────────── */
  const loadConversations = useCallback(async () => {
    try {
      const data = await fetch('/api/conversations').then((r) => r.json());
      setConversations(data.conversations ?? []);
    } catch {
      /* the app is still usable without history */
    }
  }, []);

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (!busy) browserWorkspace.cancelPending();
  }, [busy, browserWorkspace.cancelPending]);

  const openConversation = async (id: string) => {
    setActiveId(id);
    try {
      const data = await fetch(`/api/conversations/${id}`).then((r) => r.json());
      const msgs: Message[] = (data.messages ?? []).map((m: any) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        citations: m.citations ?? [],
        steps: m.steps ?? [],
        latency_ms: m.latency_ms,
        verification: m.verification ?? null,
      }));
      reset(msgs);
    } catch {
      reset([]);
    }
  };

  const newChat = () => {
    setActiveId(null);
    reset([]);
  };

  const deleteConversation = async (id: string) => {
    await fetch(`/api/conversations/${id}`, { method: 'DELETE' });
    if (activeId === id) newChat();
    loadConversations();
  };

  /* ── Autoscroll ────────────────────────────────────────────────────── */
  // Follow the stream, but stop fighting the user the moment they scroll up.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      pinnedToBottom.current =
        el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (pinnedToBottom.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages]);

  /* ── Sending ───────────────────────────────────────────────────────── */
  const handleSend = (text: string, attachments?: any[]) => {
    pinnedToBottom.current = true;
    send(text, {
      conversationId: activeId ?? undefined,
      mode,
      sourceIds: selectedSources.length ? selectedSources : undefined,
      attachments,
      browserWorkspaceId: browserWorkspace.workspaceId,
      onWorkspaceRequest: browserWorkspace.runTool,
      onConversation: (id, isNew) => {
        if (isNew) {
          setActiveId(id);
          loadConversations();
        }
      },
      onTitle: () => loadConversations(),
      onFinish: () => loadConversations(),
    });
  };

  const handleUpload = async (files: FileList) => {
    setSourcesOpen(true);
    for (let i = 0; i < files.length; i++) {
      const fd = new FormData();
      fd.append('file', files[i]);
      await fetch('/api/ingest/upload', { method: 'POST', body: fd }).catch(() => {});
    }
  };

  const stopChat = () => {
    browserWorkspace.cancelPending();
    stop();
  };

  const empty = messages.length === 0;

  return (
    <div className="flex h-screen overflow-hidden bg-bg">
      {sidebarOpen && (
        <Sidebar
          conversations={conversations}
          activeId={activeId}
          onSelect={openConversation}
          onNew={newChat}
          onDelete={deleteConversation}
          onToggleSources={() => setSourcesOpen(true)}
          onCollapse={() => setSidebarOpen(false)}
          theme={theme}
          setTheme={setTheme}
        />
      )}

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
          {!sidebarOpen && (
            <button
              onClick={() => setSidebarOpen(true)}
              className="rounded-md p-1.5 text-muted transition hover:bg-surface hover:text-fg"
            >
              <PanelLeftOpen size={16} />
            </button>
          )}
          <h1 className="flex-1 truncate text-sm font-medium">
            {conversations.find((c) => c.id === activeId)?.title ?? 'New chat'}
          </h1>
          {selectedSources.length > 0 && (
            <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">
              {selectedSources.length} source filter
            </span>
          )}
          <WorkspaceAccess workspace={browserWorkspace} />
          <button
            onClick={() => setSourcesOpen(true)}
            className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:text-fg"
          >
            <Database size={13} />
            Knowledge
          </button>
        </header>

        <div ref={scrollRef} className="flex-1 overflow-y-auto">
          {empty ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-xl font-bold text-white">
                அ
              </div>
              <h2 className="text-xl font-semibold">What can I look up for you?</h2>
              <p className="mt-2 max-w-md text-sm text-muted">
                {browserWorkspace.root
                  ? `Connected to ${browserWorkspace.name}. Ask about the project or request a code change; proposed edits will wait for your review.`
                  : 'I search your indexed documents, crawled sites and connected databases — and the live web. Connect a project folder to inspect code and review proposed changes.'}
              </p>
              <div className="mt-6 grid w-full max-w-lg gap-2 sm:grid-cols-2">
                {STARTERS.map(({ icon: Icon, text }) => (
                  <button
                    key={text}
                    onClick={() => handleSend(text)}
                    className="flex items-start gap-2 rounded-xl border border-border bg-surface px-3 py-2.5 text-left text-xs transition hover:border-accent/40"
                  >
                    <Icon size={14} className="mt-0.5 shrink-0 text-accent" />
                    {text}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6">
              {messages.map((m) => (
                <MessageView key={m.id} message={m} onCite={setCitation} />
              ))}
              <div className="h-4" />
            </div>
          )}
        </div>

        <Composer
          onSend={handleSend}
          onStop={stopChat}
          onUpload={handleUpload}
          busy={busy}
          mode={mode}
          setMode={setMode}
        />
      </main>

      <SourcesPanel
        open={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
        selected={selectedSources}
        setSelected={setSelectedSources}
      />
      <CitationDrawer citation={citation} onClose={() => setCitation(null)} />
    </div>
  );
}
