import { NextRequest } from 'next/server';
import { proxyJson } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  return proxyJson('/ingest/connector', body, 30_000);
}
