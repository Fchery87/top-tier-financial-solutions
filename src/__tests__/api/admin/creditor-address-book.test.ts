// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// The routes and the real store run over an in-memory table that keeps the unique (name, entity type) rule.
type Row = Record<string, unknown> & { id: string };
const table = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown> & { id: string }> }));
const audit = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => {
  const params = (condition: unknown) => condition ? new PgDialect().sqlToQuery(condition as SQL).params : [];
  const taken = (candidate: Row) => table.rows.some((row) => row.id !== candidate.id && row.normalizedName === candidate.normalizedName && row.entityType === candidate.entityType);
  const refuseDuplicate = (candidate: Row) => {
    // Drizzle wraps the driver error, so the code sits on the cause.
    if (taken(candidate)) throw Object.assign(new Error('Failed query'), { cause: { code: '23505' } });
  };
  return {
    db: {
      select: () => ({ from: () => ({ where: (condition: unknown) => {
        const [pattern] = params(condition) as string[];
        const found = table.rows.filter((row) => !pattern || String(row.normalizedName).includes(pattern.replace(/^%|%$/g, '')));
        return {
          orderBy: async () => [...found].sort((a, b) => String(a.normalizedName).localeCompare(String(b.normalizedName))),
          limit: async () => found.slice(0, 1),
        };
      } }) }),
      insert: () => ({ values: (values: Row) => ({ returning: async () => { refuseDuplicate(values); table.rows.push({ ...values }); return [values]; } }) }),
      update: () => ({ set: (values: Row) => ({ where: (condition: unknown) => ({ returning: async () => {
        const row = table.rows.find((candidate) => candidate.id === params(condition)[0]);
        if (!row) return [];
        const next = { ...row, ...values, id: row.id };
        refuseDuplicate(next);
        Object.assign(row, next);
        return [{ ...row }];
      } }) }) }),
      delete: () => ({ where: (condition: unknown) => ({ returning: async () => {
        const index = table.rows.findIndex((row) => row.id === params(condition)[0]);
        return index < 0 ? [] : table.rows.splice(index, 1).map((row) => ({ id: row.id }));
      } }) }),
    },
  };
});
vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(async () => ({ id: 'admin-1' })) }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: audit }));

const previousKey = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = '07'.repeat(32); });
afterAll(() => {
  if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousKey;
});
beforeEach(() => { table.rows = []; audit.mockClear(); });

const BODY = { normalizedName: '  Midland   Funding ', entityType: 'collector', street: '350 Camino De La Reina', city: 'San Diego', state: 'CA', zip: '92108', notes: null };
const url = 'http://localhost/api/workspace/creditor-addresses';
const json = (method: string, body?: unknown) => new NextRequest(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const routes = async () => ({ ...(await import('@/app/api/workspace/creditor-addresses/route')), ...(await import('@/app/api/workspace/creditor-addresses/[id]/route')) });

describe('creditor address book CRUD', () => {
  it('creates, lists, searches, updates and deletes, with the street encrypted at rest', async () => {
    const { GET, POST, PUT, DELETE } = await routes();

    const created = await (await POST(json('POST', BODY))).json();
    expect(created.address).toMatchObject({ normalizedName: 'midland funding', street: '350 Camino De La Reina' });
    expect(table.rows[0].street).not.toContain('Camino');

    await POST(json('POST', { ...BODY, normalizedName: 'Acme Bank', entityType: 'furnisher' }));
    const listed = await (await GET(json('GET'))).json();
    expect(listed.addresses.map((row: Row) => [row.normalizedName, row.street])).toEqual([
      ['acme bank', '350 Camino De La Reina'],
      ['midland funding', '350 Camino De La Reina'],
    ]);
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'creditor_addresses.read' }));
    const searched = await (await GET(new NextRequest(`${url}?search=midland`))).json();
    expect(searched.addresses).toHaveLength(1);

    const updated = await PUT(json('PUT', { ...BODY, street: '1 New Street' }), at(created.address.id));
    expect((await updated.json()).address.street).toBe('1 New Street');
    expect(table.rows[0].street).not.toContain('New Street');

    expect((await DELETE(json('DELETE'), at(created.address.id))).status).toBe(200);
    expect(table.rows).toHaveLength(1);
  });

  it('refuses a second address for the same name however it is typed, on create and on update', async () => {
    const { POST, PUT } = await routes();
    await POST(json('POST', BODY));
    expect((await POST(json('POST', { ...BODY, normalizedName: 'MIDLAND FUNDING' }))).status).toBe(409);
    const other = await (await POST(json('POST', { ...BODY, normalizedName: 'Acme Bank' }))).json();
    expect((await PUT(json('PUT', BODY), at(other.address.id))).status).toBe(409);
    expect(table.rows).toHaveLength(2);
  });

  it('answers 404 for an update or delete of an unknown id', async () => {
    const { PUT, DELETE } = await routes();
    expect((await PUT(json('PUT', BODY), at('nope'))).status).toBe(404);
    expect((await DELETE(json('DELETE'), at('nope'))).status).toBe(404);
  });

  it('finds an address by name for a letter, and returns no ciphertext for a street it cannot decrypt', async () => {
    const { POST, GET } = await routes();
    await POST(json('POST', BODY));
    const { findCreditorAddress } = await import('@/lib/creditor-address-store');
    await expect(findCreditorAddress('midland funding')).resolves.toMatchObject({ street: '350 Camino De La Reina' });
    table.rows[0].street = `${String(table.rows[0].street).slice(0, -4)}AAAA`;
    expect((await (await GET(json('GET'))).json()).addresses[0].street).toBe('');
  });
});
