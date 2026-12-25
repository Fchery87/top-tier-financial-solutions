import { describe, expect, it } from 'vitest';
import { buildLetterLintContextForDispute } from '@/lib/letter-lint-context';
import { DECRYPTION_FAILED } from '@/lib/db-encryption';
import { lintGeneratedLetter } from '@/lib/letter-lint';

describe('buildLetterLintContextForDispute', () => {
  it('uses a valid persisted snapshot before legacy dispute fields', () => {
    const context = buildLetterLintContextForDispute({
      reasonCodes: ['legacy_reason'],
      creditorName: 'Legacy Creditor',
      accountNumber: '****9999',
      bureau: 'experian',
      letterContextSnapshot: JSON.stringify({
        reasonCodes: ['snapshot_reason'],
        items: [{ creditorName: 'Snapshot Creditor', accountNumber: '****1111', bureau: 'transunion' }],
        identityTheftFlag: true,
      }),
    });

    expect(context).toEqual({
      reasonCodes: ['snapshot_reason'],
      items: [{ creditorName: 'Snapshot Creditor', accountNumber: '****1111', bureau: 'transunion' }],
      identityTheftFlag: true,
    });
  });

  it('falls back to legacy fields when no valid snapshot is available', () => {
    const context = buildLetterLintContextForDispute({
      reasonCodes: ['not_mine'],
      creditorName: 'Legacy Creditor',
      accountNumber: '****9999',
      bureau: 'experian',
      letterContextSnapshot: '{bad json',
    });

    expect(context.items[0]).toMatchObject({
      creditorName: 'Legacy Creditor',
      accountNumber: '****9999',
      bureau: 'experian',
    });
    expect(context.reasonCodes).toEqual(['not_mine']);
  });

  it('rejects snapshots containing unvalidated values', () => {
    const context = buildLetterLintContextForDispute({
      reasonCodes: ['fallback'],
      creditorName: 'Fallback Creditor',
      letterContextSnapshot: JSON.stringify({ reasonCodes: [42], items: [] }),
    });

    expect(context.reasonCodes).toEqual(['fallback']);
    expect(context.items[0]?.creditorName).toBe('Fallback Creditor');
  });
});

describe('a stored creditor name that cannot be read', () => {
  // Ciphertext shape that no key here decrypts.
  const UNREADABLE = `v3:gone-key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(16)}`;
  const LETTER = 'Creditor Name: Unrelated Bank\nPlease investigate.';
  const lint = (input: Partial<Parameters<typeof buildLetterLintContextForDispute>[0]>) =>
    lintGeneratedLetter(LETTER, buildLetterLintContextForDispute({ reasonCodes: ['verification_required'], ...input }));
  const snapshot = (item: Record<string, unknown>) => JSON.stringify({ reasonCodes: ['verification_required'], items: [item] });

  it.each([
    ['with no snapshot', {}],
    ['with a snapshot that names no creditor', { letterContextSnapshot: snapshot({ accountNumber: '****1111' }) }],
  ])('blocks the letter with fixed text and no ciphertext, %s', (_label, extra) => {
    const result = lint({ storedCreditorName: UNREADABLE, ...extra });
    expect(result.blocked).toBe(true);
    expect(result.findings).toContainEqual(expect.objectContaining({ code: 'creditor_unverifiable', severity: 'block' }));
    expect(JSON.stringify(result)).not.toContain('gone-key');
  });

  it('still checks against a valid snapshot or another trusted creditor', () => {
    for (const extra of [{ letterContextSnapshot: snapshot({ creditorName: 'Unrelated Bank' }) }, { originalCreditor: 'Unrelated Bank' }, { creditorName: 'Unrelated Bank' }]) {
      expect(lint({ storedCreditorName: UNREADABLE, ...extra }).findings.map((finding) => finding.code)).toEqual([]);
    }
  });

  it('does not count the unreadable placeholder in a snapshot or item name as a creditor', () => {
    const PLACEHOLDER = '[decryption-failed]';
    for (const input of [
      { storedCreditorName: UNREADABLE, letterContextSnapshot: snapshot({ creditorName: PLACEHOLDER }) },
      { storedCreditorName: UNREADABLE, creditorName: PLACEHOLDER, originalCreditor: PLACEHOLDER },
      // Never widens the check either: with nothing stored, a placeholder still means the creditor is unknown.
      { storedCreditorName: null, letterContextSnapshot: snapshot({ creditorName: PLACEHOLDER }) },
    ]) {
      expect(lint(input).findings.map((finding) => finding.code)).toEqual(['creditor_unverifiable']);
    }
  });

  it('changes nothing for a dispute that never had a creditor name, and reads a legacy plaintext one', () => {
    expect(lint({ storedCreditorName: null }).findings).toEqual([]);
    expect(lint({ storedCreditorName: 'Acme Bank' }).findings.map((finding) => finding.code)).toEqual(['unknown_creditor']);
  });

  it('falls back to the readable stored name when the snapshot has no readable creditor', () => {
    const context = buildLetterLintContextForDispute({
      reasonCodes: ['not_mine'],
      storedCreditorName: 'Acme Bank',
      letterContextSnapshot: JSON.stringify({ reasonCodes: ['not_mine'], items: [{ creditorName: DECRYPTION_FAILED, bureau: 'experian' }] }),
    });
    expect(context.items.map((item) => item.creditorName)).toEqual(['Acme Bank']);
    expect(context.creditorUnverifiable).toBeFalsy();
  });

  describe('account numbers that cannot be read', () => {
    const context = (items: object[], accountNumber?: string) => buildLetterLintContextForDispute({
      reasonCodes: ['not_mine'],
      storedCreditorName: 'Acme Bank',
      accountNumber,
      letterContextSnapshot: JSON.stringify({ reasonCodes: ['not_mine'], items }),
    });
    const codes = (value: ReturnType<typeof context>) => lintGeneratedLetter('Please verify my Acme Bank account ****9999.', value).findings.map((finding) => finding.code);

    it('blocks the letter rather than skip the check, even when another account can be read', () => {
      const alone = context([{ creditorName: 'Acme Bank', accountNumber: DECRYPTION_FAILED }]);
      expect(alone.items[0].accountNumber).toBeUndefined();
      expect(codes(alone)).toContain('account_unverifiable');
      expect(codes(context([{ creditorName: 'Acme Bank', accountNumber: DECRYPTION_FAILED }, { creditorName: 'Other', accountNumber: '****9999' }], '****9999'))).toContain('account_unverifiable');
    });

    it('uses the dispute\'s own number for a letter about one account', () => {
      const repaired = context([{ creditorName: 'Acme Bank', accountNumber: DECRYPTION_FAILED }], '****1234');
      expect(repaired.items[0].accountNumber).toBe('****1234');
      expect(codes(repaired)).toEqual(['unknown_account_number']);
    });

    it('does not block an item that never had a number', () => {
      expect(codes(context([{ creditorName: 'Acme Bank' }]))).not.toContain('account_unverifiable');
    });
  });

  it('keeps the readable creditor of a combined letter and drops the unreadable one', () => {
    const context = buildLetterLintContextForDispute({
      reasonCodes: ['not_mine'],
      storedCreditorName: 'Other Stored Name',
      letterContextSnapshot: JSON.stringify({ reasonCodes: ['not_mine'], items: [{ creditorName: DECRYPTION_FAILED }, { creditorName: 'Midland Funding' }] }),
    });
    expect(context.items.map((item) => item.creditorName)).toEqual([undefined, 'Midland Funding']);
    expect(context.creditorUnverifiable).toBeFalsy();
  });
});
