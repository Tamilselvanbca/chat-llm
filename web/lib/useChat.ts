'use client';

import { useCallback, useRef, useState } from 'react';
import type { Citation, Message, Mode, ToolStep } from './types';

/**
 * Chat transport.
 *
 * Reads the SSE stream with a manual reader rather than EventSource, because
 * the request is a POST and because we want to be able to abort mid-answer.
 * Deltas are appended to the last message in place so React only re-renders
 * the streaming bubble.
 */
export function useChat(initial: Message[] = []) {
  const [messages, setMessages] = useState<Message[]>(initial);
  const [busy, setBusy] = useState(false);
  const [ttft, setTtft] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setMessages((prev) =>
      prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
    );
  }, []);

  const reset = useCallback((msgs: Message[]) => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setTtft(null);
    setMessages(msgs);
  }, []);

  const send = useCallback(
    async (
      text: string,
      opts: {
        conversationId?: string;
        mode: Mode;
        sourceIds?: string[];
        attachments?: any[];
        browserWorkspaceId?: string;
        onWorkspaceRequest?: (request: {
          requestId: string;
          workspaceId: string;
          name: string;
          args: Record<string, any>;
        }) => Promise<{
          content: string;
          detail?: string;
          ok?: boolean;
          path?: string;
        }>;
        onConversation?: (id: string, isNew: boolean) => void;
        onTitle?: (title: string) => void;
        onFinish?: () => void;
      },
    ) => {
      const userMsg: Message = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: text,
        citations: [],
      };
      const assistantMsg: Message = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: '',
        citations: [],
        steps: [],
        streaming: true,
      };
      setMessages((prev) => [...prev, userMsg, assistantMsg]);
      setBusy(true);
      setTtft(null);

      const ctrl = new AbortController();
      abortRef.current = ctrl;

      const patch = (fn: (m: Message) => Message) =>
        setMessages((prev) => {
          const next = [...prev];
          const i = next.length - 1;
          if (i >= 0 && next[i].role === 'assistant') next[i] = fn(next[i]);
          return next;
        });

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: text,
            conversationId: opts.conversationId,
            mode: opts.mode,
            sourceIds: opts.sourceIds,
            attachments: opts.attachments,
            browserWorkspaceId: opts.browserWorkspaceId,
          }),
          signal: ctrl.signal,
        });

        if (!res.ok || !res.body) {
          const detail = await res.text().catch(() => '');
          throw new Error(detail || `Request failed (${res.status})`);
        }

        const reader = res.body.getReader();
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

            let evt: any;
            try {
              evt = JSON.parse(line.slice(5).trim());
            } catch {
              continue;
            }

            switch (evt.type) {
              case 'meta':
                opts.onConversation?.(evt.conversationId, evt.isNewConversation);
                break;

              case 'ttft':
                setTtft(evt.ms);
                break;

              case 'delta':
                patch((m) => ({ ...m, content: m.content + evt.text }));
                break;

              case 'tool':
                patch((m) => {
                  const steps = [...(m.steps ?? [])];
                  const key = (s: ToolStep) =>
                    s.name === evt.name &&
                    JSON.stringify(s.args) === JSON.stringify(evt.args);
                  const existing = steps.findIndex(key);
                  const step: ToolStep = {
                    name: evt.name,
                    args: evt.args,
                    status: evt.status,
                    ms: evt.ms,
                    results: evt.results,
                  };
                  if (existing >= 0) steps[existing] = step;
                  else steps.push(step);
                  return { ...m, steps };
                });
                break;

              case 'workspaceRequest': {
                let outcome: {
                  content: string;
                  detail?: string;
                  ok?: boolean;
                  path?: string;
                };
                try {
                  outcome = opts.onWorkspaceRequest
                    ? await opts.onWorkspaceRequest(evt)
                    : {
                        content: 'No browser workspace is connected.',
                        detail: 'workspace disconnected',
                        ok: false,
                      };
                } catch (err: any) {
                  outcome = {
                    content: `Browser workspace operation failed: ${err?.message ?? String(err)}`,
                    detail: 'workspace operation failed',
                    ok: false,
                  };
                }
                const response = await fetch('/api/chat/workspace-response', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    requestId: evt.requestId,
                    workspaceId: evt.workspaceId,
                    outcome,
                  }),
                  signal: ctrl.signal,
                });
                if (!response.ok) {
                  throw new Error(
                    `Could not return workspace result (${response.status}).`,
                  );
                }
                break;
              }

              case 'citations':
                patch((m) => {
                  const seen = new Set(m.citations.map((c) => c.n));
                  const add = (evt.citations as Citation[]).filter(
                    (c) => !seen.has(c.n),
                  );
                  return { ...m, citations: [...m.citations, ...add] };
                });
                break;

              case 'verifying':
                patch((m) => ({ ...m, verifying: true }));
                break;

              case 'verification':
                patch((m) => ({
                  ...m,
                  verifying: false,
                  verification: evt.verification,
                }));
                break;

              case 'title':
                opts.onTitle?.(evt.title);
                break;

              case 'done':
                patch((m) => ({
                  ...m,
                  streaming: false,
                  verifying: false,
                  latency_ms: evt.totalMs,
                  // Authoritative: the server has narrowed these to the ones
                  // actually referenced in the text. An empty list is a real
                  // answer ("nothing here supported this"), not missing data,
                  // so it must replace what streamed in rather than fall back.
                  citations: evt.citations ?? [],
                }));
                break;

              case 'error':
                patch((m) => ({ ...m, streaming: false, error: evt.message }));
                break;
            }
          }
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          patch((m) => ({
            ...m,
            streaming: false,
            error: err?.message ?? 'Connection lost.',
          }));
        }
      } finally {
        patch((m) => ({ ...m, streaming: false, verifying: false }));
        setBusy(false);
        abortRef.current = null;
        opts.onFinish?.();
      }
    },
    [],
  );

  return { messages, setMessages, send, stop, reset, busy, ttft };
}
