import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { creditAccounts, disputeCycles, disputes, inquiryDisputes, negativeItems, personalInfoDisputes } from '@/db/schema';
import { beginReparse, ReparseConflict } from '@/lib/report-reparse';

/** A transaction holding one parsed item that the new parse no longer lists, and the client's disputes. */
function txWith(snapshot: string | null) {
  const rows = (table: unknown, fields: Record<string, unknown> | undefined) => {
    if (table === creditAccounts || table === disputeCycles) return [];
    if (table === negativeItems) return [{ id: 'item-1', creditorName: 'Acme', disposition: 'disputable' }];
    // Only the combined letter's snapshot cites the item: its dispute row names no item itself.
    if (table === disputes && fields && 'snapshot' in fields) return [{ snapshot }];
    return [];
  };
  const tx = {
    select: vi.fn((fields?: Record<string, unknown>) => ({ from: (table: unknown) => queryChain(rows(table, fields)) })),
    delete: vi.fn(() => queryChain([])),
  };
  return tx;
}

const finish = async (tx: ReturnType<typeof txWith>) => (await beginReparse(tx as never, 'report-1', 'client-1')).finish();

describe('re-parse and combined letters', () => {
  it('does not delete an item cited only by a combined letter\'s snapshot', async () => {
    const tx = txWith(JSON.stringify({ items: [{ id: 'item-9' }, { id: 'item-1' }] }));
    await expect(finish(tx)).rejects.toBeInstanceOf(ReparseConflict);
    expect(tx.delete).not.toHaveBeenCalled();
  });

  it.each([JSON.stringify({ items: [{ id: 'item-9' }] }), null, 'not json'])('deletes an item no snapshot cites (%s)', async (snapshot) => {
    const tx = txWith(snapshot);
    await finish(tx);
    expect(tx.delete).toHaveBeenCalledWith(negativeItems);
  });
});

