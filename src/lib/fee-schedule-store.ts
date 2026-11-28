import { randomUUID } from 'crypto';
import { desc, eq, max } from 'drizzle-orm';
import { db } from '@/db/client';
import { feeScheduleItems, feeSchedules, paymentAuditLog, type NegativeItemType } from '@/db/schema';
import { recordAdminActivity } from '@/lib/admin-activity';
import type { FeePrices } from '@/lib/fee-terms';

type ItemRow = { chargeKind: 'deletion' | 'credit_audit'; itemType: NegativeItemType | null; amountCents: number };

export type FeeScheduleRejection = {
  result: 'rejected';
  status: 404 | 409;
  code: 'NOT_FOUND' | 'NOT_DRAFT';
  error: string;
};

export function pricesToItems(prices: FeePrices): ItemRow[] {
  const rows: ItemRow[] = Object.entries(prices.deletion).map(([itemType, amountCents]) => ({
    chargeKind: 'deletion',
    itemType: itemType as NegativeItemType,
    amountCents: amountCents as number,
  }));
  if (prices.credit_audit !== undefined) {
    rows.push({ chargeKind: 'credit_audit', itemType: null, amountCents: prices.credit_audit });
  }
  return rows;
}

export function itemsToPrices(items: ItemRow[]): FeePrices {
  const deletion: Record<string, number> = {};
  let creditAudit: number | undefined;
  for (const item of items) {
    if (item.chargeKind === 'credit_audit') creditAudit = item.amountCents;
    else if (item.itemType) deletion[item.itemType] = item.amountCents;
  }
  return {
    deletion: deletion as FeePrices['deletion'],
    ...(creditAudit !== undefined ? { credit_audit: creditAudit } : {}),
  };
}

async function itemsFor(scheduleId: string): Promise<ItemRow[]> {
  return db
    .select({
      chargeKind: feeScheduleItems.chargeKind,
      itemType: feeScheduleItems.itemType,
      amountCents: feeScheduleItems.amountCents,
    })
    .from(feeScheduleItems)
    .where(eq(feeScheduleItems.feeScheduleId, scheduleId));
}

export async function listFeeSchedules() {
  const schedules = await db.select().from(feeSchedules).orderBy(desc(feeSchedules.version));
  return Promise.all(
    schedules.map(async (schedule) => ({
      id: schedule.id,
      name: schedule.name,
      version: schedule.version,
      status: schedule.status,
      activatedAt: schedule.activatedAt,
      prices: itemsToPrices(await itemsFor(schedule.id)),
    })),
  );
}

export async function loadActiveSchedule() {
  const [schedule] = await db.select().from(feeSchedules).where(eq(feeSchedules.status, 'active')).limit(1);
  if (!schedule) return null;
  return { id: schedule.id, version: schedule.version, prices: itemsToPrices(await itemsFor(schedule.id)) };
}

const notFound = () =>
  ({ result: 'rejected', status: 404, code: 'NOT_FOUND', error: 'Fee schedule not found' }) as const satisfies FeeScheduleRejection;
const notDraft = (error: string) =>
  ({ result: 'rejected', status: 409, code: 'NOT_DRAFT', error }) as const satisfies FeeScheduleRejection;

export async function createDraftSchedule(input: {
  name: string;
  prices: FeePrices;
  actorUserId: string;
  now: Date;
}): Promise<{ result: 'created'; id: string; version: number }> {
  return db.transaction(async (tx) => {
    const [{ value }] = await tx.select({ value: max(feeSchedules.version) }).from(feeSchedules);
    const version = (value ?? 0) + 1;
    const id = randomUUID();
    await tx.insert(feeSchedules).values({
      id,
      name: input.name,
      version,
      status: 'draft',
      createdById: input.actorUserId,
      createdAt: input.now,
      updatedAt: input.now,
    });
    await tx.insert(feeScheduleItems).values(
      pricesToItems(input.prices).map((item) => ({
        id: randomUUID(),
        feeScheduleId: id,
        ...item,
        createdAt: input.now,
        updatedAt: input.now,
      })),
    );
    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      action: 'fee_schedule_created',
      details: JSON.stringify({ fee_schedule_id: id, version, prices: input.prices }),
      performedById: input.actorUserId,
    });
    return { result: 'created' as const, id, version };
  });
}

export async function updateDraftPrices(input: {
  id: string;
  prices: FeePrices;
  actorUserId?: string | null;
  now: Date;
}): Promise<{ result: 'updated' } | FeeScheduleRejection> {
  return db.transaction(async (tx) => {
    const [schedule] = await tx.select().from(feeSchedules).where(eq(feeSchedules.id, input.id)).limit(1).for('update');
    if (!schedule) return notFound();
    if (schedule.status !== 'draft') return notDraft('Only a draft fee schedule can be edited');
    await tx.delete(feeScheduleItems).where(eq(feeScheduleItems.feeScheduleId, input.id));
    await tx.insert(feeScheduleItems).values(
      pricesToItems(input.prices).map((item) => ({
        id: randomUUID(),
        feeScheduleId: input.id,
        ...item,
        createdAt: input.now,
        updatedAt: input.now,
      })),
    );
    await tx.update(feeSchedules).set({ updatedAt: input.now }).where(eq(feeSchedules.id, input.id));
    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      action: 'fee_schedule_updated',
      details: JSON.stringify({ fee_schedule_id: input.id, version: schedule.version, prices: input.prices }),
      performedById: input.actorUserId ?? null,
    });
    return { result: 'updated' as const };
  });
}

export async function activateSchedule(input: {
  id: string;
  actorUserId: string;
  now: Date;
}): Promise<{ result: 'activated' } | FeeScheduleRejection> {
  return db.transaction(async (tx) => {
    const [schedule] = await tx.select().from(feeSchedules).where(eq(feeSchedules.id, input.id)).limit(1).for('update');
    if (!schedule) return notFound();
    if (schedule.status !== 'draft') return notDraft('Only a draft fee schedule can be activated');
    const retired = await tx
      .update(feeSchedules)
      .set({ status: 'retired', updatedAt: input.now })
      .where(eq(feeSchedules.status, 'active'))
      .returning({ id: feeSchedules.id });
    await tx
      .update(feeSchedules)
      .set({ status: 'active', activatedAt: input.now, updatedAt: input.now })
      .where(eq(feeSchedules.id, input.id));
    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      action: 'fee_schedule_activated',
      details: JSON.stringify({
        fee_schedule_id: input.id,
        version: schedule.version,
        retired_fee_schedule_ids: retired.map((row) => row.id),
      }),
      performedById: input.actorUserId,
    });
    await recordAdminActivity(tx, {
      actorUserId: input.actorUserId,
      action: 'fee_schedule.activated',
      subjectType: 'settings',
      subjectId: input.id,
      metadata: { version: schedule.version, retired: retired.map((row) => row.id) },
    });
    return { result: 'activated' as const };
  });
}
