import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { feePricesSchema, type FeePrices } from '@/lib/fee-terms';
import { createDraftTerms, engagementBelongsToClient, loadCurrentTerms, supersedeTerms, updateDraftTerms } from '@/lib/client-fee-terms-store';

type RouteContext = { params: Promise<{ id: string }> };

const engagementNotFound = () =>
  NextResponse.json({ code: 'ENGAGEMENT_NOT_FOUND', error: 'Engagement not found for this client' }, { status: 404 });
const forbidden = () => capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
const createSchema = z.object({ engagementId: z.string().min(1), action: z.literal('revise').optional() });
const updateSchema = z.object({ engagementId: z.string().min(1), prices: feePricesSchema });

type Outcome = { result: string; status?: number; code?: string; error?: string; id?: string };

function respond(outcome: Outcome, successStatus = 200) {
  if (outcome.result === 'rejected') {
    return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  }
  return NextResponse.json(outcome.id ? { id: outcome.id } : { ok: true }, { status: successStatus });
}

export async function GET(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return forbidden();
  const engagementId = request.nextUrl.searchParams.get('engagementId');
  if (!engagementId) return NextResponse.json({ error: 'engagementId is required' }, { status: 400 });
  const { id: clientId } = await context.params;
  if (!(await engagementBelongsToClient(engagementId, clientId))) return engagementNotFound();
  return NextResponse.json({ terms: await loadCurrentTerms(engagementId) });
}

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return forbidden();
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'engagementId is required' }, { status: 400 });
  const { id: clientId } = await context.params;
  const now = new Date();
  if (parsed.data.action === 'revise') {
    if (!(await engagementBelongsToClient(parsed.data.engagementId, clientId))) return engagementNotFound();
    return respond(await supersedeTerms(parsed.data.engagementId, now, user.id), 201);
  }
  return respond(await createDraftTerms({ clientId, engagementId: parsed.data.engagementId, now, actorUserId: user.id }), 201);
}

export async function PUT(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return forbidden();
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid fee terms', issues: parsed.error.issues }, { status: 400 });
  }
  const { id: clientId } = await context.params;
  if (!(await engagementBelongsToClient(parsed.data.engagementId, clientId))) return engagementNotFound();
  return respond(
    await updateDraftTerms({
      engagementId: parsed.data.engagementId,
      prices: parsed.data.prices as FeePrices,
      now: new Date(),
      actorUserId: user.id,
    }),
  );
}
