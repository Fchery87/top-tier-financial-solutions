import { and, eq, sql } from 'drizzle-orm';
import type { db } from '@/db/client';
import { clientAgreements, clientFeeTerms, serviceEngagements } from '@/db/schema';

type Executor = Pick<typeof db, 'select'>;

/**
 * Agreements signed before fee terms existed have no client_fee_terms row (no migration backfilled one). They cover
 * the client's only active engagement and nothing else: with several active engagements none is guessed. Both the
 * cancellation flow and the Compliance Gate resolve legacy agreements through this one file so they cannot drift.
 */
export async function activeEngagementIds(executor: Executor, clientId: string): Promise<string[]> {
  const active = await executor
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
  return active.map((row) => row.id);
}

export async function soleActiveEngagementId(executor: Executor, clientId: string): Promise<string | null> {
  const active = await activeEngagementIds(executor, clientId);
  return active.length === 1 ? active[0] : null;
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
      content: clientAgreements.content,
      signatureData: clientAgreements.signatureData,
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

/** True when this engagement has any fee terms row (any status). An engagement with terms never borrows a legacy agreement. */
export async function engagementHasFeeTerms(executor: Executor, engagementId: string): Promise<boolean> {
  const rows = await executor
    .select({ id: clientFeeTerms.id })
    .from(clientFeeTerms)
    .where(eq(clientFeeTerms.serviceEngagementId, engagementId))
    .limit(1);
  return rows.length > 0;
}

/**
 * A legacy agreement can only cover an engagement it could have been signed for: on or after the engagement was
 * created. An unknown creation time or signing time never qualifies.
 */
export function legacyAgreementPostdatesEngagement(signedAt: Date | null, engagementCreatedAt: Date | null): boolean {
  if (!signedAt || !engagementCreatedAt) return false;
  return signedAt.getTime() >= engagementCreatedAt.getTime();
}

export type LegacyFallbackResult = {
  agreement: Awaited<ReturnType<typeof findLegacySignedAgreement>> | null;
  /** Set when the fallback was refused only because the client has several active engagements (shown to staff). */
  blocked?: 'multiple_active_engagements';
};

/**
 * The legacy fallback for the Compliance Gate, narrowest rule that still serves pre-fee-terms clients. It applies
 * ONLY when this engagement is the client's sole active one, has no fee terms row at all (a draft or unsigned terms
 * must be completed, never papered over by another engagement's agreement), and the legacy agreement was signed on or
 * after the engagement was created.
 */
export async function resolveLegacyAgreementFallback(
  executor: Executor,
  input: { clientId: string; engagementId: string; engagementCreatedAt: Date | null },
): Promise<LegacyFallbackResult> {
  const active = await activeEngagementIds(executor, input.clientId);
  if (!active.includes(input.engagementId)) return { agreement: null };
  if (active.length > 1) return { agreement: null, blocked: 'multiple_active_engagements' };
  if (!input.engagementCreatedAt) return { agreement: null };
  if (await engagementHasFeeTerms(executor, input.engagementId)) return { agreement: null };
  const agreement = await findLegacySignedAgreement(executor, input.clientId);
  if (!agreement || !legacyAgreementPostdatesEngagement(agreement.signedAt, input.engagementCreatedAt)) {
    return { agreement: null };
  }
  return { agreement };
}

/** The cancellation flow's form of the same rule: may this (legacy) agreement be applied to this sole active engagement? */
export async function legacyAgreementCoversEngagement(
  executor: Executor,
  engagementId: string,
  agreementSignedAt: Date | null,
): Promise<boolean> {
  const [engagement] = await executor
    .select({ createdAt: serviceEngagements.createdAt })
    .from(serviceEngagements)
    .where(eq(serviceEngagements.id, engagementId))
    .limit(1);
  if (!engagement || !legacyAgreementPostdatesEngagement(agreementSignedAt, engagement.createdAt)) return false;
  return !(await engagementHasFeeTerms(executor, engagementId));
}
