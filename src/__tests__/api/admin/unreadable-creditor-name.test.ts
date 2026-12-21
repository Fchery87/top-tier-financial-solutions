import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { clients, disputes } from '@/db/schema';
import { createTableDb } from '@/__tests__/fixtures/table-db';

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));

// Shaped like ciphertext, and no key can open it.
const UNREADABLE = `${'a'.repeat(32)}:${'b'.repeat(32)}`;
const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});

describe('an unreadable disputes.creditor_name', () => {
  beforeEach(() => {
    const store = createTableDb();
    holder.db = store.db;
    const row = { id: 'dispute-1', clientId: 'client-1', bureau: 'experian', status: 'draft', disputeReason: 'Not mine', creditorName: UNREADABLE, createdAt: new Date() };
    // The list route joins the client; search and the client tab read flat rows.
    store.tables.set(disputes, [{ ...row, dispute: row, client: null, clientFirstName: 'Jane', clientLastName: 'Client' }]);
    store.tables.set(clients, []);
  });

  it('is null in the disputes list', async () => {
    const { GET } = await import('@/app/api/workspace/disputes/route');
    const body = await (await GET(new NextRequest('http://localhost/api/workspace/disputes'))).json();
    expect(body.disputes[0].creditor_name).toBeNull();
  });

  it('is null in the client disputes tab', async () => {
    const { loadClientCreditDataFor } = await import('@/lib/client-workspace/loaders');
    const data = await loadClientCreditDataFor('client-1');
    expect(data.disputes[0].creditor_name).toBeNull();
  });

  it('is not shown by workspace search', async () => {
    const { GET } = await import('@/app/api/workspace/search/route');
    const response = await GET(new NextRequest('http://localhost/api/workspace/search?q=not%20mine'));
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain('dispute-1');
    expect(text).not.toContain('decryption-failed');
  });
});
