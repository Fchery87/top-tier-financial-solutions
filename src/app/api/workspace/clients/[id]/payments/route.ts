import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadClientPayments } from '@/lib/payments/payments-overview';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await context.params;
  return NextResponse.json(await loadClientPayments(clientId, new Date()));
}
