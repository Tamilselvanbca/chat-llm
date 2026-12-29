import { NextRequest } from 'next/server';
import { proxyJson } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** Index a whole project/folder as one source. Used by the CLI and VS Code extension. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  return proxyJson('/ingest/batch', body, 600_000);
}
