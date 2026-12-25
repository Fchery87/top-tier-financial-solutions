import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { creditReports, disputes, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
import { createTableDb, type RenderedWhere } from '@/__tests__/fixtures/table-db';

const holder = vi.hoisted(() => ({ db: null as unknown }));
const auditMock = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: auditMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: vi.fn() }));
vi.mock('@/lib/settings-service', () => ({ upsertJsonSetting: vi.fn() }));

const SENT = new Date('2026-10-01T12:00:00.000Z');
// Calendar days, as calculateDisputeDeadlines adds them.
const day = (n: number) => { const date = new Date(SENT); date.setDate(date.getDate() + n); return date; };

const UNANSWERED = '"disputes"."response_received_at" is null';

/** Evaluates the client scope, the id lists, the unanswered clauses and the runner's "ready to escalate" date. */
function filter(table: unknown, rows: Record<string, unknown>[], { sql, params }: RenderedWhere) {
  const has = (value: unknown) => params.includes(value as string);
  if (table === creditReports) return rows.filter((row) => has(row.id) && has(row.clientId));
  if (table === negativeItems || table === inquiryDisputes || table === personalInfoDisputes) {
    return rows.filter((row) => has(row.clientId) && (has(row.itemId) || has(row.reportId)));
  }
  if (table !== disputes) return rows;
  const ready = /"disputes"\."escalation_ready_at" <= \$(\d+)/.exec(sql);
  return rows.filter((row) => {
    if (ready && !(row.escalationReadyAt && (row.escalationReadyAt as Date) <= new Date(params[Number(ready[1]) - 1] as string))) return false;
    if (/"disputes"\."id" = /.test(sql)) return has(row.id);
    if (/"disputes"\."client_id" = /.test(sql) && !has(row.clientId)) return false;
    if (sql.includes(UNANSWERED) && row.responseReceivedAt) return false;
    if (sql.includes('"disputes"."outcome" is null') && row.outcome) return false;
    if (sql.includes('"disputes"."sent_at" is not null') && !row.sentAt) return false;
    if (sql.includes('"disputes"."status" in') && !has(row.status)) return false;
    return true;
  });
}

const dispute = (id: string, extra: Record<string, unknown> = {}) => ({
  id, clientId: 'client-1', status: 'sent', sentAt: SENT, outcome: null, responseReceivedAt: null, escalationPath: 'bureau',
  responseDeadline: day(30), escalationReadyAt: day(35), negativeItemId: 'item-1', itemKind: 'tradeline', itemId: 'item-1',
  letterContextSnapshot: null, round: 1, bureau: 'experian', disputeCycleId: null, escalationHistory: null, ...extra,
});
const combined = (id: string, items: Array<{ id?: string; kind: string }>, extra: Record<string, unknown> = {}) =>
  dispute(id, { negativeItemId: null, itemKind: null, itemId: null, letterContextSnapshot: JSON.stringify({ version: 1, items }), ...extra });

let store: ReturnType<typeof createTableDb>;
function seed(rows: Record<string, unknown>[], annual = false) {
  store.tables.set(disputes, rows);
  store.tables.set(creditReports, [{ id: 'report-1', clientId: 'client-1', isAnnualDisclosure: annual }]);
}

beforeEach(() => {
  auditMock.mockReset();
  store = createTableDb(filter);
  holder.db = store.db;
  const item = (itemId: string, reportId: string, isAnnualDisclosure: boolean, clientId = 'client-1') => ({ itemId, reportId, isAnnualDisclosure, clientId });
  store.tables.set(negativeItems, [item('item-1', 'report-1', true), item('item-other', 'report-2', false), item('item-foreign', 'report-1', true, 'client-2')]);
  store.tables.set(inquiryDisputes, [item('inquiry-1', 'report-1', true)]);
  store.tables.set(personalInfoDisputes, [item('personal-1', 'report-1', true)]);
});
afterEach(() => vi.useRealTimers());

const turn = async (isAnnualDisclosure: boolean) => {
  const { setAnnualDisclosure } = await import('@/lib/credit-reports/annual-disclosure-store');
  return setAnnualDisclosure({ reportId: 'report-1', clientId: 'client-1', isAnnualDisclosure, actorUserId: 'staff-1' });
};
const row = (id: string) => store.tables.get(disputes)!.find((entry) => entry.id === id)!;

