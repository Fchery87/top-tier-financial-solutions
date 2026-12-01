import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { logServerEvent } from '@/lib/server-logger';
import { loadCommunicationsFeed } from '@/lib/communications-feed-loader';

const FEED_DEFAULT_LIMIT = 30;
const FEED_MAX_LIMIT = 50;

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).default(FEED_DEFAULT_LIMIT).transform((n) => Math.min(n, FEED_MAX_LIMIT)),
  before: z.string().datetime({ offset: true }).optional(),
});

// GET - one page of a client's communications, newest first. `before` is the previous page's nextBefore.
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const staff = await requireCapability('clients:read');
    if (!staff) {
      return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
    }

    const search = request.nextUrl.searchParams;
    const parsed = querySchema.safeParse({
      ...(search.has('limit') ? { limit: search.get('limit') } : {}),
      ...(search.has('before') ? { before: search.get('before') } : {}),
    });
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid limit or before parameter' }, { status: 400 });
    }

    const { id } = await params;
    // Message text is part of the feed only for viewers who may read messages.
    const messageReader = await requireCapability('messages:read');
    const page = await loadCommunicationsFeed(id, {
      limit: parsed.data.limit,
      before: parsed.data.before ? new Date(parsed.data.before) : null,
      includeMessageText: Boolean(messageReader),
    });
    return NextResponse.json(page, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.client-feed.error', error });
    return NextResponse.json({ error: 'Failed to load communications' }, { status: 500 });
  }
}
