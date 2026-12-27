import { randomUUID } from 'crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditAccounts, creditReports, itemCorrections, negativeItems, type ItemCorrection } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import {
  DECRYPTION_FAILED,
  UnreadableEncryptedInputError,
  decryptCreditAccountData,
  decryptItemCorrectionData,
  decryptNegativeItemData,
  encryptItemCorrectionValue,
  encryptRequiredUserText,
  encryptUserText,
  safeDecryptItemCorrectionData,
} from '@/lib/db-encryption';
import { isCorrectionField, readField } from '@/lib/report-view/correction-fields';
import { decideCorrection, dispositionSchema, type ManualItemInput } from '@/lib/report-view/correction-rules';
import { loadDraftCycle, lockRoundItem, roundEngagementFor } from '@/lib/next-round-store';
import { logServerEvent } from '@/lib/server-logger';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

type Rejected<S extends number> = { result: 'rejected'; status: S; code: string; error: string };
const refuse = <S extends number>(status: S, code: string, error: string): Rejected<S> => ({ result: 'rejected', status, code, error });

const LIVE_CORRECTION_INDEX = 'item_corrections_one_live';
const CORRECTION_STATUS = { FIELD_NOT_ALLOWED: 400, INVALID_VALUE: 400, REASON_REQUIRED: 400, NO_CHANGE: 409 } as const;

export async function saveCorrection(input: {
  clientId: string;
  creditReportId: string;
  targetKind: 'credit_account' | 'negative_item';
  targetId: string;
  field: string;
  value: string | null;
  reason: string;
  actorUserId: string;
  now: Date;
}): Promise<{ result: 'saved'; id: string } | Rejected<400 | 404 | 409>> {
  const table = input.targetKind === 'credit_account' ? creditAccounts : negativeItems;
  try {
    return await db.transaction(async (tx) => {
      // Match report deletion and re-parse: parent before any child or correction FK.
      const [report] = await tx.select({ id: creditReports.id }).from(creditReports)
        .where(and(eq(creditReports.id, input.creditReportId), eq(creditReports.clientId, input.clientId)))
        .for('update').limit(1);
      if (!report) return refuse(404, 'NOT_FOUND', 'Report not found');
      const [row] = await tx
        .select()
        .from(table)
        .where(and(eq(table.id, input.targetId), eq(table.clientId, input.clientId), eq(table.creditReportId, input.creditReportId)))
        .for('update')
        .limit(1);
      if (!row) return refuse(404, 'NOT_FOUND', 'Item not found on this report');

      const [rawLive] = await tx
        .select()
        .from(itemCorrections)
        .where(and(
          eq(itemCorrections.targetKind, input.targetKind),
          eq(itemCorrections.targetId, input.targetId),
          eq(itemCorrections.field, input.field as ItemCorrection['field']),
          isNull(itemCorrections.supersededAt),
        ))
        .limit(1);
      const live = rawLive ? safeDecryptItemCorrectionData(rawLive) : undefined;

      // Encrypted columns must be compared in plaintext; plaintext rows pass through unchanged.
      const parsed = (input.targetKind === 'credit_account'
        ? decryptCreditAccountData(row as Record<string, unknown>)
        : decryptNegativeItemData(row as Record<string, unknown>));
      const parsedValue = isCorrectionField(input.field) ? readField(input.targetKind, parsed, input.field) : null;

      // The original is the evidence a correction is measured against; never store the error marker as if the report said it.
      if (
        (!live && parsedValue === DECRYPTION_FAILED)
        || (live && (live.originalValue === DECRYPTION_FAILED || live.correctedValue === DECRYPTION_FAILED))
      ) {
        return refuse(409, 'VALUE_UNREADABLE', 'The stored value cannot be read, so it cannot be corrected until the record is repaired');
      }

      const decision = decideCorrection({
        kind: input.targetKind,
        field: input.field,
        currentLive: live ? { correctedValue: live.correctedValue } : null,
        originalValue: live ? live.originalValue : parsedValue,
        rawValue: input.value,
        reason: input.reason,
      });
      if (!decision.ok) return refuse(CORRECTION_STATUS[decision.code], decision.code, decision.error);

      if (decision.supersede && live) {
        await tx.update(itemCorrections).set({ supersededAt: input.now }).where(eq(itemCorrections.id, live.id));
      }
      const id = randomUUID();
      await tx.insert(itemCorrections).values({
        id,
        clientId: input.clientId,
        creditReportId: input.creditReportId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        field: input.field as ItemCorrection['field'],
        originalValue: encryptItemCorrectionValue(live ? live.originalValue : parsedValue),
        correctedValue: encryptUserText(decision.value),
        reason: encryptRequiredUserText(input.reason.trim(), 'item correction reason'),
        createdById: input.actorUserId,
        createdAt: input.now,
      });
      // Values stay out of the audit metadata; item_corrections already holds them.
      await recordAdminActivity(tx, {
        actorUserId: input.actorUserId,
        action: 'item_correction.saved',
        subjectType: input.targetKind,
        subjectId: input.targetId,
        metadata: { field: input.field, creditReportId: input.creditReportId },
      });
      return { result: 'saved' as const, id };
    });
  } catch (error) {
    if (error instanceof UnreadableEncryptedInputError) throw error;
    if (uniqueViolationConstraint(error) === LIVE_CORRECTION_INDEX) {
      return refuse(409, 'NO_CHANGE', 'Someone just changed this value; reload to see it');
    }
    // Drizzle errors echo INSERT parameters; log only the target and rethrow a plain error.
    logServerEvent({ level: 'error', event: 'server.report_view.corrections.save.error', resourceType: input.targetKind, resourceId: input.targetId });
    throw new Error('Saving an item correction failed');
  }
}

