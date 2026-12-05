import { config } from 'dotenv';
import { sql } from 'drizzle-orm';

import { findOutOfEnumValues } from '../src/lib/enum-precheck';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

const CHECKS = [
  { table: 'negative_items', column: 'item_type', allowed: ['late_payment', 'collection', 'charge_off', 'repossession', 'foreclosure', 'bankruptcy', 'judgment', 'tax_lien', 'inquiry', 'other'] },
  { table: 'dispute_outcomes', column: 'outcome', allowed: ['deleted', 'verified', 'updated', 'no_response', 'frivolous'] },
  { table: 'client_billing_profiles', column: 'billing_status', allowed: ['active', 'paused', 'cancelled'] },
  { table: 'service_engagements', column: 'lifecycle_stage', allowed: ['lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window', 'onboarding_documents_required', 'ready_for_first_work', 'active_dispute_cycle', 'awaiting_response', 'results_review', 'next_round_or_completed', 'maintenance_monitoring', 'closed'] },
  { table: 'dispute_cycles', column: 'status', allowed: ['draft', 'ready', 'sent', 'closed'] },
] as const;

// Pre-migration check for text columns being converted to Postgres enums (billing and engagement lifecycle),
// plus a report on the legacy client_documents copy (migration 0059).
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

// Migration 0059 copies client_documents into client_identity_documents, resolving the client by
// client_documents.user_id = clients.user_id. These counts show what the copy leaves behind or
// resolves ambiguously. Informational only: they do not fail the precheck. Prints counts, never rows.
async function reportLegacyDocuments(db: typeof import('../db/client').db) {
  const counts = await db.execute(sql.raw(`
    SELECT
      (SELECT count(*) FROM client_documents) AS total,
      (SELECT count(*) FROM client_documents d LEFT JOIN clients c ON c.user_id = d.user_id WHERE c.id IS NULL) AS no_client,
      (SELECT count(*) FROM client_documents d WHERE (SELECT count(*) FROM clients c WHERE c.user_id = d.user_id) > 1) AS several_clients,
      (SELECT count(*) FROM client_documents d JOIN client_cases cc ON cc.id = d.case_id WHERE cc.user_id <> d.user_id) AS case_user_mismatch
  `));
  const row = (counts.rows as Array<Record<string, string | number>>)[0] ?? {};
  console.log(`client_documents: ${row.total ?? 0} rows`);
  console.log(`client_documents with no matching client (left behind by the copy): ${row.no_client ?? 0}`);
  console.log(`client_documents whose user has several clients (copied to the oldest client only): ${row.several_clients ?? 0}`);
  console.log(`client_documents whose case belongs to a different user: ${row.case_user_mismatch ?? 0}`);
}

void main();
