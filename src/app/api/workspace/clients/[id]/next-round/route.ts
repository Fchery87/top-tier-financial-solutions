import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { isDisputeReasonCode } from '@/lib/dispute-reason-codes';
import { ALL_BUREAU_IDS } from '@/lib/typed-dispute-items';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { addToNextRound, loadNextRound, removeFromNextRound } from '@/lib/next-round-store';
import { logServerEvent } from '@/lib/server-logger';

const bureau = z.enum(['transunion', 'experian', 'equifax']);

const addSchema = z.object({
  negative_item_id: z.string().min(1).max(200),
  bureaus: z.array(bureau).max(3),
  reason_code: z.string().trim().min(1, 'Choose a reason').max(100),
  reason_text: z.string().trim().min(1, 'Say why this item is being disputed').max(2000),
  evidence_document_ids: z.array(z.string().min(1).max(200)).max(20).optional(),
}).strict();

const removeSchema = z.object({
  negative_item_id: z.string().min(1).max(200),
  /** The draft the screen showed. Without it the draft is chosen as before. */
  cycle_id: z.string().min(1).max(200).optional(),
  // A round-0 or secondary-bureau entry can sit with any agency; only a tradeline is added here, by the big three.
  bureaus: z.array(z.enum(ALL_BUREAU_IDS)).min(1).max(ALL_BUREAU_IDS.length).optional(),
}).strict();

type Params = { params: Promise<{ id: string }> };
const denied = () => capabilityDeniedResponse(NextResponse.json({ error: 'Unauthorized' }, { status: 403 }));
const invalid = (error: z.ZodError) => NextResponse.json({ error: error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });

/**
 * The client's next-round list (the engagement's draft dispute cycle). `?report_id=` shows the
 * draft that adds from that report go into; without it, the primary engagement's draft.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const adminUser = await requireCapability('disputes:read');
  if (!adminUser) return denied();
  const { id: clientId } = await params;
  const reportId = request.nextUrl.searchParams.get('report_id');

  try {
    const view = await loadNextRound(clientId, reportId ? { reportId } : {});
    if ('result' in view) return NextResponse.json({ error: view.error, code: view.code }, { status: view.status });
    return NextResponse.json(view);
  } catch {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.next_round.get.error', resourceType: 'client', resourceId: clientId });
    return NextResponse.json({ error: 'Failed to load the next round' }, { status: 500 });
  }
}

/** Adds a negative item to the next round for the bureaus it can; refused bureaus are listed. */
export async function POST(request: NextRequest, { params }: Params) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) return denied();
  const { id: clientId } = await params;

  const parsed = addSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return invalid(parsed.error);
  if (!isDisputeReasonCode(parsed.data.reason_code)) {
    return NextResponse.json({ error: 'Choose a reason from the list', code: 'INVALID_VALUE' }, { status: 400 });
  }

  try {
    const result = await addToNextRound({
      clientId,
      negativeItemId: parsed.data.negative_item_id,
      bureaus: parsed.data.bureaus,
      reasonCode: parsed.data.reason_code,
      reasonText: parsed.data.reason_text,
      evidenceDocumentIds: parsed.data.evidence_document_ids ?? [],
      actorUserId: adminUser.id,
      now: new Date(),
    });
    if (result.result === 'rejected') {
      return NextResponse.json(
        { error: result.error, code: result.code, ...(result.refused ? { refused: result.refused } : {}) },
        { status: result.status },
      );
    }
    return NextResponse.json({ cycle_id: result.cycleId, added: result.added, refused: result.refused }, { status: 201 });
  } catch {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.next_round.post.error', resourceType: 'client', resourceId: clientId });
    return NextResponse.json({ error: 'Failed to add to the next round' }, { status: 500 });
  }
}

/** Removes an item (or some of its bureaus) from the next round. The draft stays, even when empty. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const adminUser = await requireCapability('disputes:write');
  if (!adminUser) return denied();
  const { id: clientId } = await params;

  const parsed = removeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return invalid(parsed.error);

  try {
    const result = await removeFromNextRound({
      clientId,
      negativeItemId: parsed.data.negative_item_id,
      ...(parsed.data.cycle_id ? { cycleId: parsed.data.cycle_id } : {}),
      bureaus: (parsed.data.bureaus as SpecificBureau[] | undefined) ?? null,
      actorUserId: adminUser.id,
      now: new Date(),
    });
    if (result.result === 'rejected') {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.status });
    }
    return NextResponse.json({ cycle_id: result.cycleId });
  } catch {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.clients.next_round.delete.error', resourceType: 'client', resourceId: clientId });
    return NextResponse.json({ error: 'Failed to remove from the next round' }, { status: 500 });
  }
}
