'use client';

import { useCallback, useState } from 'react';

export type PendingAttachment = {
  id: string;
  name: string;
  kind: 'image' | 'document';
  /** Data URL for images — also used as the thumbnail. */
  dataUrl?: string;
  text?: string;
  chars?: number;
  bytes: number;
  status: 'ready' | 'reading' | 'error';
  error?: string;
};

const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const MAX_IMAGE_BYTES = 18 * 1024 * 1024;

const readAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });

/**
 * Files attached to the next question: images inline, documents as text.
 *
 * Documents are extracted immediately rather than at send time, so a PDF that
 * cannot be read says so while the user is still composing — finding out after
 * pressing send, with the question already gone, is much worse.
 */
export function useAttachments() {
  const [items, setItems] = useState<PendingAttachment[]>([]);

  const remove = useCallback((id: string) => {
    setItems((prev) => prev.filter((i) => i.id !== id));
  }, []);

  const clear = useCallback(() => setItems([]), []);

  const add = useCallback(async (files: File[] | FileList) => {
    const list = Array.from(files);
    if (!list.length) return;

    for (const file of list) {
      const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const isImage = IMAGE_TYPES.has(file.type.toLowerCase());

      if (isImage && file.size > MAX_IMAGE_BYTES) {
        setItems((p) => [
          ...p,
          {
            id,
            name: file.name || 'image',
            kind: 'image',
            bytes: file.size,
            status: 'error',
            error: 'larger than 18MB',
          },
        ]);
        continue;
      }

      setItems((p) => [
        ...p,
        {
          id,
          name: file.name || (isImage ? 'pasted image' : 'file'),
          kind: isImage ? 'image' : 'document',
          bytes: file.size,
          status: isImage ? 'ready' : 'reading',
        },
      ]);

      if (isImage) {
        try {
          const dataUrl = await readAsDataUrl(file);
          setItems((p) =>
            p.map((i) => (i.id === id ? { ...i, dataUrl, status: 'ready' } : i)),
          );
        } catch {
          setItems((p) =>
            p.map((i) =>
              i.id === id ? { ...i, status: 'error', error: 'could not read' } : i,
            ),
          );
        }
        continue;
      }

      // Documents are parsed server-side — the browser cannot read a PDF.
      try {
        const fd = new FormData();
        fd.append('file', file, file.name);
        const res = await fetch('/api/extract', { method: 'POST', body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.detail ?? data?.error ?? 'could not read');
        setItems((p) =>
          p.map((i) =>
            i.id === id
              ? { ...i, text: data.text, chars: data.chars, status: 'ready' }
              : i,
          ),
        );
      } catch (err: any) {
        setItems((p) =>
          p.map((i) =>
            i.id === id
              ? { ...i, status: 'error', error: err?.message ?? 'could not read' }
              : i,
          ),
        );
      }
    }
  }, []);

  /** Handles a paste event; returns true when it consumed an image. */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return false;
      e.preventDefault();
      void add(files);
      return true;
    },
    [add],
  );

  /** The payload the API expects — only attachments that actually read. */
  const payload = useCallback(
    () =>
      items
        .filter((i) => i.status === 'ready')
        .map((i) =>
          i.kind === 'image'
            ? { kind: 'image' as const, name: i.name, dataUrl: i.dataUrl!, bytes: i.bytes }
            : { kind: 'document' as const, name: i.name, text: i.text ?? '', chars: i.chars },
        ),
    [items],
  );

  const busy = items.some((i) => i.status === 'reading');

  return { items, add, remove, clear, handlePaste, payload, busy };
}
