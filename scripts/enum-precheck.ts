import { config } from 'dotenv';
import { sql } from 'drizzle-orm';

import { findOutOfEnumValues } from '../src/lib/enum-precheck';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

const CHECKS = [
  { table: 'negative_items', column: 'item_type', allowed: ['late_payment', 'collection', 'charge_off', 'repossession', 'foreclosure', 'bankruptcy', 'judgment', 'tax_lien', 'inquiry', 'other'] },
  { table: 'dispute_outcomes', column: 'outcome', allowed: ['deleted', 'verified', 'updated', 'no_response', 'frivolous'] },
  { table: 'service_engagements', column: 'lifecycle_stage', allowed: ['lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window', 'onboarding_documents_required', 'ready_for_first_work', 'active_dispute_cycle', 'awaiting_response', 'results_review', 'next_round_or_completed', 'maintenance_monitoring', 'closed'] },
  { table: 'dispute_cycles', column: 'status', allowed: ['draft', 'ready', 'sent', 'closed'] },
] as const;

// Pre-migration check for text columns being converted to Postgres enums (billing and engagement lifecycle),
// plus a report on the retired client_documents ids that migration 0067 remaps or clears.
// Read-only: it runs SELECTs only, prints values and counts (never rows), and writes nothing, so it is safe to
// run against production. Release step 1 runs it against production before 0058 is applied.
async function main() {
  const { db } = await import('../db/client');
  let failed = false;
  for (const check of CHECKS) {
    const result = await db.execute(sql.raw(`SELECT DISTINCT ${check.column} AS value FROM ${check.table}`));
    const values = (result.rows as Array<{ value: string | null }>).map((row) => row.value);
    const unknown = findOutOfEnumValues(values, check.allowed);
    console.log(`${check.table}.${check.column}: ${unknown.length === 0 ? 'ok' : `UNKNOWN ${JSON.stringify(unknown)}`}`);
    if (unknown.length > 0) failed = true;
  }
  if (await reportDuplicateDraftCycles(db)) failed = true;
  await reportLegacyDocuments(db);
  await reportRestorationFeeTerms(db);
  process.exit(failed ? 1 : 0);
}

// The partial unique index dispute_cycles_one_draft_per_engagement cannot build while an engagement has
// more than one draft cycle. Prints counts only. Returns true when any engagement has duplicates.
async function reportDuplicateDraftCycles(db: typeof import('../db/client').db) {
  const result = await db.execute(sql.raw(
    `SELECT service_engagement_id, count(*) AS draft_count FROM dispute_cycles WHERE status = 'draft' AND service_engagement_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1`,
  ));
  const rows = result.rows as Array<Record<string, string | number>>;
  console.log(`dispute_cycles engagements with more than one draft: ${rows.length === 0 ? 'ok' : `${rows.length} (UNIQUE INDEX WOULD FAIL)`}`);
  return rows.length > 0;
}

// Migration 0067 rewrites retired client_documents ids to their 0059 copy in client_identity_documents
// (same client only) and clears the ones it cannot map. These counts preview that remap so the owner can see
// how many references will be cleared before applying it. Informational only: they do not fail the precheck.
// Prints counts, never rows. Skipped once client_documents is gone (0067 already applied).
async function reportLegacyDocuments(db: typeof import('../db/client').db) {
  const exists = await db.execute(sql.raw(`SELECT to_regclass('public.client_documents') IS NOT NULL AS present`));
  if (!(exists.rows as Array<{ present: boolean }>)[0]?.present) {
    console.log('client_documents: retired (migration 0067 applied), nothing to remap');
    return;
  }
  const counts = await db.execute(sql.raw(`
    WITH map AS (
      SELECT cd.id AS legacy_id, cid.id AS new_id, cid.client_id
      FROM client_documents cd
      LEFT JOIN client_identity_documents cid ON cid.legacy_client_document_id = cd.id
      WHERE NOT EXISTS (SELECT 1 FROM client_identity_documents x WHERE x.id = cd.id)
    )
    SELECT
      (SELECT count(*) FROM map) AS legacy_total,
      (SELECT count(*) FROM map WHERE new_id IS NULL) AS legacy_not_copied,
      (SELECT count(*) FROM disputes d JOIN map m ON m.legacy_id = d.response_document_id WHERE m.client_id = d.client_id) AS response_mapped,
      (SELECT count(*) FROM disputes d JOIN map m ON m.legacy_id = d.response_document_id WHERE m.client_id IS DISTINCT FROM d.client_id) AS response_cleared,
      (SELECT count(*) FROM disputes d WHERE EXISTS (SELECT 1 FROM map m WHERE strpos(coalesce(d.evidence_document_ids, ''), m.legacy_id) > 0)) AS dispute_evidence_rows,
      (SELECT count(*) FROM evidence_packets p WHERE EXISTS (SELECT 1 FROM map m WHERE strpos(p.document_ids, m.legacy_id) > 0)) AS packet_rows
  `));
  const row = (counts.rows as Array<Record<string, string | number>>)[0] ?? {};
  console.log(`client_documents ids still to retire: ${row.legacy_total ?? 0} (not copied by 0059: ${row.legacy_not_copied ?? 0})`);
  console.log(`disputes.response_document_id remapped by 0067: ${row.response_mapped ?? 0}, cleared to NULL: ${row.response_cleared ?? 0}`);
  console.log(`disputes.evidence_document_ids rows 0067 rewrites: ${row.dispute_evidence_rows ?? 0}`);
  console.log(`evidence_packets.document_ids rows 0067 rewrites: ${row.packet_rows ?? 0}`);
}

