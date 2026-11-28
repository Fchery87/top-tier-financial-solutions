import { randomUUID } from 'crypto';
import { config } from 'dotenv';
import { and, desc, eq, ne } from 'drizzle-orm';

import { decideBackfillApply, selectLegacyTermsCandidates, type LegacyTermsRow } from '../src/lib/legacy-fee-terms';

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').host || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Locks a flat-price client_fee_terms row for each existing pay-per-delete Credit Restoration client
 * with a signed agreement. Defaults to --dry-run. --apply needs ALLOW_BACKFILL_APPLY=1 and a local
 * database host (or --i-know-this-is-not-production), and is refused for the production URL.
 */
async function main() {
  config({ path: '.env.local', quiet: true });
  config({ path: '.env', quiet: true });

  const apply = process.argv.includes('--apply');
  const databaseUrl = process.env.DATABASE_URL;
  console.log(`Database host: ${hostOf(databaseUrl)}`);
  console.log(`Mode: ${apply ? 'APPLY' : 'dry-run'}`);
  if (apply) {
    const decision = decideBackfillApply({
      databaseUrl,
      productionUrl: process.env.PRODUCTION_DATABASE_URL,
      allowApplyEnv: process.env.ALLOW_BACKFILL_APPLY,
      confirmFlag: process.argv.includes('--i-know-this-is-not-production'),
    });
    if (!decision.ok) {
      console.error(`Refusing to --apply: ${decision.reason}.`);
      process.exit(1);
    }
  }

  const { db } = await import('../db/client');
  const { clientAgreements, clientFeeTerms, paymentAuditLog, serviceEngagements } = await import('../db/schema');
  const { loadFeePlan } = await import('../src/lib/billing-facts');

  const engagements = await db
    .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements);
  const linked = await db
    .select({ clientAgreementId: clientFeeTerms.clientAgreementId })
    .from(clientFeeTerms)
    .where(ne(clientFeeTerms.status, 'superseded'));
  const linkedAgreementIds = linked.flatMap((row) => (row.clientAgreementId ? [row.clientAgreementId] : []));

  const rows: LegacyTermsRow[] = [];
  for (const engagement of engagements) {
    if (engagement.serviceType !== 'credit_restoration') continue;
    const [existing] = await db
      .select({ id: clientFeeTerms.id })
      .from(clientFeeTerms)
      .where(and(eq(clientFeeTerms.serviceEngagementId, engagement.id), ne(clientFeeTerms.status, 'superseded')))
      .limit(1);
    const plan = await loadFeePlan(engagement.clientId);
    const agreements = await db
      .select({
        id: clientAgreements.id,
        status: clientAgreements.status,
        signedAt: clientAgreements.signedAt,
        cancelledAt: clientAgreements.cancelledAt,
        feeTermsSnapshot: clientAgreements.feeTermsSnapshot,
      })
      .from(clientAgreements)
      .where(eq(clientAgreements.clientId, engagement.clientId))
      .orderBy(desc(clientAgreements.signedAt));
    rows.push({
      engagementId: engagement.id,
      clientId: engagement.clientId,
      serviceType: engagement.serviceType,
      feeModel: plan?.feeModel ?? null,
      amountCents: plan?.amountCents ?? null,
      hasTerms: Boolean(existing),
      linkedAgreementIds,
      agreements,
    });
  }

  const { candidates, skipped } = selectLegacyTermsCandidates(rows);
  for (const entry of skipped) console.log(`SKIP engagement ${entry.engagementId}: ${entry.reason}`);
  for (const candidate of candidates) {
    console.log(`${apply ? 'INSERT' : 'WOULD INSERT'} locked terms for engagement ${candidate.engagementId} (agreement ${candidate.agreementId}, ${JSON.stringify(candidate.prices)})`);
    if (!apply) continue;
    const now = new Date();
    const id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(clientFeeTerms).values({
        id,
        clientId: candidate.clientId,
        serviceEngagementId: candidate.engagementId,
        prices: JSON.stringify(candidate.prices),
        status: 'locked',
        lockedAt: candidate.lockedAt,
        clientAgreementId: candidate.agreementId,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: candidate.clientId,
        action: 'client_fee_terms_legacy_backfilled',
        details: JSON.stringify({
          client_fee_terms_id: id,
          engagement_id: candidate.engagementId,
          client_agreement_id: candidate.agreementId,
          prices: candidate.prices,
        }),
        createdAt: now,
      });
    });
  }
  console.log(`${candidates.length} candidate(s), ${skipped.length} skipped.`);
  process.exit(0);
}

// Only run when executed directly, never on import.
if (require.main === module) void main();
