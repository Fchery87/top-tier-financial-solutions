import { describe, expect, it } from 'vitest';
import { decideDocumentReview, documentTypeLabel } from '@/lib/client-documents/review-rules';

describe('decideDocumentReview', () => {
  it('accepts a pending document', () => {
    expect(decideDocumentReview({ reviewStatus: 'pending_review', decision: 'accept', reason: null })).toEqual({ ok: true, next: 'accepted' });
  });
  it('needs a reason to reject', () => {
    expect(decideDocumentReview({ reviewStatus: 'pending_review', decision: 'reject', reason: ' ' })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
  });
  it('lets staff reject an accepted document with a reason (for example, expired ID)', () => {
    expect(decideDocumentReview({ reviewStatus: 'accepted', decision: 'reject', reason: 'ID expired' })).toEqual({ ok: true, next: 'rejected' });
  });
  it('refuses to review a rejected document again', () => {
    expect(decideDocumentReview({ reviewStatus: 'rejected', decision: 'accept', reason: null })).toMatchObject({ ok: false, code: 'ALREADY_REVIEWED' });
  });
  it('refuses to accept an accepted document again', () => {
    expect(decideDocumentReview({ reviewStatus: 'accepted', decision: 'accept', reason: null })).toMatchObject({ ok: false, code: 'ALREADY_REVIEWED' });
  });
});

describe('documentTypeLabel', () => {
  it('gives a readable label', () => {
    expect(documentTypeLabel('government_id')).toBe('government ID');
    expect(documentTypeLabel('proof_of_address')).toBe('proof of address');
  });
});
