// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({ value: [] as unknown[] | Error }));
const limit = vi.hoisted(() => vi.fn(async () => {
  if (rows.value instanceof Error) throw rows.value;
  return rows.value;
}));

vi.mock('@/db/client', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) },
}));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
// The suite-wide setup fakes this module; this file tests the real read.
vi.unmock('@/lib/user-ban');

import { isUserBanned } from '@/lib/user-ban';

const now = new Date('2026-12-13T12:00:00Z');

describe('isUserBanned (DB read, bypassing the session cookie cache)', () => {
  beforeEach(() => {
    limit.mockClear();
  });

  it('is true for an active ban with no expiry', async () => {
    rows.value = [{ banned: true, banExpires: null }];
    await expect(isUserBanned('u1', now)).resolves.toBe(true);
    expect(limit).toHaveBeenCalledWith(1);
  });

  it('is true for a ban that expires later', async () => {
    rows.value = [{ banned: true, banExpires: new Date('2027-01-01T00:00:00Z') }];
    await expect(isUserBanned('u1', now)).resolves.toBe(true);
  });

  it('is false once the ban has expired', async () => {
    rows.value = [{ banned: true, banExpires: new Date('2026-12-01T00:00:00Z') }];
    await expect(isUserBanned('u1', now)).resolves.toBe(false);
  });

  it('is false for a user who is not banned', async () => {
    rows.value = [{ banned: false, banExpires: null }];
    await expect(isUserBanned('u1', now)).resolves.toBe(false);
  });

  it('fails closed when the user row is missing or the read fails', async () => {
    rows.value = [];
    await expect(isUserBanned('ghost', now)).resolves.toBe(true);
    rows.value = new Error('db down');
    await expect(isUserBanned('u1', now)).resolves.toBe(true);
  });
});