export async function addManualItem(
  input: ManualItemInput & { clientId: string; actorUserId: string; now: Date },
): Promise<{ result: 'created'; id: string } | Rejected<400 | 404>> {
  return db.transaction(async (tx) => {
    const [report] = await tx
      .select({ id: creditReports.id, bureau: creditReports.bureau })
      .from(creditReports)
      .where(and(eq(creditReports.id, input.creditReportId), eq(creditReports.clientId, input.clientId)))
      .limit(1);
    if (!report) return refuse(404, 'NOT_FOUND', 'Report not found');

    if (input.creditAccountId) {
      const [account] = await tx
        .select({ id: creditAccounts.id })
        .from(creditAccounts)
        .where(and(eq(creditAccounts.id, input.creditAccountId), eq(creditAccounts.creditReportId, input.creditReportId), eq(creditAccounts.clientId, input.clientId)))
        .limit(1);
      if (!account) return refuse(400, 'INVALID_VALUE', 'That account is not on this report');
    }

    const id = randomUUID();
    await tx.insert(negativeItems).values({
      id,
      creditReportId: input.creditReportId,
      clientId: input.clientId,
      creditAccountId: input.creditAccountId ?? null,
      itemType: input.itemType,
      creditorName: encryptRequiredUserText(input.creditorName, 'creditor name'),
      originalCreditor: encryptUserText(input.originalCreditor || null),
      amount: input.amount ?? null,
      dateOfFirstDelinquency: input.dateOfFirstDelinquency ? new Date(`${input.dateOfFirstDelinquency}T00:00:00Z`) : null,
      bureau: report.bureau,
      onTransunion: input.onTransunion,
      onExperian: input.onExperian,
      onEquifax: input.onEquifax,
      riskSeverity: 'medium',
      source: 'manual',
      createdById: input.actorUserId,
      manualReason: encryptRequiredUserText(input.reason, 'manual item reason'),
      createdAt: input.now,
    });
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'negative_item.manual_added',
      subjectType: 'negative_item',
      subjectId: id,
      metadata: { creditReportId: input.creditReportId },
    });
    return { result: 'created' as const, id };
  });
}

export async function setDisposition(input: {
  clientId: string;
  negativeItemId: string;
  disposition: 'disputable' | 'not_disputing';
  reason: string | null;
  actorUserId: string;
  now: Date;
}): Promise<{ result: 'updated' } | Rejected<400 | 404 | 409>> {
  const parsed = dispositionSchema.safeParse({ disposition: input.disposition, reason: input.reason });
  if (!parsed.success) return refuse(400, 'REASON_REQUIRED', parsed.error.issues[0]?.message ?? 'Say why this item is not being disputed');
  const reason = input.disposition === 'disputable' ? null : parsed.data.reason ?? null;

  return db.transaction(async (tx) => {
    // Same lock order as the next-round store (item row, then draft), so a concurrent
    // "add to round" and "not disputing" cannot both succeed.
    const item = await lockRoundItem(tx, input.clientId, input.negativeItemId);
    if (!item) return refuse(404, 'NOT_FOUND', 'Item not found');

    if (input.disposition === 'not_disputing') {
      const engagementId = await roundEngagementFor(tx, input.clientId, item.reportEngagementId);
      const draft = engagementId ? await loadDraftCycle(engagementId, tx) : null;
      if (draft?.selection.some((entry) => entry.negativeItemId === input.negativeItemId)) {
        return refuse(409, 'IN_NEXT_ROUND', 'Remove it from the round list first');
      }
    }

    await tx
      .update(negativeItems)
      .set({ disposition: input.disposition, dispositionReason: encryptUserText(reason), dispositionById: input.actorUserId, dispositionAt: input.now })
      .where(eq(negativeItems.id, input.negativeItemId));
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'negative_item.disposition_changed',
      subjectType: 'negative_item',
      subjectId: input.negativeItemId,
      metadata: { from: item.disposition, to: input.disposition },
    });
    return { result: 'updated' as const };
  });
}

export async function loadCorrections(clientId: string, creditReportId: string): Promise<ItemCorrection[]> {
  const rows = await db
    .select()
    .from(itemCorrections)
    .where(and(eq(itemCorrections.creditReportId, creditReportId), eq(itemCorrections.clientId, clientId)))
    .orderBy(asc(itemCorrections.createdAt));
  return rows.map((row) => decryptItemCorrectionData(row));
}
