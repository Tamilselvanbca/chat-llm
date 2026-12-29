import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: { id: string } };

export async function GET(_req: NextRequest, { params }: Ctx) {
  const messages = await query(
    `SELECT id, role, content, citations, steps, latency_ms, verification, created_at
     FROM messages
     WHERE conversation_id = $1 AND role IN ('user','assistant')
     ORDER BY created_at ASC`,
    [params.id],
  );
  const conv = await query(
    'SELECT id, title, pinned, created_at FROM conversations WHERE id = $1',
    [params.id],
  );
  if (!conv.length) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }
  return NextResponse.json({ conversation: conv[0], messages });
}

export async function PATCH(req: NextRequest, { params }: Ctx) {
  const body = await req.json().catch(() => ({}));
  const sets: string[] = [];
  const vals: any[] = [params.id];

  if (typeof body.title === 'string') {
    vals.push(body.title.slice(0, 120));
    sets.push(`title = $${vals.length}`);
  }
  if (typeof body.pinned === 'boolean') {
    vals.push(body.pinned);
    sets.push(`pinned = $${vals.length}`);
  }
  if (!sets.length) {
    return NextResponse.json({ error: 'nothing to update' }, { status: 400 });
  }

  const rows = await query(
    `UPDATE conversations SET ${sets.join(', ')} WHERE id = $1 RETURNING id, title, pinned`,
    vals,
  );
  return NextResponse.json({ conversation: rows[0] });
}

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  await query('DELETE FROM conversations WHERE id = $1', [params.id]);
  return NextResponse.json({ ok: true });
}
