import { describe, expect, it } from 'vitest';
import { effectiveAuditCounts } from '@/lib/report-view/effective-items';

describe('effectiveAuditCounts', () => {
  it('counts effective item types the way ingestion does', () => {
    expect(effectiveAuditCounts([{ itemType: 'collection' }, { itemType: 'late_payment' }, { itemType: 'charge_off' }]))
      .toEqual({ derogatoryCount: 2, collectionsCount: 1, latePaymentCount: 1 });
    expect(effectiveAuditCounts([])).toEqual({ derogatoryCount: 0, collectionsCount: 0, latePaymentCount: 0 });
  });

  it('a corrected type moves the counts', () => {
    const original = [{ itemType: 'collection' }];
    const corrected = [{ itemType: 'late_payment' }];
    expect(effectiveAuditCounts(original)).toMatchObject({ collectionsCount: 1, latePaymentCount: 0, derogatoryCount: 1 });
    expect(effectiveAuditCounts(corrected)).toMatchObject({ collectionsCount: 0, latePaymentCount: 1, derogatoryCount: 0 });
  });
});
