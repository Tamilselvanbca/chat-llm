import { NextResponse } from 'next/server';

export const WORKER = process.env.WORKER_URL ?? 'http://worker:8000';

/**
 * Thin proxy to the Python worker. Keeping the worker off the public network
 * means the browser only ever talks to Next, and we get one place to turn
 * worker failures into sane HTTP responses.
 */
export async function proxy(
  path: string,
  init: RequestInit = {},
  timeoutMs = 120_000,
): Promise<NextResponse> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${WORKER}${path}`, {
      ...init,
      signal: ctrl.signal,
      cache: 'no-store',
    });
    const text = await res.text();
    const data = text ? safeJson(text) : null;
    return NextResponse.json(data ?? { raw: text }, { status: res.status });
  } catch (err: any) {
    const offline = err?.name === 'AbortError' ? 'timed out' : 'is unreachable';
    return NextResponse.json(
      { error: `Ingestion worker ${offline}. Is the "worker" container running?` },
      { status: 503 },
    );
  } finally {
    clearTimeout(timer);
  }
}

function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function proxyJson(path: string, body: unknown, timeoutMs?: number) {
  return proxy(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
}
