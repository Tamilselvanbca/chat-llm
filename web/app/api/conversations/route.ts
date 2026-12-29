import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const rows = await query(
    `SELECT c.id, c.title, c.pinned, c.updated_at,
            (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS n_messages
     FROM conversations c
     ORDER BY c.pinned DESC, c.updated_at DESC
     LIMIT 200`,
  );
  return NextResponse.json({ conversations: rows });
}

export async function POST() {
  const rows = await query(
    'INSERT INTO conversations (title) VALUES ($1) RETURNING id, title, updated_at',
    ['New chat'],
  );
  return NextResponse.json({ conversation: rows[0] });
}

export async function DELETE(req: NextRequest) {
  // Only fires from the "Clear all" affordance, which confirms in the UI.
  if (req.nextUrl.searchParams.get('all') !== 'true') {
    return NextResponse.json({ error: 'pass ?all=true' }, { status: 400 });
  }
  await query('DELETE FROM conversations');
  return NextResponse.json({ ok: true });
}
