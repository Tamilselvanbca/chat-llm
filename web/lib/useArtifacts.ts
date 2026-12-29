'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

export type Artifact = {
  id: string;
  name: string;
  mime: string; // e.g., 'text/html;charset=utf-8'
  content: string; // raw text content
  createdAt: number;
};

function storageKey(messageId: string) {
  return `tamil:artifacts:${messageId}`;
}

function safeParse(json: string | null): Artifact[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    if (Array.isArray(v)) return v as Artifact[];
    return [];
  } catch {
    return [];
  }
}

export function loadArtifacts(messageId: string): Artifact[] {
  if (typeof window === 'undefined') return [];
  return safeParse(localStorage.getItem(storageKey(messageId)));
}

export function saveArtifacts(messageId: string, items: Artifact[]) {
  if (typeof window === 'undefined') return;
  localStorage.setItem(storageKey(messageId), JSON.stringify(items));
}

export function useArtifacts(messageId: string | undefined) {
  const [items, setItems] = useState<Artifact[]>([]);

  useEffect(() => {
    if (!messageId) return;
    setItems(loadArtifacts(messageId));
  }, [messageId]);

  const add = useCallback(
    (name: string, mime: string, content: string) => {
      if (!messageId) return;
      const next: Artifact = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        mime,
        content,
        createdAt: Date.now(),
      };
      const updated = [...items, next];
      setItems(updated);
      saveArtifacts(messageId, updated);
    },
    [items, messageId],
  );

  const remove = useCallback(
    (id: string) => {
      if (!messageId) return;
      const updated = items.filter((a) => a.id !== id);
      setItems(updated);
      saveArtifacts(messageId, updated);
    },
    [items, messageId],
  );

  const rename = useCallback(
    (id: string, name: string) => {
      if (!messageId) return;
      const updated = items.map((a) => (a.id === id ? { ...a, name } : a));
      setItems(updated);
      saveArtifacts(messageId, updated);
    },
    [items, messageId],
  );

  return useMemo(() => ({ items, add, remove, rename }), [items, add, remove, rename]);
}
