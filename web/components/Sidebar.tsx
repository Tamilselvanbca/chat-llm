'use client';

import { useState } from 'react';
import {
  Database,
  MessageSquarePlus,
  Moon,
  PanelLeftClose,
  Search,
  Sun,
  Trash2,
} from 'lucide-react';
import type { Conversation } from '@/lib/types';

export function Sidebar({
  conversations,
  activeId,
  onSelect,
  onNew,
  onDelete,
  onToggleSources,
  onCollapse,
  theme,
  setTheme,
}: {
  conversations: Conversation[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onToggleSources: () => void;
  onCollapse: () => void;
  theme: 'dark' | 'light';
  setTheme: (t: 'dark' | 'light') => void;
}) {
  const [filter, setFilter] = useState('');

  const shown = filter
    ? conversations.filter((c) =>
        c.title.toLowerCase().includes(filter.toLowerCase()),
      )
    : conversations;

  const groups = groupByDate(shown);

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-border bg-surface">
      <div className="flex items-center gap-2 p-3">
        <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent text-sm font-bold text-white">
          அ
        </div>
        <span className="flex-1 text-sm font-semibold">தமிழ்</span>
        <button
          onClick={onCollapse}
          className="rounded-md p-1.5 text-muted transition hover:bg-elevated hover:text-fg"
          title="Collapse sidebar"
        >
          <PanelLeftClose size={15} />
        </button>
      </div>

      <div className="px-3 pb-2">
        <button
          onClick={onNew}
          className="flex w-full items-center gap-2 rounded-lg border border-border bg-elevated px-3 py-2 text-sm transition hover:border-accent/40"
        >
          <MessageSquarePlus size={15} />
          New chat
        </button>
      </div>

      <div className="relative px-3 pb-2">
        <Search
          size={13}
          className="pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted"
          style={{ left: '1.375rem' }}
        />
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Search chats"
          className="w-full rounded-lg border border-transparent bg-elevated py-1.5 pl-7 pr-2 text-xs outline-none transition focus:border-border"
        />
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pb-2">
        {shown.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-muted">
            {filter ? 'No matching chats' : 'No conversations yet'}
          </p>
        )}
        {groups.map(([label, items]) => (
          <div key={label} className="mb-2">
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted">
              {label}
            </div>
            {items.map((c) => (
              <div
                key={c.id}
                className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm transition ${
                  activeId === c.id
                    ? 'bg-elevated text-fg'
                    : 'text-muted hover:bg-elevated/60 hover:text-fg'
                }`}
              >
                <button
                  onClick={() => onSelect(c.id)}
                  className="min-w-0 flex-1 truncate text-left"
                  title={c.title}
                >
                  {c.title}
                </button>
                <button
                  onClick={() => onDelete(c.id)}
                  className="rounded p-1 opacity-0 transition hover:text-red-400 group-hover:opacity-100"
                  title="Delete chat"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        ))}
      </nav>

      <div className="border-t border-border p-2">
        <button
          onClick={onToggleSources}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm text-muted transition hover:bg-elevated hover:text-fg"
        >
          <Database size={15} />
          Knowledge base
        </button>
        <button
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm text-muted transition hover:bg-elevated hover:text-fg"
        >
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          {theme === 'dark' ? 'Light mode' : 'Dark mode'}
        </button>
      </div>
    </aside>
  );
}

function groupByDate(items: Conversation[]): [string, Conversation[]][] {
  const now = Date.now();
  const day = 86_400_000;
  const buckets: Record<string, Conversation[]> = {};

  for (const c of items) {
    const age = now - new Date(c.updated_at).getTime();
    const label =
      age < day ? 'Today' : age < day * 7 ? 'This week' : age < day * 30 ? 'This month' : 'Older';
    (buckets[label] ??= []).push(c);
  }

  return (['Today', 'This week', 'This month', 'Older'] as const)
    .filter((k) => buckets[k]?.length)
    .map((k) => [k, buckets[k]]);
}
