import { describe, expect, it } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { specificBureauEnum, type SpecificBureau, clientFeeTerms, deletionCharges, feeScheduleItems, feeSchedules, invoiceLineItems, invoices, auditReports } from '@/db/schema';

const indexNames = (table: Parameters<typeof getTableConfig>[0]) => getTableConfig(table).indexes.map((index) => index.config.name);

describe('per-deletion billing schema', () => {
  it('names the uniqueness rules the stores rely on', () => {
    expect(indexNames(deletionCharges)).toContain('deletion_charges_one_live_per_tradeline');
    expect(indexNames(invoices)).toContain('invoices_one_live_per_round');
    expect(indexNames(feeSchedules)).toContain('fee_schedules_one_active');
    expect(indexNames(feeScheduleItems)).toContain('fee_schedule_items_unique_price');
    expect(indexNames(feeScheduleItems)).toContain('fee_schedule_items_one_audit_price');
    expect(indexNames(clientFeeTerms)).toContain('client_fee_terms_one_current_per_engagement');
  });

  it('has the columns later tasks read', () => {
    const columns = (table: Parameters<typeof getTableConfig>[0]) => getTableConfig(table).columns.map((column) => column.name);
    expect(columns(deletionCharges)).toEqual(expect.arrayContaining([
      'tradeline_identity', 'status', 'proof_kind', 'baseline_report_id', 'proof_report_id', 'proof_document_url',
      'match_confidence', 'match_signals', 'invoice_line_item_id', 'reinsertion_flagged_at', 'credit_line_item_id', 'refund_payment_id',
    ]));
    expect(columns(invoiceLineItems)).toEqual(expect.arrayContaining(['invoice_id', 'kind', 'amount_cents', 'deletion_charge_id']));
    expect(columns(invoices)).toEqual(expect.arrayContaining(['dispute_round', 'issued_at']));
    expect(columns(auditReports)).toEqual(expect.arrayContaining(['service_engagement_id', 'release_status', 'released_at']));
  });

  it('keeps specificBureauEnum in sync with the SpecificBureau union', () => {
    const union: Record<SpecificBureau, true> = { transunion: true, experian: true, equifax: true };
    expect([...specificBureauEnum.enumValues].sort()).toEqual(Object.keys(union).sort());
    const values: SpecificBureau[] = [...specificBureauEnum.enumValues];
    expect(values).toHaveLength(3);
  });
});
