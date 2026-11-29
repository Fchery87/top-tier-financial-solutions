import { describe, expect, it } from 'vitest';
import { countUnresolvedRejections, requiredDocumentsToRequest } from '@/lib/client-requests/rules';

const at = (iso: string) => new Date(iso);

describe('requiredDocumentsToRequest', () => {
  it('asks only for required types not yet accepted', () => {
    expect(requiredDocumentsToRequest(['government_id', 'proof_of_address', 'other'])).toEqual([]);
    expect(requiredDocumentsToRequest(['ssn_card'])).toEqual(['government_id', 'proof_of_address']);
  });
});

describe('countUnresolvedRejections', () => {
  it('counts a rejection with no newer upload of the same type', () => {
    expect(countUnresolvedRejections([
      { documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
      { documentType: 'proof_of_address', reviewStatus: 'accepted', createdAt: at('2026-11-05T00:00:00Z') },
    ])).toBe(1);
  });

  it('stops counting once a newer document of the same type arrives, even before it is reviewed', () => {
    expect(countUnresolvedRejections([
      { documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
      { documentType: 'government_id', reviewStatus: 'pending_review', createdAt: at('2026-11-02T00:00:00Z') },
    ])).toBe(0);
  });

  it('counts repeated rejections of one type once', () => {
    expect(countUnresolvedRejections([
      { documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
      { documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-03T00:00:00Z') },
      { documentType: 'proof_of_address', reviewStatus: 'rejected', createdAt: at('2026-11-03T00:00:00Z') },
    ])).toBe(2);
  });

  it('does not let an older upload supersede a newer rejection', () => {
    expect(countUnresolvedRejections([
      { documentType: 'government_id', reviewStatus: 'accepted', createdAt: at('2026-10-01T00:00:00Z') },
      { documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
    ])).toBe(1);
  });
});
