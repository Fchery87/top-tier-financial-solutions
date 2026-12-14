import { NextRequest, NextResponse } from 'next/server';
import { isDryRunRequested } from '@/lib/dispute-automation';
import {
  runDisputeEscalationAutomation,
  writeDisputeEscalationFailure,
} from '@/lib/dispute-escalation-runner';
import { logServerEvent } from '@/lib/server-logger';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';

// Same ceiling as the other cron routes (client-reminders).
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const dryRun = isDryRunRequested(request.nextUrl.searchParams.get('dry_run'));
    const result = await runDisputeEscalationAutomation({ dryRun });
    return NextResponse.json(result);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.cron.dispute.escalations.error', error: error });
    try {
      await writeDisputeEscalationFailure(error);
    } catch (settingsError) {
      logServerEvent({ level: 'error', event: 'server.app.api.cron.dispute.escalations.error', error: settingsError });
    }
    return NextResponse.json(
      { error: 'Failed to run dispute escalation automation' },
      { status: 500 }
    );
  }
}

/** Vercel Cron calls with GET; the same CRON_SECRET guard applies. */
export const GET = POST;
