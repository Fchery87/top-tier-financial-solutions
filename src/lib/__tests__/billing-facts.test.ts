import { describe, expect, it, vi } from 'vitest';

vi.mock('@/db/client', () => ({ db: {} }));
vi.mock('@/lib/compliance-gate-sync', () => ({ syncComplianceGate: vi.fn() }));

import { qualifyingEventFor } from '@/lib/billing-facts';

describe('qualifyingEventFor', () => {
  it('bills a credit audit on delivery', () => {
    expect(qualifyingEventFor('credit_audit')).toBe('credit_audit_delivered');
  });

  it('bills credit restoration on the first dispute package', () => {
    expect(qualifyingEventFor('credit_restoration')).toBe('first_dispute_package_submitted');
  });
});
