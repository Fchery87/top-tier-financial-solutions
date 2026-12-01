import { beforeEach, describe, expect, it, vi } from 'vitest';

const redirectMock = vi.hoisted(() => vi.fn((path: string) => { throw new Error(`REDIRECT:${path}`); }));
const l = vi.hoisted(() => ({
  access: vi.fn(), core: vi.fn(), credit: vi.fn(), markers: vi.fn(), canWrite: vi.fn(),
}));

vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/mfa', () => ({ MFA_ENROLLMENT_PATH: '/settings/security' }));
vi.mock('@/lib/client-workspace/loaders', () => {
  class WorkspaceAccessError extends Error {
    mfaEnrollmentRequired: boolean;
    constructor(o: { mfaEnrollmentRequired?: boolean } = {}) { super('denied'); this.mfaEnrollmentRequired = o.mfaEnrollmentRequired ?? false; }
  }
  return {
    WorkspaceAccessError, loadClientAccess: l.access, loadClientCore: l.core, loadClientCreditData: l.credit,
    loadClientScoreMarkers: l.markers, loadCanWriteClient: l.canWrite,
  };
});
vi.mock('@/components/workspace/client-detail/ScoresTab', () => ({ ScoresTab: () => null }));
vi.mock('@/components/workspace/ProgressTab', () => ({ ProgressTab: () => null }));

import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import ScoresPage from '@/app/workspace/clients/[id]/(tabs)/scores/page';

const params = Promise.resolve({ id: 'c1' });

beforeEach(() => {
  vi.clearAllMocks();
  l.access.mockResolvedValue(true);
  l.core.mockResolvedValue({ score_history: [], credit_reports: [] });
  l.credit.mockResolvedValue({ disputes: [] });
  l.markers.mockResolvedValue([]);
  l.canWrite.mockResolvedValue(true);
});

describe('scores page', () => {
  it('redirects to /workspace when refused and loads nothing', async () => {
    l.access.mockRejectedValue(new WorkspaceAccessError());
    await expect(ScoresPage({ params })).rejects.toThrow('REDIRECT:/workspace');
    expect(l.core).not.toHaveBeenCalled();
  });
  it('redirects to the client list when loadClientAccess finds no client', async () => {
    l.access.mockResolvedValue(false);
    await expect(ScoresPage({ params })).rejects.toThrow('REDIRECT:/workspace/clients');
    expect(l.core).not.toHaveBeenCalled();
  });
  it('redirects to the MFA route for an MFA refusal', async () => {
    l.access.mockRejectedValue(new WorkspaceAccessError({ mfaEnrollmentRequired: true }));
    await expect(ScoresPage({ params })).rejects.toThrow('REDIRECT:/settings/security');
  });
  it('redirects to the client list for a missing client', async () => {
    l.core.mockResolvedValue(null);
    await expect(ScoresPage({ params })).rejects.toThrow('REDIRECT:/workspace/clients');
  });
  it('renders for an authorized client', async () => {
    expect(await ScoresPage({ params })).toBeTruthy();
  });
});
