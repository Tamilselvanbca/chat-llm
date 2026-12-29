import { NextRequest } from 'next/server';
import { proxyJson } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Raw retrieval, no generation. Exposed for the SDK, CLI and any project that
 * wants Tamil's hybrid search without paying for an LLM answer.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  return proxyJson('/search', body, 120_000);
}
