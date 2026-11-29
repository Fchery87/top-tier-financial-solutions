import { describe, expect, it } from 'vitest';
import { buildDocumentChecklist } from '@/lib/document-checklist';

describe('buildDocumentChecklist', () => {
  it('marks identity and proof-of-address checklist items from accepted documents', () => {
    const checklist = buildDocumentChecklist([
      { fileType: 'government_id', reviewStatus: 'accepted' },
      { fileType: 'proof_of_address', reviewStatus: 'accepted' },
    ]);

    expect(checklist).toEqual([
      { key: 'identity_document', label: 'Identity document', completed: true },
      { key: 'proof_of_address', label: 'Proof of address', completed: true },
    ]);
  });

  it('leaves required checklist items incomplete when matching documents are missing', () => {
    const checklist = buildDocumentChecklist([{ fileType: 'government_id', reviewStatus: 'accepted' }]);

    expect(checklist).toContainEqual({ key: 'identity_document', label: 'Identity document', completed: true });
    expect(checklist).toContainEqual({ key: 'proof_of_address', label: 'Proof of address', completed: false });
  });

  it.each(['pending_review', 'rejected'] as const)('does not count a %s document', (reviewStatus) => {
    const checklist = buildDocumentChecklist([
      { fileType: 'government_id', reviewStatus },
      { fileType: 'proof_of_address', reviewStatus },
    ]);

    expect(checklist.every((item) => !item.completed)).toBe(true);
  });
});
