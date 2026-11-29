import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { runClientReminders } from '@/lib/client-requests/run-reminders';
import { logServerEvent } from '@/lib/server-logger';

/** The run stops acting on new requests after 50 seconds (`RUN_TIME_BUDGET_MS`), inside this limit. */
export const maxDuration = 60;

/** Constant-time check of `Authorization: Bearer $CRON_SECRET`. False when no secret is configured. */
function isAuthorized(request: NextRequest): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  const wanted = Buffer.from(`Bearer ${expected}`);
  return provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

/** Daily: reminds clients about open requests on days 2, 5 and 10, then escalates to staff. */
export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const result = await runClientReminders(new Date());
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'cron.client_reminders.failed', error });
    return NextResponse.json({ error: 'Reminder run failed' }, { status: 500 });
  }
}

/** Vercel Cron calls with GET; the same guard applies. */
export const GET = POST;
