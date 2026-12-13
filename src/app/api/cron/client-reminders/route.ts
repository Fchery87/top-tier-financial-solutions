import { NextRequest, NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { runClientReminders } from '@/lib/client-requests/run-reminders';
import { logServerEvent } from '@/lib/server-logger';

/** The run stops acting on new requests after 50 seconds (`RUN_TIME_BUDGET_MS`), inside this limit. */
export const maxDuration = 60;

/** Daily: reminds clients about open requests on days 2, 5 and 10, then escalates to staff. */
export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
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
