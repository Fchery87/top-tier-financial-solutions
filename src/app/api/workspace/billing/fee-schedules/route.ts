import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { feePricesSchema, type FeePrices } from '@/lib/fee-terms';
import { createDraftSchedule, listFeeSchedules } from '@/lib/fee-schedule-store';

const forbidden = () => capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
const createSchema = z.object({ name: z.string().trim().min(1).max(120), prices: feePricesSchema });

export async function GET() {
  if (!(await requireCapability('billing:system'))) return forbidden();
  return NextResponse.json({ schedules: await listFeeSchedules() });
}

export async function POST(request: NextRequest) {
  const user = await requireCapability('billing:system');
  if (!user) return forbidden();
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid fee schedule', issues: parsed.error.issues }, { status: 400 });
  }
  const created = await createDraftSchedule({
    name: parsed.data.name,
    prices: parsed.data.prices as FeePrices,
    actorUserId: user.id,
    now: new Date(),
  });
  if (created.result === 'rejected') {
    return NextResponse.json({ code: created.code, error: created.error }, { status: created.status });
  }
  return NextResponse.json({ id: created.id, version: created.version }, { status: 201 });
}
