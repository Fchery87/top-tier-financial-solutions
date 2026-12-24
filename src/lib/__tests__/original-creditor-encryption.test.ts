// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

import {
  decryptCreditAccountData, decryptNegativeItemData, encryptCreditAccountData, encryptCreditorName, encryptNegativeItemData,
} from '@/lib/db-encryption';
import { loadDisputeOriginalCreditor } from '@/lib/disputes/original-creditor';
import { lintGeneratedLetter } from '@/lib/letter-lint';

beforeAll(() => { vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32)); });
afterAll(() => { vi.unstubAllEnvs(); });

describe('original creditor at rest', () => {
  it.each([
    ['credit account', encryptCreditAccountData, decryptCreditAccountData],
    ['negative item', encryptNegativeItemData, decryptNegativeItemData],
  ])('is encrypted and read back on a %s', (_name, encryptRow, decryptRow) => {
    const stored = encryptRow({ creditorName: 'Agency', originalCreditor: 'First Bank' });
    expect(String(stored.originalCreditor)).toMatch(/^v3:/);
    expect(decryptRow(stored)).toMatchObject({ creditorName: 'Agency', originalCreditor: 'First Bank' });
    // Rows saved before the change are plain text; an absent creditor stays absent.
    expect(decryptRow({ originalCreditor: 'First Bank' })).toEqual({ originalCreditor: 'First Bank' });
    expect(encryptRow({ creditorName: 'Agency', originalCreditor: null }).originalCreditor).toBeNull();
  });

  it('reaches the letter check readable', async () => {
    dbMock.select.mockReturnValue(queryChain([{ originalCreditor: encryptCreditorName('First Bank') }]));
    expect(await loadDisputeOriginalCreditor({ clientId: 'c-1', negativeItemId: 'i-1' })).toBe('First Bank');
  });

  it('blocks a letter that would print a value that could not be read', () => {
    const lint = lintGeneratedLetter('Original Creditor: [decryption-failed]', { reasonCodes: [], items: [{ creditorName: 'Agency' }] });
    expect(lint.blocked).toBe(true);
    expect(lint.findings.map((finding) => finding.code)).toContain('unreadable_value');
  });
});
