import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({ disputes: [] as unknown[] }));
const where = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => ({
  db: {
    select: vi.fn(() => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          where(condition);
          const name = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
          const result = name === 'disputes' ? rows.disputes : [];
          return Object.assign(Promise.resolve(result), { orderBy: () => Promise.resolve(result) });
        },
      }),
    })),
  },
}));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: vi.fn(async () => 'client-1') }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: vi.fn(async () => ({ id: 'user-1' })) }));
vi.mock('@/lib/db-encryption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db-encryption')>()),
  readableCreditorName: (value: string | null) => value,
}));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { GET } from '@/app/api/portal/letters/route';

describe('GET /api/portal/letters sent flag', () => {
  beforeEach(() => where.mockClear());

  it('marks sent and in-progress letters as sent, and drafts as not sent', async () => {
    rows.disputes = ['draft', 'ready', 'sent', 'in_progress', null].map((status, index) => ({
      id: `d${index}`, status, round: 1, bureau: 'experian', creditorName: 'Creditor', letterContent: 'x', createdAt: null,
    }));
    const body = await (await GET()).json();
    expect(body.letters.map((letter: { sent: boolean }) => letter.sent)).toEqual([false, false, true, true, false]);
  });
});
