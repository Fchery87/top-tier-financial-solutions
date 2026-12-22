import { NextRequest, NextResponse } from 'next/server';
import { isDryRunRequested } from '@/lib/dispute-automation';
import {
  runDisputeEscalationAutomation,
  writeDisputeEscalationFailure,
} from '@/lib/dispute-escalation-runner';
import { logServerEvent } from '@/lib/server-logger';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';

const LIVE_RUN_VALUES = new Set(['0', 'false', 'no', 'n', 'off']);

// Same ceiling as the other cron routes (client-reminders).
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Without the parameter the scheduled run is live. A value that is neither yes nor no is refused, not run live.
  const requested = request.nextUrl.searchParams.get('dry_run');
  const dryRun = isDryRunRequested(requested);
  if (requested !== null && !dryRun && !LIVE_RUN_VALUES.has(requested.trim().toLowerCase())) {
    return NextResponse.json({ error: 'dry_run must be true or false' }, { status: 400 });
  }
  try {
    const result = await runDisputeEscalationAutomation({ dryRun });
    return NextResponse.json(result);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.cron.dispute.escalations.error', error: error });
    try {
      await writeDisputeEscalationFailure(dryRun);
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
