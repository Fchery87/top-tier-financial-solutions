import { and, eq, sql } from 'drizzle-orm';
import type { db } from '@/db/client';
import { clientAgreements, clientFeeTerms, serviceEngagements } from '@/db/schema';

type Executor = Pick<typeof db, 'select'>;

/**
 * Agreements signed before fee terms existed have no client_fee_terms row (no migration backfilled one). They cover
 * the client's only active engagement and nothing else: with several active engagements none is guessed. Both the
 * cancellation flow and the Compliance Gate resolve legacy agreements through this one file so they cannot drift.
 */
export async function soleActiveEngagementId(executor: Executor, clientId: string): Promise<string | null> {
  const active = await executor
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
  return active.length === 1 ? active[0].id : null;
}

/**
 * The client's newest SIGNED agreement that no fee terms row links to, or null. A cancelled or expired agreement
 * never matches. Callers must first confirm `soleActiveEngagementId` is the engagement they are deciding for.
 */
export async function findLegacySignedAgreement(executor: Executor, clientId: string) {
  const [agreement] = await executor
    .select({
      id: clientAgreements.id,
      signedAt: clientAgreements.signedAt,
      cancellationDeadline: clientAgreements.cancellationDeadline,
      cancelledAt: clientAgreements.cancelledAt,
      feeTermsSnapshot: clientAgreements.feeTermsSnapshot,
    })
    .from(clientAgreements)
    .where(and(
      eq(clientAgreements.clientId, clientId),
      eq(clientAgreements.status, 'signed'),
      sql`not exists (select 1 from ${clientFeeTerms} where ${clientFeeTerms.clientAgreementId} = ${clientAgreements.id})`,
    ))
    .orderBy(sql`${clientAgreements.signedAt} desc nulls last`)
    .limit(1);
  return agreement ?? null;
}
