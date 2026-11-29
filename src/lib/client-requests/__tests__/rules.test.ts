import { describe, expect, it } from 'vitest';
import { countUnresolvedRejections, requiredDocumentsToRequest, shouldRequestAfterRejection } from '@/lib/client-requests/rules';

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
      { id: 'd1', documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
      { id: 'd2', documentType: 'proof_of_address', reviewStatus: 'accepted', createdAt: at('2026-11-05T00:00:00Z') },
    ])).toBe(1);
  });

  it('stops counting once a newer document of the same type arrives, even before it is reviewed', () => {
    expect(countUnresolvedRejections([
      { id: 'd3', documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
      { id: 'd4', documentType: 'government_id', reviewStatus: 'pending_review', createdAt: at('2026-11-02T00:00:00Z') },
    ])).toBe(0);
  });

  it('counts repeated rejections of one type once', () => {
    expect(countUnresolvedRejections([
      { id: 'd5', documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
      { id: 'd6', documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-03T00:00:00Z') },
      { id: 'd7', documentType: 'proof_of_address', reviewStatus: 'rejected', createdAt: at('2026-11-03T00:00:00Z') },
    ])).toBe(2);
  });

  it('does not let an older upload supersede a newer rejection', () => {
    expect(countUnresolvedRejections([
      { id: 'd8', documentType: 'government_id', reviewStatus: 'accepted', createdAt: at('2026-10-01T00:00:00Z') },
      { id: 'd9', documentType: 'government_id', reviewStatus: 'rejected', createdAt: at('2026-11-01T00:00:00Z') },
    ])).toBe(1);
  });
});

describe('countUnresolvedRejections tie-break', () => {
  it('counts one rejection when two of the same type share or lack a timestamp', () => {
    const same = at('2026-11-01T00:00:00Z');
    expect(countUnresolvedRejections([
      { id: 'a', documentType: 'government_id', reviewStatus: 'rejected', createdAt: same },
      { id: 'b', documentType: 'government_id', reviewStatus: 'rejected', createdAt: same },
    ])).toBe(1);
    expect(countUnresolvedRejections([
      { id: 'a', documentType: 'government_id', reviewStatus: 'rejected', createdAt: null },
      { id: 'b', documentType: 'government_id', reviewStatus: 'rejected', createdAt: null },
    ])).toBe(1);
  });

  it('breaks a timestamp tie by id against a non-rejected upload too', () => {
    const same = at('2026-11-01T00:00:00Z');
    expect(countUnresolvedRejections([
      { id: 'a', documentType: 'government_id', reviewStatus: 'rejected', createdAt: same },
      { id: 'b', documentType: 'government_id', reviewStatus: 'pending_review', createdAt: same },
    ])).toBe(0);
    expect(countUnresolvedRejections([
      { id: 'b', documentType: 'government_id', reviewStatus: 'rejected', createdAt: same },
      { id: 'a', documentType: 'government_id', reviewStatus: 'pending_review', createdAt: same },
    ])).toBe(1);
  });
});

describe('shouldRequestAfterRejection', () => {
  it('requests a required type with no accepted document', () => {
    expect(shouldRequestAfterRejection({ documentType: 'government_id', acceptedTypes: [], hadRequestForType: false })).toBe(true);
    expect(shouldRequestAfterRejection({ documentType: 'proof_of_address', acceptedTypes: ['government_id'], hadRequestForType: false })).toBe(true);
  });

  it('never requests when an accepted document of the type is on file', () => {
    expect(shouldRequestAfterRejection({ documentType: 'government_id', acceptedTypes: ['government_id'], hadRequestForType: true })).toBe(false);
    expect(shouldRequestAfterRejection({ documentType: 'other', acceptedTypes: ['other'], hadRequestForType: true })).toBe(false);
  });

  it('requests an optional type only when it was asked for before', () => {
    for (const documentType of ['other', 'correspondence', 'credit_report'] as const) {
      expect(shouldRequestAfterRejection({ documentType, acceptedTypes: [], hadRequestForType: false })).toBe(false);
      expect(shouldRequestAfterRejection({ documentType, acceptedTypes: [], hadRequestForType: true })).toBe(true);
    }
  });
});
