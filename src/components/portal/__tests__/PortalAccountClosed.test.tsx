import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const state = vi.hoisted(() => ({ closed: false }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: async () => ({ user: { id: 'u1', email: 'c@example.com', name: 'Casey Client' } }) } } }));
vi.mock('@/lib/admin-auth', () => ({ getUserRole: async () => 'user' }));
vi.mock('@/lib/mfa-status', () => ({ getTwoFactorEnabled: async () => true }));
vi.mock('@/lib/portal-account', () => ({ isPortalAccountClosed: async () => state.closed }));
vi.mock('@/components/portal/PortalHeader', () => ({ default: () => <div>portal header</div> }));
vi.mock('@/components/portal/PortalNav', () => ({ default: () => <div>portal nav</div> }));

import PortalLayout from '@/app/portal/layout';

describe('portal layout for an archived client', () => {
  beforeEach(() => { state.closed = false; });

  it('shows the closed-account notice instead of the portal', async () => {
    state.closed = true;
    render(await PortalLayout({ children: <div>portal content</div> }));
    expect(screen.getByText('Your account is closed. Contact the firm for help.')).toBeTruthy();
    expect(screen.queryByText('portal content')).toBeNull();
    expect(screen.queryByText('portal nav')).toBeNull();
  });

  it('renders the portal once the client is restored', async () => {
    render(await PortalLayout({ children: <div>portal content</div> }));
    expect(screen.getByText('portal content')).toBeTruthy();
  });
});
