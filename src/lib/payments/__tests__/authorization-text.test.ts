import { describe, expect, it } from 'vitest';
import { AUTHORIZATION_VERSION, buildAuthorizationText } from '@/lib/payments/authorization-text';

describe('buildAuthorizationText', () => {
  const text = buildAuthorizationText({ payeeName: 'Top Tier Financial Solutions', holdDays: 10 });
  it('names the payee, the notice period and the right to revoke', () => {
    expect(text).toContain('Top Tier Financial Solutions');
    expect(text).toContain('10 days');
    expect(text.toLowerCase()).toContain('revoke');
  });
  it('is stable for the same inputs and carries a version', () => {
    expect(buildAuthorizationText({ payeeName: 'Top Tier Financial Solutions', holdDays: 10 })).toBe(text);
    expect(AUTHORIZATION_VERSION).toMatch(/^draft-/);
  });
});
