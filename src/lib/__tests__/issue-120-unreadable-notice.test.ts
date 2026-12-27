// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { readableOptionalTextOrNotice, UNREADABLE_OPTIONAL_TEXT, UNREADABLE_REASON_TEXT } from '@/lib/db-encryption';
import { encrypt } from '@/lib/encryption';
import { toEvidenceDocuments } from '@/lib/client-documents/evidence';

const envelope = encrypt('client words')!;
const at = envelope.length - 6;
const broken = envelope.slice(0, at) + (envelope[at] === '0' ? '1' : '0') + envelope.slice(at + 1);

describe('readableOptionalTextOrNotice', () => {
  it('tells a saved value that cannot be read apart from one that was never saved', () => {
    expect(readableOptionalTextOrNotice(null)).toBeNull();
    expect(readableOptionalTextOrNotice(undefined)).toBeNull();
    expect(readableOptionalTextOrNotice('')).toBe('');
    expect(readableOptionalTextOrNotice('typed before encryption')).toBe('typed before encryption');
    expect(readableOptionalTextOrNotice(envelope)).toBe('client words');
    expect(readableOptionalTextOrNotice(broken)).toBe(UNREADABLE_OPTIONAL_TEXT);
    expect(readableOptionalTextOrNotice(broken, UNREADABLE_REASON_TEXT)).toBe(UNREADABLE_REASON_TEXT);
  });

  it('is what the evidence list shows', () => {
    const file = { id: 'd', clientId: 'c', reviewStatus: 'approved', documentType: 'evidence', evidenceType: null, uploadedByKind: 'staff', createdAt: null };
    const [bad, empty] = toEvidenceDocuments([{ ...file, notes: broken }, { ...file, notes: null }] as never, { id: 'c' } as never);
    expect([bad.notes, empty.notes]).toEqual([UNREADABLE_OPTIONAL_TEXT, null]);
  });
});
