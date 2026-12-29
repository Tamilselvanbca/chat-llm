import { NextRequest } from 'next/server';
import { proxy } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: { id: string } };

export async function GET(_req: NextRequest, { params }: Ctx) {
  return proxy(`/sources/${params.id}/documents`, { method: 'GET' }, 15_000);
}

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  return proxy(`/sources/${params.id}`, { method: 'DELETE' }, 30_000);
}
