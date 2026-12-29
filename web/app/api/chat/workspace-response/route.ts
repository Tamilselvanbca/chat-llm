import { NextRequest } from 'next/server';
import { resolveBrowserWorkspaceRequest } from '@/lib/browserWorkspaceRequests';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return new Response('invalid JSON body', { status: 400 });
  }

  const { requestId, workspaceId, outcome } = body ?? {};
  if (
    typeof requestId !== 'string' ||
    typeof workspaceId !== 'string' ||
    !outcome ||
    typeof outcome.content !== 'string'
  ) {
    return new Response('requestId, workspaceId and outcome.content are required', {
      status: 400,
    });
  }

  if (outcome.content.length > 60_000) {
    return new Response('workspace tool response exceeds 60,000 characters', {
      status: 413,
    });
  }

  const resolved = resolveBrowserWorkspaceRequest(requestId, workspaceId, {
    content: outcome.content,
    detail: typeof outcome.detail === 'string' ? outcome.detail.slice(0, 500) : undefined,
    ok: typeof outcome.ok === 'boolean' ? outcome.ok : undefined,
    path: typeof outcome.path === 'string' ? outcome.path.slice(0, 1000) : undefined,
  });
  if (!resolved) return new Response('workspace request not found or expired', { status: 404 });

  return Response.json({ ok: true });
}
