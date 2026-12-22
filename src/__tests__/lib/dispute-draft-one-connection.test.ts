import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serviceEngagements } from '@/db/schema';

/** Every use of the shared client: with a transaction held, any of them would need a second connection. */
const globalUse = vi.hoisted(() => [] as string[]);
vi.mock('@/db/client', () => ({
  db: new Proxy({}, { get: (_target, key) => () => { globalUse.push(String(key)); throw new Error('global db used'); } }),
}));

const engagement = { id: 'engagement-1', clientId: 'client-1', serviceType: 'credit_restoration', status: 'active' };
let inserted: number;
const tx = {
  select: () => ({
    from: (table: unknown) => {
      const node = {
        where: () => node,
        limit: () => node,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(table === serviceEngagements ? [engagement] : []).then(resolve),
      };
      return node;
    },
  }),
  insert: () => ({ values: async () => { inserted += 1; } }),
};

const input = {
  clientId: 'client-1', bureau: 'experian', disputeReason: 'r', disputeType: 'standard', round: 2, reasonCodes: ['verification_required'],
  policyDecision: { approved: true }, letterContent: 'Letter', generatedByAi: false, items: [{ kind: 'tradeline' }],
};

beforeEach(() => { globalUse.length = 0; inserted = 0; });

describe('createDisputeDraft inside a caller transaction', () => {
  it.each([
    ['a named engagement', 'engagement-1'],
    ['the sole active engagement', null],
  ])('reads and writes only through the transaction with %s', async (_label, serviceEngagementId) => {
    const { createDisputeDraft } = await import('@/lib/disputes/create-and-submit');

    const draft = await createDisputeDraft({ ...input, serviceEngagementId } as never, tx as never);

    expect(globalUse).toEqual([]);
    expect(draft.serviceEngagementId).toBe('engagement-1');
    expect(inserted).toBe(2);
  });
});
