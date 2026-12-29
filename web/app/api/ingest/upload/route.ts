import { NextRequest, NextResponse } from 'next/server';
import { WORKER } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Streams the uploaded file straight through to the worker. We deliberately
 * do not buffer it into memory on this side twice.
 */
export async function POST(req: NextRequest) {
  const form = await req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'no file provided' }, { status: 400 });
  }

  const out = new FormData();
  out.append('file', file, file.name);
  const title = form.get('title');
  if (typeof title === 'string' && title) out.append('title', title);

  try {
    const res = await fetch(`${WORKER}/ingest/file`, { method: 'POST', body: out });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json(
      { error: 'Ingestion worker is unreachable. Is the "worker" container running?' },
      { status: 503 },
    );
  }
}
