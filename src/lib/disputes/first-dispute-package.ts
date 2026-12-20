import { randomUUID } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import type { db } from '@/db/client';
import { servicesRenderedEvents } from '@/db/schema';
import { ENGAGEMENT_NOT_ACTIVE_CODE, wrongServiceResponse } from '@/lib/engagement-active';

export const FIRST_DISPUTE_PACKAGE_EVENT = 'first_dispute_package_submitted';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ServicesRenderedEvent = typeof servicesRenderedEvents.$inferSelect;

export type FirstPackageResult =
  | { kind: 'created'; event: ServicesRenderedEvent }
  | { kind: 'existing'; event: ServicesRenderedEvent }
  | { kind: 'refused'; response: NextResponse };

const notActive = () => NextResponse.json(
  { error: 'The service engagement is not active', code: ENGAGEMENT_NOT_ACTIVE_CODE },
  { status: 409 },
);

/**
 * Records the `first_dispute_package_submitted` Services Rendered event for an engagement, once. Call it inside the
 * transaction that writes the dispute (or the manual record). It locks the engagement row with
 * `SELECT ... FOR NO KEY UPDATE OF service_engagements` as its first statement, so two concurrent sends (or a send and a manual
 * record) serialise on the row (FOR NO KEY UPDATE, not FOR UPDATE: it still conflicts with a cancellation and another send, but not with the FOR KEY SHARE lock that foreign-key inserts such as a gate-check upsert take, so those cannot deadlock against it); the loser then finds the event and creates nothing. The same lock re-checks that the
 * engagement is active and the client's own, so a client cancellation cannot commit between the caller's check and
 * the event. Take no invoice or agreement lock after this one. `occurredAt` is the dispute's sentAt.
 */
export async function recordFirstDisputePackage(
  tx: Tx,
  input: {
    engagementId: string;
    clientId: string;
    disputeId: string;
    occurredAt: Date;
    recordedById: string | null;
    notes?: string | null;
    /** Disputes need a credit restoration engagement; the manual record accepts any active one. */
    requireRestoration: boolean;
    /** Runs once the engagement lock is held, before the event is read or written; throw to refuse and roll back. */
    afterLock?: (tx: Tx) => Promise<void>;
  },
): Promise<FirstPackageResult> {
  const locked = await tx.execute(sql`
    SELECT service_engagements.id, service_engagements.status, service_engagements.client_id, service_engagements.service_type
    FROM service_engagements
    WHERE service_engagements.id = ${input.engagementId}
    FOR NO KEY UPDATE OF service_engagements
  `);
  const engagement = locked.rows[0] as { status: string; client_id: string; service_type: string } | undefined;
  if (!engagement || engagement.client_id !== input.clientId || engagement.status !== 'active') {
    return { kind: 'refused', response: notActive() };
  }
  if (input.requireRestoration && engagement.service_type !== 'credit_restoration') {
    return { kind: 'refused', response: wrongServiceResponse() };
  }

  if (input.afterLock) await input.afterLock(tx);

  const [existing] = await tx
    .select()
    .from(servicesRenderedEvents)
    .where(and(
      eq(servicesRenderedEvents.serviceEngagementId, input.engagementId),
      eq(servicesRenderedEvents.eventType, FIRST_DISPUTE_PACKAGE_EVENT),
    ))
    .limit(1);
  if (existing) return { kind: 'existing', event: existing };

  const [created] = await tx.insert(servicesRenderedEvents).values({
    id: randomUUID(),
    clientId: input.clientId,
    serviceEngagementId: input.engagementId,
    eventType: FIRST_DISPUTE_PACKAGE_EVENT,
    sourceDisputeId: input.disputeId,
    occurredAt: input.occurredAt,
    recordedById: input.recordedById,
    notes: input.notes ?? null,
    createdAt: new Date(),
  }).returning();
  return { kind: 'created', event: created };
}
