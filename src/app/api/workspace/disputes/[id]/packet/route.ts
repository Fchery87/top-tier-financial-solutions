import type { NextRequest } from 'next/server';
import { packetDownload } from '@/app/api/workspace/packet-download';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return packetDownload(request, (await context.params).id, false);
}
