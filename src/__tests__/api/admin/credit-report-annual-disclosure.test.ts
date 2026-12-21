import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const dbMock = vi.hoisted(() => ({ transaction: vi.fn() }));
const capabilityMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: capabilityMock }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: auditMock }));

let found: Array<{ isAnnualDisclosure: boolean }>;
let updates: Array<Record<string, unknown>>;
let lookups: SQL[];
const tx = {
  select: () => ({ from: () => ({ where: (condition: SQL) => { lookups.push(condition); return { limit: () => ({ for: async () => found }), orderBy: () => ({ for: async () => [] }) }; } }) }),
  update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { updates.push(values); } }) }),
};

const patch = async (body: unknown) => {
  const { PATCH } = await import('@/app/api/workspace/credit-reports/[id]/route');
  return PATCH(
    new NextRequest('http://localhost/api/workspace/credit-reports/report-1', { method: 'PATCH', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: 'report-1' }) },
  );
};

describe('PATCH /api/workspace/credit-reports/[id] annual disclosure', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    found = [{ isAnnualDisclosure: false }];
    updates = [];
    lookups = [];
    capabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com' });
    dbMock.transaction.mockImplementation(async (callback: (executor: typeof tx) => unknown) => callback(tx));
  });

  it('requires disputes:write', async () => {
    capabilityMock.mockResolvedValue(null);
    const response = await patch({ client_id: 'client-1', is_annual_disclosure: true });
    expect(response.status).toBe(403);
    expect(capabilityMock).toHaveBeenCalledWith('disputes:write');
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it.each([{}, { client_id: 'client-1' }, { client_id: 'client-1', is_annual_disclosure: 'yes' }])('refuses the body %j with 400', async (body) => {
    expect((await patch(body)).status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("answers 404 for another client's report and writes nothing", async () => {
    found = [];
    const response = await patch({ client_id: 'client-2', is_annual_disclosure: true });
    expect(response.status).toBe(404);
    // The lookup is scoped by both the report id and the client.
    const { params } = new PgDialect().sqlToQuery(lookups[0]);
    expect(params).toEqual(['report-1', 'client-2']);
    expect(updates).toEqual([]);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it.each([[false, true], [true, false]])('changes %s to %s and audits it in the same transaction', async (from, to) => {
    found = [{ isAnnualDisclosure: from }];
    const response = await patch({ client_id: 'client-1', is_annual_disclosure: to });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'report-1', is_annual_disclosure: to });
    expect(updates).toEqual([{ isAnnualDisclosure: to }]);
    expect(auditMock).toHaveBeenCalledWith(tx, {
      actorUserId: 'staff-1',
      action: 'credit_report.annual_disclosure_changed',
      subjectType: 'credit_report',
      subjectId: 'report-1',
      metadata: { clientId: 'client-1', from, to, extendedDisputes: 0 },
    });
  });

  it('writes and audits nothing when the value is unchanged', async () => {
    const response = await patch({ client_id: 'client-1', is_annual_disclosure: false });
    expect(response.status).toBe(200);
    expect(updates).toEqual([]);
    expect(auditMock).not.toHaveBeenCalled();
  });
});
