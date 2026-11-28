import { randomUUID } from 'crypto';
import { config } from 'dotenv';
import { and, desc, eq, ne } from 'drizzle-orm';

import { selectLegacyTermsCandidates, type LegacyTermsRow } from '../src/lib/legacy-fee-terms';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').host || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Locks a flat-price client_fee_terms row for each existing pay-per-delete Credit Restoration client
 * with a signed agreement. Defaults to --dry-run; --apply writes. Run against local/dev only.
 */
async function main() {
  const apply = process.argv.includes('--apply');
  const databaseUrl = process.env.DATABASE_URL;
  console.log(`Database host: ${hostOf(databaseUrl)}`);
  console.log(`Mode: ${apply ? 'APPLY' : 'dry-run'}`);
  const productionUrl = process.env.PRODUCTION_DATABASE_URL;
  if (apply && productionUrl && databaseUrl === productionUrl) {
    console.error('Refusing to --apply against the production database.');
    process.exit(1);
  }

  const { db } = await import('../db/client');
  const { clientAgreements, clientFeeTerms, serviceEngagements } = await import('../db/schema');
  const { loadFeePlan } = await import('../src/lib/billing-facts');

  const engagements = await db
    .select({ id: serviceEngagements.id, clientId: serviceEngagements.clientId, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements);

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
      .select({ id: clientAgreements.id, status: clientAgreements.status, signedAt: clientAgreements.signedAt, cancelledAt: clientAgreements.cancelledAt })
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
      agreements,
    });
  }

  const { candidates, skipped } = selectLegacyTermsCandidates(rows);
  for (const entry of skipped) console.log(`SKIP engagement ${entry.engagementId}: ${entry.reason}`);
  for (const candidate of candidates) {
    console.log(`${apply ? 'INSERT' : 'WOULD INSERT'} locked terms for engagement ${candidate.engagementId} (agreement ${candidate.agreementId}, ${JSON.stringify(candidate.prices)})`);
    if (!apply) continue;
    const now = new Date();
    await db.insert(clientFeeTerms).values({
      id: randomUUID(),
      clientId: candidate.clientId,
      serviceEngagementId: candidate.engagementId,
      prices: JSON.stringify(candidate.prices),
      status: 'locked',
      lockedAt: candidate.lockedAt,
      clientAgreementId: candidate.agreementId,
      createdAt: now,
      updatedAt: now,
    });
  }
  console.log(`${candidates.length} candidate(s), ${skipped.length} skipped.`);
  process.exit(0);
}

void main();
