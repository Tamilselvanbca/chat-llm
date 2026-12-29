import { NextRequest } from 'next/server';
import { proxy } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  return proxy(`/chunks/${params.id}`, { method: 'GET' }, 15_000);
}