// ADR 0006/0010: every credit_restoration engagement is now billed pay-per-deletion from its locked
// client_fee_terms; the legacy client_billing_profiles / fee_configurations tables are dropped by 0067.
// Counts the restoration engagements that would lose their legacy pricing without a locked terms row:
//   - with no locked client_fee_terms (run the legacy fee-terms backfill from main@4def88e before 0067), and
//   - whose legacy billing profile fee model is not pay_per_delete (review by hand; the new code bills them
//     per deletion regardless).
// Read-only, counts only. The legacy part is skipped when those tables are already gone.
async function reportRestorationFeeTerms(db: typeof import('../db/client').db) {
  const noTerms = await db.execute(sql.raw(`
    SELECT count(*) AS n FROM service_engagements e
    WHERE e.service_type = 'credit_restoration'
      AND NOT EXISTS (SELECT 1 FROM client_fee_terms t WHERE t.service_engagement_id = e.id AND t.status = 'locked')
  `));
  console.log(`credit_restoration engagements with no locked client_fee_terms: ${(noTerms.rows as Array<{ n: string | number }>)[0]?.n ?? 0}`);

  const legacy = await db.execute(sql.raw(`
    SELECT (to_regclass('public.client_billing_profiles') IS NOT NULL AND to_regclass('public.fee_configurations') IS NOT NULL) AS present
  `));
  if (!(legacy.rows as Array<{ present: boolean }>)[0]?.present) {
    console.log('legacy fee models: client_billing_profiles / fee_configurations retired, nothing to compare');
    return;
  }
  // The retired loader (loadFeePlan) used only the NEWEST profile that joins a fee configuration.
  const newestPlan = `
    SELECT DISTINCT ON (p.client_id) p.client_id, f.fee_model
    FROM client_billing_profiles p
    JOIN fee_configurations f ON f.id = p.fee_config_id
    ORDER BY p.client_id, p.created_at DESC, p.id DESC
  `;
  const mismatched = await db.execute(sql.raw(`
    WITH newest_plan AS (${newestPlan})
    SELECT count(*) AS n FROM service_engagements e
    WHERE e.service_type = 'credit_restoration'
      AND EXISTS (
        SELECT 1 FROM newest_plan np
        WHERE np.client_id = e.client_id AND np.fee_model <> 'pay_per_delete'
      )
  `));
  console.log(`credit_restoration engagements whose legacy fee model is not pay_per_delete: ${(mismatched.rows as Array<{ n: string | number }>)[0]?.n ?? 0}`);
  const either = await db.execute(sql.raw(`
    WITH newest_plan AS (${newestPlan})
    SELECT count(*) AS n FROM service_engagements e
    WHERE e.service_type = 'credit_restoration'
      AND (
        NOT EXISTS (SELECT 1 FROM client_fee_terms t WHERE t.service_engagement_id = e.id AND t.status = 'locked')
        OR EXISTS (
          SELECT 1 FROM newest_plan np
          WHERE np.client_id = e.client_id AND np.fee_model <> 'pay_per_delete'
        )
      )
  `));
  console.log(`credit_restoration engagements needing owner review before 0067 (either condition): ${(either.rows as Array<{ n: string | number }>)[0]?.n ?? 0}`);
}

void main();
