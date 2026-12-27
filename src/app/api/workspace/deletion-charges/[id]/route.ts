import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/db/client';
import { negativeItemTypeEnum } from '@/db/schema';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { reviewCharge } from '@/lib/deletion-charge-store';
import { createRoundDraft } from '@/lib/round-invoice-store';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { logServerEvent } from '@/lib/server-logger';
import { noEncryptedInput, PLAIN_TEXT_INPUT_ERROR } from '@/lib/request-validation';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({
  clientId: z.string().min(1),
  action: z.enum(['verify', 'reject']),
  reason: noEncryptedInput(z.string().max(2000).nullish()),
  acknowledgedFlag: z.boolean().optional(),
  /** The charges staff were shown and confirmed are other accounts. */
  confirmedDifferentFrom: z.array(z.string().min(1)).max(200).optional(),
  chosenItemType: z.enum(negativeItemTypeEnum.enumValues).optional(),
});

/** Refusals that just mean someone else already billed the round, or nothing is left to bill. */
const EXPECTED_DRAFT_REFUSALS = new Set(['NOTHING_TO_BILL', 'ROUND_ALREADY_INVOICED']);

export async function PATCH(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const encryptedIssue = parsed.error.issues.find((issue) => issue.message === PLAIN_TEXT_INPUT_ERROR);
    return NextResponse.json({ error: encryptedIssue ? PLAIN_TEXT_INPUT_ERROR : 'clientId and a valid action are required' }, { status: 400 });
  }

  const { id: chargeId } = await context.params;
  const ipAddress = requestIp(request.headers);
  const now = new Date();
  const outcome = await reviewCharge({
    chargeId,
    clientId: parsed.data.clientId,
    action: parsed.data.action,
    reason: parsed.data.reason ?? null,
    acknowledgedFlag: parsed.data.acknowledgedFlag === true,
    confirmedDifferentFrom: parsed.data.confirmedDifferentFrom ?? [],
    chosenItemType: parsed.data.chosenItemType,
    actorUserId: user.id,
    ipAddress,
    now,
  });
  if (outcome.result === 'rejected') {
    if (outcome.possibleDuplicates) {
      // Decrypted creditor names and masked account numbers: audited like the client record they come from.
      try {
        await recordSensitiveRead(db, { kind: 'client_record', actorUserId: user.id, clientId: parsed.data.clientId, requestId: request.headers.get('x-request-id') ?? 'unavailable', route: request.nextUrl.pathname });
      } catch (error) {
        logServerEvent({ level: 'error', event: 'server.app.api.workspace.deletion_charges.read_audit_failed', error });
        return NextResponse.json({ error: 'The charge could not be reviewed. Try again' }, { status: 500 });
      }
    }
    return NextResponse.json(
      {
        code: outcome.code,
        error: outcome.error,
        ...(outcome.possibleDuplicates
          ? {
            possible_duplicates: outcome.possibleDuplicates.map((dup) => ({
              id: dup.id,
              round: dup.round,
              status: dup.status,
              creditor_name: dup.creditorName,
              account_number_masked: dup.accountNumberMasked,
              detected_at: dup.detectedAt.toISOString(),
            })),
          }
          : {}),
      },
      { status: outcome.status },
    );
  }
  if (!outcome.roundReady) return NextResponse.json({ status: outcome.status, draft_invoice_id: null });

  // roundReady is a hint; createRoundDraft re-reads the round under lock. The verify is already
  // committed, so a drafting problem never fails this request.
  try {
    const draft = await createRoundDraft({
      clientId: parsed.data.clientId,
      engagementId: outcome.engagementId,
      round: outcome.round,
      actorUserId: user.id,
      ipAddress,
      now,
    });
    if (draft.result === 'created') return NextResponse.json({ status: outcome.status, draft_invoice_id: draft.invoiceId });
    if (EXPECTED_DRAFT_REFUSALS.has(draft.code)) {
      logServerEvent({ level: 'info', event: 'server.app.api.workspace.deletion_charges.auto_draft_skipped', metadata: { code: draft.code, engagement_id: outcome.engagementId, round: outcome.round } });
      return NextResponse.json({ status: outcome.status, draft_invoice_id: null });
    }
    logServerEvent({ level: 'warn', event: 'server.app.api.workspace.deletion_charges.auto_draft_refused', metadata: { code: draft.code, engagement_id: outcome.engagementId, round: outcome.round } });
    return NextResponse.json({ status: outcome.status, draft_invoice_id: null, draft_error: draft.code });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.app.api.workspace.deletion_charges.auto_draft_failed', error });
    return NextResponse.json({ status: outcome.status, draft_invoice_id: null, draft_error: 'DRAFT_FAILED' });
  }
}
