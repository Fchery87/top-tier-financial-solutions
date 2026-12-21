import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';
import { setServerLogSinkForTests } from '@/lib/server-logger';

vi.mock('server-only', () => ({}));

const dbMock = vi.hoisted(() => ({ select: vi.fn(), insert: vi.fn(), update: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));

const ADDRESS = { normalizedName: 'Midland Funding', entityType: 'collector' as const, street: '350 Camino De La Reina', city: 'San Diego', state: 'CA', zip: '92108', notes: null };

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '07'.repeat(32);
});

beforeEach(() => {
  vi.resetAllMocks();
  setServerLogSinkForTests(undefined);
});

describe('creditor address store', () => {
  it('escapes LIKE wildcards in a search', async () => {
    const { escapeLikePattern, listCreditorAddresses } = await import('@/lib/creditor-address-store');
    expect(escapeLikePattern('50%_off\\x')).toBe('50\\%\\_off\\\\x');

    const chain = queryChain([]);
    dbMock.select.mockReturnValueOnce(chain);
    await listCreditorAddresses('100%_');
    const query = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0] as SQL);
    expect(query.params).toEqual(['%100\\%\\_%']);
  });

  it('returns an empty street and logs a warning, never the ciphertext, when decryption fails', async () => {
    const { encrypt } = await import('@/lib/encryption');
    const stored = encrypt('350 Camino De La Reina') ?? '';
    // Flip one bit of the last ciphertext hex digit: a different digit, still valid hex, so the format is intact and
    // only authentication fails.
    const flipped = (Number.parseInt(stored.slice(-1), 16) ^ 1).toString(16);
    const broken = `${stored.slice(0, -1)}${flipped}`;
    expect(broken).not.toBe(stored);
    expect(broken).toMatch(/^v3:[^:]+:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    const events: Array<Record<string, unknown>> = [];
    setServerLogSinkForTests((event) => events.push(event as unknown as Record<string, unknown>));
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'addr-1', normalizedName: 'midland funding', entityType: 'collector', street: broken, city: 'San Diego', state: 'CA', zip: '92108' }]));
    const { listCreditorAddresses } = await import('@/lib/creditor-address-store');

    const [row] = await listCreditorAddresses();

    expect(row.street).toBe('');
    expect(events).toContainEqual(expect.objectContaining({ level: 'warn', event: 'server.lib.creditor_address.decrypt_failed', resourceId: 'addr-1' }));
    expect(JSON.stringify([row, events])).not.toContain(broken);
  });

  it('decrypts a stored street and passes legacy plaintext through', async () => {
    const { encrypt } = await import('@/lib/encryption');
    dbMock.select.mockReturnValueOnce(queryChain([
      { id: 'a', normalizedName: 'a', street: encrypt('1 Main St') },
      { id: 'b', normalizedName: 'b', street: '2 Plain St' },
    ]));
    const { listCreditorAddresses } = await import('@/lib/creditor-address-store');

    expect((await listCreditorAddresses()).map(row => row.street)).toEqual(['1 Main St', '2 Plain St']);
  });

  it.each([
    ['a driver error', { code: '23505' }],
    ['a wrapped driver error', Object.assign(new Error('Failed query'), { cause: { code: '23505' } })],
  ])('turns a unique-index violation (%s) into a DuplicateCreditorAddressError on create and update', async (_label, failure) => {
    dbMock.insert.mockReturnValue({ values: () => ({ returning: () => Promise.reject(failure) }) });
    dbMock.update.mockReturnValue({ set: () => ({ where: () => ({ returning: () => Promise.reject(failure) }) }) });
    const { createCreditorAddress, updateCreditorAddress, DuplicateCreditorAddressError } = await import('@/lib/creditor-address-store');

    await expect(createCreditorAddress(ADDRESS)).rejects.toBeInstanceOf(DuplicateCreditorAddressError);
    await expect(updateCreditorAddress('addr-1', ADDRESS)).rejects.toBeInstanceOf(DuplicateCreditorAddressError);
  });

  it('rethrows other database errors unchanged', async () => {
    const failure = new Error('connection reset');
    dbMock.insert.mockReturnValue({ values: () => ({ returning: () => Promise.reject(failure) }) });
    const { createCreditorAddress } = await import('@/lib/creditor-address-store');

    await expect(createCreditorAddress(ADDRESS)).rejects.toBe(failure);
  });
});
