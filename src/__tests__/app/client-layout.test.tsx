import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadClientSummary = vi.hoisted(() => vi.fn());

class RedirectSignal extends Error {
  constructor(public readonly url: string) { super(`REDIRECT:${url}`); }
}
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw new RedirectSignal(url); }),
  notFound: vi.fn(() => { throw new Error('NOT_FOUND'); }),
}));
vi.mock('@/lib/client-workspace/loaders', () => {
  class WorkspaceAccessError extends Error {
    readonly mfaEnrollmentRequired: boolean;
    constructor(options: { mfaEnrollmentRequired?: boolean } = {}) {
      super('denied');
      this.mfaEnrollmentRequired = options.mfaEnrollmentRequired ?? false;
    }
  }
  return { loadClientSummary, WorkspaceAccessError };
});
vi.mock('@/components/workspace/client-detail/ClientSidebar', () => ({ ClientSidebar: () => null }));
vi.mock('@/components/workspace/client-detail/StageStepper', () => ({ StageStepper: () => null }));
vi.mock('@/components/workspace/client-detail/ClientTabNav', () => ({ ClientTabNav: () => null }));
vi.mock('@/components/workspace/client-detail/ClientHeader', () => ({ ClientHeader: () => null }));

import ClientLayout from '@/app/workspace/clients/[id]/(tabs)/layout';
import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';

const render = () => ClientLayout({ children: null, params: Promise.resolve({ id: 'c1' }) });

describe('client layout access refusal', () => {
  beforeEach(() => vi.clearAllMocks());

  it('redirects an ordinary refusal to /workspace', async () => {
    loadClientSummary.mockRejectedValue(new WorkspaceAccessError());
    await expect(render()).rejects.toMatchObject({ url: '/workspace' });
  });

  it('redirects an MFA refusal to the enrollment page', async () => {
    loadClientSummary.mockRejectedValue(new WorkspaceAccessError({ mfaEnrollmentRequired: true }));
    await expect(render()).rejects.toMatchObject({ url: '/settings/security' });
  });
});
