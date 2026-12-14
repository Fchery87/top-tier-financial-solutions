import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';

vi.mock('@/lib/admin-session', () => ({ requireCapability: vi.fn() }));

class RedirectSignal extends Error {
  constructor(public readonly url: string) {
    super(`REDIRECT:${url}`);
  }
}

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new RedirectSignal(url);
  }),
  usePathname: () => '/workspace/settings',
}));

import { requireCapability } from '@/lib/admin-session';
import { redirect } from 'next/navigation';
import SettingsLayout from '@/app/workspace/settings/layout';

const children = <div data-testid="child">child</div>;

function flatten(node: React.ReactNode): React.ReactNode[] {
  // Not React.Children.toArray: it re-keys (clones) elements, breaking identity checks.
  return [node].flat().flatMap((child) =>
    React.isValidElement<{ children?: React.ReactNode }>(child)
      ? [child, ...flatten(child.props.children)]
      : [child],
  );
}

describe('/workspace/settings layout', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(redirect).mockImplementation((url: string) => {
      throw new RedirectSignal(url);
    });
  });

  it('requires settings:write', async () => {
    vi.mocked(requireCapability).mockResolvedValue({ id: 'a1', email: 'admin@example.com', role: 'admin' });

    await SettingsLayout({ children });

    expect(requireCapability).toHaveBeenCalledWith('settings:write');
  });

  it('redirects a team member without settings:write back to /workspace', async () => {
    vi.mocked(requireCapability).mockResolvedValue(null);

    await expect(SettingsLayout({ children })).rejects.toThrow('REDIRECT:/workspace');
  });

  it('renders the settings area for an admin', async () => {
    vi.mocked(requireCapability).mockResolvedValue({ id: 'a1', email: 'admin@example.com', role: 'admin' });

    const element = await SettingsLayout({ children });

    expect(redirect).not.toHaveBeenCalled();
    expect(flatten(element)).toContain(children);
  });
});
