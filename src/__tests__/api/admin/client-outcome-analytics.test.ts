import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
}));

const authMock = vi.hoisted(() => ({
  api: {
    getSession: vi.fn(),
  },
}));

const adminAuthMock = vi.hoisted(() => ({
  getUserRole: vi.fn(),
}));

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/auth', () => ({
  auth: authMock,
}));

// The staff user under test has enrolled in MFA (required for team roles).
vi.mock('@/lib/mfa-status', () => ({ getTwoFactorEnabled: vi.fn(async () => true) }));
vi.mock('@/lib/admin-auth', () => adminAuthMock);

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

describe('GET /api/workspace/client-outcome-analytics', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    authMock.api.getSession.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' } });
    adminAuthMock.getUserRole.mockResolvedValue('super_admin');
  });

  it('returns client outcome metrics without operator workload fields', async () => {
    const { GET } = await import('@/app/api/workspace/client-outcome-analytics/route');

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockResolvedValue([
        { outcome: 'deleted', bureau: 'experian', scoreImpact: 12, escalationPath: 'bureau' },
        { outcome: 'updated', bureau: 'transunion', scoreImpact: null },
        // CFPB complaints: their bureau column is a placeholder, so they count in totals but not per bureau.
        { outcome: 'verified', bureau: 'equifax', scoreImpact: -2, escalationPath: 'cfpb' },
        { outcome: 'deleted', bureau: 'transunion', scoreImpact: 5, escalationPath: null, policyDecision: JSON.stringify({ targetRecipient: 'cfpb' }) },
        // A collector's answer: the bureau on its row is a placeholder.
        { outcome: 'deleted', bureau: 'equifax', scoreImpact: null, escalationPath: 'collector' },
      ]) }) })
      .mockReturnValueOnce({ from: vi.fn().mockResolvedValue([
        { bureau: 'experian' },
        { bureau: 'transunion' },
      ]) });

    const response = await GET(new NextRequest('http://localhost/api/workspace/client-outcome-analytics'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.client_outcome_analytics).toEqual({
      outcomes: {
        deleted: 3,
        updated: 1,
        verified: 1,
      },
      score_movement: {
        total: 15,
      },
      new_negatives: {
        count: 2,
      },
      bureau_progress: {
        experian: { deleted: 1, updated: 0, verified: 0, new_negatives: 1 },
        transunion: { deleted: 0, updated: 1, verified: 0, new_negatives: 1 },
        equifax: { deleted: 0, updated: 0, verified: 0, new_negatives: 0 },
      },
    });
    expect(JSON.stringify(body)).not.toContain('open_tasks');
    expect(JSON.stringify(body)).not.toContain('overdue');
  }, 30000);
});
