import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { bankAuthorizations, emailTriggerTypeEnum, paymentAttempts } from '@/db/schema';

describe('bank payments schema', () => {
  it('allows only one in-flight attempt per invoice', () => {
    const names = getTableConfig(paymentAttempts).indexes.map((index) => index.config.name);
    expect(names).toContain('payment_attempts_one_in_flight');
  });
  it('allows only one active authorization per engagement', () => {
    const names = getTableConfig(bankAuthorizations).indexes.map((index) => index.config.name);
    expect(names).toContain('bank_authorizations_one_active_per_engagement');
  });
  it('never stores the account number in plaintext', () => {
    const columns = getTableConfig(bankAuthorizations).columns.map((column) => column.name);
    expect(columns).toContain('account_number_encrypted');
    expect(columns).not.toContain('account_number');
  });
  it('registers the client email triggers', () => {
    for (const value of ['bank_authorization_received', 'payment_settled', 'payment_returned', 'bank_authorization_revoked']) {
      expect(emailTriggerTypeEnum.enumValues).toContain(value);
    }
  });
});
