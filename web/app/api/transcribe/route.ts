import { NextRequest, NextResponse } from 'next/server';
import { WORKER } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * Voice search: audio in, query text out.
 *
 * Streams the recording straight through to the worker rather than buffering
 * and re-encoding it here — the browser already produced a format Whisper
 * accepts.
 */
export async function POST(req: NextRequest) {
  const form = await req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'no audio provided' }, { status: 400 });
  }

  const out = new FormData();
  out.append('file', file, file.name || 'audio.webm');
  for (const key of ['language', 'hint']) {
    const v = form.get(key);
    if (typeof v === 'string' && v) out.append(key, v);
  }

  try {
    const res = await fetch(`${WORKER}/transcribe`, { method: 'POST', body: out });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json(
      { error: 'Speech service unreachable. Is the worker container running?' },
      { status: 503 },
    );
  }
}