describe('re-parse and personal-information and inquiry rows', () => {
  const previousKey = process.env.ENCRYPTION_KEY;
  beforeAll(() => { process.env.ENCRYPTION_KEY = 'ab'.repeat(32); });
  afterAll(() => {
    if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousKey;
  });

  const inquiry = { id: 'inq-1', clientId: 'client-1', creditReportId: 'report-1', creditorName: 'Acme Auto', bureau: 'equifax', inquiryDate: new Date('2026-05-01T00:00:00.000Z'), inquiryType: 'hard' };
  const address = async (value = '1 Old Road') => {
    const { encrypt } = await import('@/lib/encryption');
    return { id: 'pi-1', clientId: 'client-1', creditReportId: 'report-1', bureau: 'experian', type: 'address', value: encrypt(value) as string };
  };

  /** A transaction over one report's stored typed rows, with what cites them. */
  async function start(stored: { personal?: object[]; inquiries?: object[]; disputeCites?: boolean | string[]; draft?: object[]; snapshot?: string }) {
    const writes: string[] = [];
    const tx = {
      select: (fields?: Record<string, unknown>) => ({ from: (table: unknown) => {
        if (table === personalInfoDisputes) return queryChain(stored.personal ?? []);
        if (table === inquiryDisputes) return queryChain(stored.inquiries ?? []);
        if (table === disputeCycles) return queryChain(stored.draft ? [{ selection: JSON.stringify(stored.draft) }] : []);
        if (table === disputes && fields && 'snapshot' in fields) return queryChain(stored.snapshot ? [{ snapshot: stored.snapshot }] : []);
        if (table === disputes) return queryChain(Array.isArray(stored.disputeCites)
          ? stored.disputeCites.map((itemId) => ({ id: 'dispute-1', itemId }))
          : stored.disputeCites ? [{ id: 'dispute-1', itemId: 'inq-1' }] : []);
        return queryChain([]);
      } }),
      insert: (table: unknown) => { writes.push(table === personalInfoDisputes ? 'insert personal' : 'insert inquiry'); return queryChain([]); },
      update: () => { writes.push('update inquiry'); return queryChain([]); },
      delete: (table: unknown) => { writes.push(table === personalInfoDisputes ? 'delete personal' : 'delete inquiry'); return queryChain([]); },
    };
    return { writes, reparse: await beginReparse(tx as never, 'report-1', 'client-1') };
  }

  it('keeps the id of a personal-information row the new parse still lists, comparing decrypted values', async () => {
    const { writes, reparse } = await start({ personal: [await address()], disputeCites: true });

    await expect(reparse.savePersonalInfo({ id: 'new-id', clientId: 'client-1', creditReportId: 'report-1', bureau: 'experian', type: 'address', value: '1 Old Road' })).resolves.toBe('pi-1');
    await reparse.finish();

    expect(writes).toEqual([]);
  });

  it('keeps the id of an inquiry with the same creditor, bureau and day', async () => {
    const { writes, reparse } = await start({ inquiries: [inquiry], disputeCites: true });

    await expect(reparse.saveInquiries([{ ...inquiry, id: 'new-id', creditorName: 'ACME AUTO' }])).resolves.toEqual(['inq-1']);
    await reparse.finish();

    expect(writes).toEqual(['update inquiry']);
  });

  it.each([
    ['another value', { value: '2 New Road' }],
    ['another bureau', { bureau: 'equifax' }],
    ['another type', { type: 'name' }],
  ])('replaces a personal-information row nothing cites with %s', async (_label, patch) => {
    const { writes, reparse } = await start({ personal: [await address()] });

    await expect(reparse.savePersonalInfo({ id: 'new-id', clientId: 'client-1', creditReportId: 'report-1', bureau: 'experian', type: 'address', value: '1 Old Road', ...patch })).resolves.toBe('new-id');
    await reparse.finish();

    expect(writes).toEqual(['insert personal', 'delete personal']);
  });

  it('keeps one id per row when a report lists the same inquiry twice', async () => {
    const { reparse } = await start({ inquiries: [inquiry, { ...inquiry, id: 'inq-2' }] });

    const ids = await reparse.saveInquiries([{ ...inquiry, id: 'a' }, { ...inquiry, id: 'b' }, { ...inquiry, id: 'c' }]);

    expect(ids).toEqual(['inq-1', 'inq-2', 'c']);
  });

  it.each([
    ['a dispute', { disputeCites: true }],
    ['a draft next-round list', { draft: [{ negativeItemId: 'inq-1', itemKind: 'inquiry', itemId: 'inq-1', bureaus: ['equifax'], reasonCode: 'test', reasonText: 'test', evidenceDocumentIds: [], addedById: 'staff', addedAt: '2026-10-01T00:00:00.000Z' }] }],
    ['a combined letter\'s snapshot', { snapshot: JSON.stringify({ items: [{ id: 'inq-1' }] }) }],
  ])('refuses the replacement when a row the parse no longer lists is cited by %s', async (_label, cites) => {
    const { writes, reparse } = await start({ inquiries: [inquiry], ...cites });

    await expect(reparse.finish()).rejects.toBeInstanceOf(ReparseConflict);
    expect(writes).toEqual([]);
  });

  const soft = { ...inquiry, id: 'inq-2', inquiryType: 'soft' };

  it.each([
    ['in the stored order', ['hard', 'soft'], ['inq-1', 'inq-2']],
    ['the other way round', ['soft', 'hard'], ['inq-2', 'inq-1']],
    ['after a type the report never had', ['other', 'hard'], ['inq-2', 'inq-1']],
  ])('matches inquiries that differ only by type %s', async (_label, types, expected) => {
    const { reparse } = await start({ inquiries: [inquiry, soft] });

    await expect(reparse.saveInquiries(types.map((inquiryType) => ({ ...inquiry, id: `new-${inquiryType}`, inquiryType })))).resolves.toEqual(expected);
  });

  it('matches an inquiry with no date', async () => {
    const { reparse } = await start({ inquiries: [{ ...inquiry, inquiryDate: null }] });

    await expect(reparse.saveInquiries([{ ...inquiry, id: 'new-id', inquiryDate: null }])).resolves.toEqual(['inq-1']);
  });

  it.each([
    ['a dispute', { disputeCites: ['inq-2'] }],
    ['a draft next-round list', { draft: [{ negativeItemId: 'inq-2', itemKind: 'inquiry', itemId: 'inq-2', bureaus: ['equifax'], reasonCode: 'test', reasonText: 'test', evidenceDocumentIds: [], addedById: 'staff', addedAt: '2026-10-01T00:00:00.000Z' }] }],
    ['a letter snapshot', { snapshot: JSON.stringify({ items: [{ id: 'inq-2' }] }) }],
  ])('keeps the duplicate cited by %s when the parse lists only one', async (_label, cites) => {
    const { writes, reparse } = await start({ inquiries: [inquiry, { ...inquiry, id: 'inq-2' }], ...cites });

    await expect(reparse.saveInquiries([{ ...inquiry, id: 'new-id' }])).resolves.toEqual(['inq-2']);
    await reparse.finish();

    expect(writes).toEqual(['update inquiry', 'delete inquiry']);
  });
});
