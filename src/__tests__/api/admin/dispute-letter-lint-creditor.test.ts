import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import { disputes, negativeItems } from '@/db/schema';

const rows = vi.hoisted(() => ({ byTable: new Map<unknown, unknown[]>(), wheres: new Map<unknown, unknown>() }));
vi.mock('@/db/client', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => {
        const node = {
          where(condition: unknown) { rows.wheres.set(table, condition); return node; },
          limit: () => node,
          orderBy: () => node,
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows.byTable.get(table) ?? []).then(resolve),
        };
        return node;
      },
    }),
  },
}));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: vi.fn() }));

// Ciphertext shape that no key here decrypts.
const UNREADABLE = `v3:gone-key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(16)}`;
const LETTER = 'Original Creditor: First Bank\nPlease investigate.';
const params = { params: Promise.resolve({ id: 'dispute-1' }) };

const get = async () => {
  const { GET } = await import('@/app/api/workspace/disputes/[id]/letter/route');
  const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter'), params);
  return (await response.json()).lint;
};
const preview = async () => {
  const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/lint/route');
  const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter/lint', { method: 'POST', body: JSON.stringify({ content: LETTER }) }), params);
  return response.json();
};

beforeEach(() => {
  rows.byTable.clear();
  rows.wheres.clear();
  rows.byTable.set(disputes, [{
    id: 'dispute-1', clientId: 'client-1', negativeItemId: 'item-1', status: 'draft', letterContent: LETTER,
    reasonCodes: '["verification_required"]', creditorName: UNREADABLE, accountNumber: null, bureau: 'experian',
    letterContextSnapshot: null, letterTemplateId: null,
  }]);
});

describe.each([['the letter view', get], ['the lint preview', preview]])('%s of a dispute whose stored creditor cannot be read', (_label, lint) => {
  it("trusts the linked item's original creditor, as saving does", async () => {
    rows.byTable.set(negativeItems, [{ originalCreditor: 'First Bank' }]);

    await expect(lint()).resolves.toMatchObject({ blocked: false, findings: [] });

    const where = new PgDialect().sqlToQuery(rows.wheres.get(negativeItems) as never);
    expect(where.params).toEqual(['item-1', 'client-1']);
  });

  it.each([[null], ['[decryption-failed]']])('stays blocked when the item has no readable original creditor (%s)', async (originalCreditor) => {
    rows.byTable.set(negativeItems, [{ originalCreditor }]);

    const result = await lint();

    expect(result.blocked).toBe(true);
    expect(result.findings.map((finding: { code: string }) => finding.code)).toContain('creditor_unverifiable');
  });
});
