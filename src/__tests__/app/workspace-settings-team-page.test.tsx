import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';

vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn(), isMfaEnrollmentTheDenial: vi.fn() }));

class RedirectSignal extends Error {
  constructor(public readonly url: string) {
    super(`REDIRECT:${url}`);
  }
}

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new RedirectSignal(url);
  }),
}));

import { isMfaEnrollmentTheDenial, requireCapability } from '@/lib/admin-session';
import { MFA_ENROLLMENT_PATH } from '@/lib/mfa';
import { redirect } from 'next/navigation';
import TeamPage from '@/app/workspace/settings/team/page';
import { TeamManager } from '@/components/workspace/team/TeamManager';

describe('/workspace/settings/team page', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(redirect).mockImplementation((url: string) => {
      throw new RedirectSignal(url);
    });
  });

  it('redirects an admin without team:manage to /workspace/settings', async () => {
    vi.mocked(requireCapability).mockResolvedValue(null);

    await expect(TeamPage()).rejects.toThrow('REDIRECT:/workspace/settings');
    expect(requireCapability).toHaveBeenCalledWith('team:manage');
  });

  it('redirects a manager who only lacks TOTP to the MFA enrollment path', async () => {
    vi.mocked(requireCapability).mockResolvedValue(null);
    vi.mocked(isMfaEnrollmentTheDenial).mockResolvedValue(true);

    await expect(TeamPage()).rejects.toThrow(`REDIRECT:${MFA_ENROLLMENT_PATH}`);
    expect(isMfaEnrollmentTheDenial).toHaveBeenCalledWith('team:manage');
  });

  it('renders TeamManager for a team manager', async () => {
    vi.mocked(requireCapability).mockResolvedValue({ id: 'owner-1', email: 'owner@example.com', role: 'super_admin' });

    const page = await TeamPage();
    const children = React.Children.toArray(page.props.children);
    const manager = children.find((child) => React.isValidElement(child) && child.type === TeamManager);

    expect(redirect).not.toHaveBeenCalled();
    expect(manager).toMatchObject({
      type: TeamManager,
      props: { currentUserId: 'owner-1' },
    });
  });
});
