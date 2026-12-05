import { beforeEach, describe, expect, it, vi } from 'vitest';

const redirectMock = vi.hoisted(() => vi.fn((path: string) => { throw new Error(`REDIRECT:${path}`); }));
const l = vi.hoisted(() => ({ access: vi.fn(), feed: vi.fn(), messaging: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/mfa', () => ({ MFA_ENROLLMENT_PATH: '/settings/security' }));
vi.mock('@/lib/client-workspace/loaders', () => {
  class WorkspaceAccessError extends Error {
    mfaEnrollmentRequired: boolean;
    constructor(o: { mfaEnrollmentRequired?: boolean } = {}) { super('denied'); this.mfaEnrollmentRequired = o.mfaEnrollmentRequired ?? false; }
  }
  return { WorkspaceAccessError, loadClientAccess: l.access, loadClientFeed: l.feed, loadMessagingAccess: l.messaging };
});
const tabProps = vi.hoisted(() => vi.fn());
vi.mock('@/components/workspace/client-detail/MessagesTab', () => ({ MessagesTab: (props: unknown) => { tabProps(props); return null; } }));

import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import MessagesPage from '@/app/workspace/clients/[id]/(tabs)/messages/page';

const params = Promise.resolve({ id: 'c1' });
const feed = { entries: [], nextBefore: null };

beforeEach(() => {
  vi.clearAllMocks();
  l.access.mockResolvedValue(true);
  l.feed.mockResolvedValue(feed);
  l.messaging.mockResolvedValue({ canRead: true, canWrite: false });
});

describe('Messages page', () => {
  it('passes the messaging capabilities and the first feed page to the tab', async () => {
    const element = await MessagesPage({ params });
    expect(element.props).toMatchObject({ clientId: 'c1', canRead: true, canWrite: false, initialFeed: feed });
  });

  it('redirects to /workspace when access is refused', async () => {
    l.access.mockRejectedValue(new WorkspaceAccessError());
    await expect(MessagesPage({ params })).rejects.toThrow('REDIRECT:/workspace');
    expect(l.feed).not.toHaveBeenCalled();
  });

  it('sends an MFA refusal to enrollment', async () => {
    l.access.mockRejectedValue(new WorkspaceAccessError({ mfaEnrollmentRequired: true }));
    await expect(MessagesPage({ params })).rejects.toThrow('REDIRECT:/settings/security');
  });

  it('redirects to the client list when the client does not exist', async () => {
    l.access.mockResolvedValue(false);
    await expect(MessagesPage({ params })).rejects.toThrow('REDIRECT:/workspace/clients');
  });
});
