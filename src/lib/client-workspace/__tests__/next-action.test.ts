import { describe, expect, it } from 'vitest';
import { deriveNextAction, type NextActionFacts } from '@/lib/client-workspace/next-action';

const none: NextActionFacts = { clientId: 'c-1', agreementUnsigned: false, openDocumentRequests: 0, rejectedDocuments: 0, reimportDue: false, deletionChargesNeedingReview: 0, draftRoundInvoices: 0 };

describe('deriveNextAction', () => {
  it('returns null when nothing is waiting', () => {
    expect(deriveNextAction(none)).toBeNull();
  });

  it('puts the unsigned agreement first', () => {
    expect(deriveNextAction({ ...none, agreementUnsigned: true, openDocumentRequests: 2 })).toEqual({ label: 'Waiting on signed agreement', href: '/workspace/clients/c-1/overview' });
  });

  it('follows the spec order', () => {
    expect(deriveNextAction({ ...none, openDocumentRequests: 2, rejectedDocuments: 1 })?.label).toBe('Waiting on 2 documents');
    expect(deriveNextAction({ ...none, rejectedDocuments: 1, reimportDue: true })?.label).toBe('1 document needs a new upload');
    expect(deriveNextAction({ ...none, reimportDue: true, deletionChargesNeedingReview: 3 })?.label).toBe('New credit report due');
    expect(deriveNextAction({ ...none, deletionChargesNeedingReview: 3, draftRoundInvoices: 1 })).toEqual({ label: '3 deletions to review', href: '/workspace/clients/c-1/billing' });
    expect(deriveNextAction({ ...none, draftRoundInvoices: 1 })?.label).toBe('Round invoice ready to issue');
  });

  it('uses singular wording for one document', () => {
    expect(deriveNextAction({ ...none, openDocumentRequests: 1 })?.label).toBe('Waiting on 1 document');
  });
});
