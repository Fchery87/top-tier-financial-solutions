import { describe, expect, it } from 'vitest';
import { classifyReturn, RETURN_REASONS } from '@/lib/payments/return-reasons';

describe('classifyReturn', () => {
  it('retries only insufficient and uncollected funds', () => {
    expect(classifyReturn('R01')).toEqual({ known: true, retryable: true });
    expect(classifyReturn('R09')).toEqual({ known: true, retryable: true });
    expect(classifyReturn('DRAFT_NSF')).toEqual({ known: true, retryable: true });
  });
  it('never retries unauthorized, revoked, closed or invalid accounts', () => {
    for (const code of ['R02', 'R03', 'R04', 'R05', 'R07', 'R08', 'R10', 'R29', 'DRAFT_UNAUTHORIZED', 'DRAFT_CLOSED', 'DRAFT_STOP', 'DRAFT_INVALID_ACCOUNT', 'DRAFT_OTHER']) {
      expect(classifyReturn(code)).toEqual({ known: true, retryable: false });
    }
  });
  it('treats an unknown or empty code as never retry', () => {
    expect(classifyReturn('R99')).toEqual({ known: false, retryable: false });
    expect(classifyReturn('')).toEqual({ known: false, retryable: false });
  });
  it('has unique codes', () => {
    const codes = RETURN_REASONS.map((reason) => reason.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});
