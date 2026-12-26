import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { createLateRemovalsDraft, createRoundDraft, listRoundInvoices } from '@/lib/round-invoice-store';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.union([
  z.object({
    engagementId: z.string().min(1),
    round: z.number().int().positive(),
  }).strict(),
  z.object({
    engagementId: z.string().min(1),
    lateRemovals: z.literal(true),
  }).strict(),
]);

export async function GET(_request: Request, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await context.params;
  return NextResponse.json({ invoices: await listRoundInvoices(clientId) });
}

/** "Bill this round" / "Bill late removals": drafts the invoice from its verified deletions. */
export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'engagementId and either a positive whole round or lateRemovals: true are required' }, { status: 400 });
  }

  const { id: clientId } = await context.params;
  const actor = { actorUserId: user.id, ipAddress: requestIp(request.headers), now: new Date() };
  const outcome = 'lateRemovals' in parsed.data
    ? await createLateRemovalsDraft({ clientId, engagementId: parsed.data.engagementId, ...actor })
    : await createRoundDraft({ clientId, engagementId: parsed.data.engagementId, round: parsed.data.round, ...actor });
  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.error }, { status: outcome.status });
  return NextResponse.json({ invoice_id: outcome.invoiceId, total_cents: outcome.totalCents }, { status: 201 });
}
