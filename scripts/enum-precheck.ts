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
] as const;

// Pre-migration check for text columns being converted to Postgres enums (billing and engagement lifecycle).
// Read-only. Run against a local or development database only.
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
  process.exit(failed ? 1 : 0);
}

void main();