describe('resolving which disputes sit on an annual disclosure', () => {
  const resolve = async (value: Record<string, unknown>) => {
    const { isAnnualDisclosureDispute } = await import('@/lib/disputes/annual-disclosure');
    return isAnnualDisclosureDispute(store.db as never, value as never);
  };

  it('resolves a single-item letter from its negative item', async () => {
    await expect(resolve(dispute('d'))).resolves.toBe(true);
    await expect(resolve(dispute('d', { negativeItemId: 'item-other', itemId: 'item-other' }))).resolves.toBe(false);
  });

  it.each([
    ['tradeline', 'item-1'], ['inquiry', 'inquiry-1'], ['personal_info', 'personal-1'], ['personal', 'personal-1'],
  ])('resolves a combined letter from a recorded %s id, with any annual report winning', async (kind, id) => {
    await expect(resolve(combined('d', [{ kind: 'tradeline', id: 'item-other' }, { kind, id }]))).resolves.toBe(true);
  });

  it("never reads another client's item", async () => {
    await expect(resolve(combined('d', [{ kind: 'tradeline', id: 'item-foreign' }]))).resolves.toBe(false);
  });

  it('keeps the ordinary clock for an older combined letter with no recorded ids', async () => {
    await expect(resolve(combined('d', [{ kind: 'tradeline' }]))).resolves.toBe(false);
    await expect(resolve(dispute('d', { negativeItemId: null, itemId: null, itemKind: null }))).resolves.toBe(false);
  });
});

describe('turning annual disclosure on or off', () => {
  it('extends sent, unanswered disputes on the report, single and combined, and audits the count', async () => {
    seed([
      dispute('single'),
      combined('combined', [{ kind: 'tradeline', id: 'item-other' }, { kind: 'inquiry', id: 'inquiry-1' }]),
      dispute('elsewhere', { negativeItemId: 'item-other', itemId: 'item-other' }),
      combined('legacy', [{ kind: 'tradeline' }]),
      // The escalation runner selects responded disputes with no recorded receipt, too.
      dispute('responded', { status: 'responded' }),
    ]);

    await expect(turn(true)).resolves.toBe(true);

    // The report, then its disputes, are locked before either changes.
    expect(store.locks).toEqual([{ table: creditReports, strength: 'update' }, { table: disputes, strength: 'update' }]);
    for (const id of ['single', 'combined', 'responded']) {
      expect(row(id).responseDeadline).toEqual(day(45));
      expect(row(id).escalationReadyAt).toEqual(day(50));
    }
    for (const id of ['elsewhere', 'legacy']) {
      expect(row(id).responseDeadline).toEqual(day(30));
      expect(row(id).escalationReadyAt).toEqual(day(35));
    }
    expect(auditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      metadata: { clientId: 'client-1', from: false, to: true, extendedDisputes: 3 },
    }));
  });

  it('leaves answered, escalated and unsent disputes alone and never shortens a date', async () => {
    seed([
      dispute('answered', { responseReceivedAt: day(10) }),
      dispute('outcome', { outcome: 'verified' }),
      dispute('escalated', { status: 'escalated' }),
      dispute('unsent', { status: 'ready', sentAt: null }),
      dispute('later', { responseDeadline: day(90), escalationReadyAt: day(95) }),
    ]);

    await turn(true);

    expect(store.updates.filter((update) => update.table === disputes)).toEqual([]);
    expect(auditMock.mock.calls[0][1].metadata.extendedDisputes).toBe(0);
  });

  it('changes no dispute date when turned off', async () => {
    seed([dispute('single', { responseDeadline: day(45), escalationReadyAt: day(50) })], true);

    await turn(false);

    expect(store.updates.filter((update) => update.table === disputes)).toEqual([]);
    expect(row('single').responseDeadline).toEqual(day(45));
    expect(auditMock.mock.calls[0][1].metadata).toEqual({ clientId: 'client-1', from: true, to: false, extendedDisputes: 0 });
  });

  it('repairs a report that was already flagged, and extends nothing the next time', async () => {
    seed([dispute('single')], true);

    await turn(true);
    expect(row('single').escalationReadyAt).toEqual(day(50));
    expect(auditMock.mock.calls[0][1].metadata).toEqual({ clientId: 'client-1', from: true, to: true, extendedDisputes: 1 });

    const written = store.updates.length;
    await turn(true);
    expect(store.updates).toHaveLength(written);
    expect(auditMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the escalation runner off an extended dispute at day 36', async () => {
    // A combined letter the runner counts (as skipped) whenever it selects it.
    seed([combined('combined', [{ kind: 'tradeline', id: 'item-1' }])]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(day(36));
    const { runDisputeEscalationAutomation } = await import('@/lib/dispute-escalation-runner');
    expect((await runDisputeEscalationAutomation({ dryRun: true })).skipped).toBe(1);

    await turn(true);

    expect((await runDisputeEscalationAutomation({ dryRun: true })).skipped).toBe(0);
  });
});

describe('PUT no_response on a combined letter', () => {
  it('waits the 45-day clock', async () => {
    seed([combined('combined', [{ kind: 'tradeline', id: 'item-1' }])], true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(day(40));
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');

    const response = await PUT(
      new NextRequest('http://localhost/api/workspace/disputes/combined', { method: 'PUT', body: JSON.stringify({ outcome: 'no_response' }) }),
      { params: Promise.resolve({ id: 'combined' }) },
    );

    expect(response.status).toBe(400);
  });
});
