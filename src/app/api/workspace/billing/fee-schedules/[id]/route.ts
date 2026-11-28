import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { feePricesSchema, type FeePrices } from '@/lib/fee-terms';
import { activateSchedule, updateDraftPrices } from '@/lib/fee-schedule-store';

type RouteContext = { params: Promise<{ id: string }> };

const forbidden = () => capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
const updateSchema = z.object({ prices: feePricesSchema });
const actionSchema = z.object({ action: z.literal('activate') });

type Outcome = { result: string; status?: number; code?: string; error?: string };

function respond(outcome: Outcome) {
  if (outcome.result === 'rejected') {
    return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  }
  return NextResponse.json({ ok: true });
}

export async function PUT(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:system');
  if (!user) return forbidden();
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid fee schedule', issues: parsed.error.issues }, { status: 400 });
  }
  const { id } = await context.params;
  return respond(
    await updateDraftPrices({ id, prices: parsed.data.prices as FeePrices, actorUserId: user.id, now: new Date() }),
  );
}

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:system');
  if (!user) return forbidden();
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  const { id } = await context.params;
  return respond(await activateSchedule({ id, actorUserId: user.id, now: new Date() }));
}
