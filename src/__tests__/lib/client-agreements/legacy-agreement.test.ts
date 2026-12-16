import { describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { resolveLegacyAgreementFallback } from '@/lib/client-agreements/legacy-agreement';

const created = new Date('2026-01-01T00:00:00.000Z');
const signed = new Date('2026-02-01T00:00:00.000Z');

describe('resolveLegacyAgreementFallback', () => {
  it('never borrows an older signed agreement when the engagement has a linked (for example pending) fee terms row', async () => {
    const select = vi.fn()
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }])) // sole active engagement
      .mockReturnValueOnce(queryChain([{ id: 'terms-1' }])); // fee terms row exists (linked to the pending agreement)

    const result = await resolveLegacyAgreementFallback({ select } as never, { clientId: 'client-1', engagementId: 'eng-1', engagementCreatedAt: created });

    expect(result).toEqual({ agreement: null });
    expect(select).toHaveBeenCalledTimes(2); // the unlinked signed-agreement lookup is never reached
  });

  it('still serves a genuinely unlinked legacy engagement', async () => {
    const agreement = { id: 'agr-1', signedAt: signed, cancellationDeadline: null, cancelledAt: null, feeTermsSnapshot: '' };
    const select = vi.fn()
      .mockReturnValueOnce(queryChain([{ id: 'eng-1' }]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([agreement]));

    const result = await resolveLegacyAgreementFallback({ select } as never, { clientId: 'client-1', engagementId: 'eng-1', engagementCreatedAt: created });

    expect(result.agreement).toEqual(agreement);
  });
});
