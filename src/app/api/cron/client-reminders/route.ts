import { NextRequest, NextResponse } from 'next/server';
import { runClientReminders } from '@/lib/client-requests/run-reminders';
import { logServerEvent } from '@/lib/server-logger';

/** Daily: reminds clients about open requests on days 2, 5 and 10, then escalates to staff. */
export async function POST(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  const expected = process.env.CRON_SECRET;

  if (!expected || authHeader !== `Bearer ${expected}`) {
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
