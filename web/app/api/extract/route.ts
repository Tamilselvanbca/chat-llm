import { NextRequest, NextResponse } from 'next/server';
import { WORKER } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** Reads a document for one question, without adding it to the index. */
export async function POST(req: NextRequest) {
  const form = await req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'no file provided' }, { status: 400 });
  }

  const out = new FormData();
  out.append('file', file, file.name || 'attachment');

  try {
    const res = await fetch(`${WORKER}/extract`, { method: 'POST', body: out });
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
      { error: 'Ingestion worker is unreachable.' },
      { status: 503 },
    );
  }
}
