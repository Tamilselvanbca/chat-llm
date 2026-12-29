import { proxy } from '@/lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return proxy('/sources', { method: 'GET' }, 15_000);
}
