import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'staff-1' })) }));

const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});

const row = (creditorName: string | null) => ({ creditorName, methodology: 'factual', itemType: 'collection', outcome: 'deleted' });

describe('readers of dispute_outcomes.creditor_name', () => {
  it('groups encrypted, legacy plaintext and unreadable rows by the readable name', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const broken = `${String(encrypt('Other Bank')).slice(0, -4)}AAAA`;
    // Two encryptions of one name differ, so grouping on the stored value would split the creditor.
    const rows = [row(encrypt('Acme Bank')), row(encrypt('Acme Bank')), row('Acme Bank'), row(broken), row(null)];
    dbMock.select.mockReturnValue(queryChain(rows));
    const { GET } = await import('@/app/api/workspace/disputes/insights/creditor-strategies/route');

    const text = await (await GET()).text();

    expect(text).not.toContain('v3:');
    expect(text).not.toContain('decryption-failed');
    const { loadCreditorOutcomeRows } = await import('@/lib/creditor-outcomes');
    expect((await loadCreditorOutcomeRows()).map((outcome) => outcome.creditorName)).toEqual(['Acme Bank', 'Acme Bank', 'Acme Bank', null, null]);
  });

  it.each(['auto-select', 'triage', 'insights/creditor-strategies'])('%s reads outcomes only through the decrypting loader', (route) => {
    const source = readFileSync(path.join(process.cwd(), `src/app/api/workspace/disputes/${route}/route.ts`), 'utf8');
    expect(source).toContain('loadCreditorOutcomeRows');
    expect(source).not.toContain('disputeOutcomes');
  });
});
