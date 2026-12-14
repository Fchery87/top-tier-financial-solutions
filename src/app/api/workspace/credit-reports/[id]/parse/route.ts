import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { analyzeCreditReport } from '@/lib/credit-analysis';
import { logServerEvent } from '@/lib/server-logger';
import { sensitiveLimiter } from '@/lib/rate-limit';
import { rateLimited } from '@/lib/rate-limit-middleware';

async function postHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) {
    return capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
  }

  const { id } = await params;

  try {
    await analyzeCreditReport(id);
    return NextResponse.json({ success: true, message: 'Credit report analyzed successfully' });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.admin.credit.reports.id.parse.error', error: error });
    return NextResponse.json(
      { error: 'Failed to parse credit report' },
      { status: 500 }
    );
  }
}

export const POST = rateLimited(sensitiveLimiter)(postHandler);
