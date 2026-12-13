import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/lib/auth-client', () => ({ signIn: { email: vi.fn() } }));
vi.mock('@/lib/post-sign-in-landing', () => ({ resolvePostSignInLanding: vi.fn() }));

import SignInPage from '@/app/(auth)/sign-in/page';

describe('sign-in page', () => {
  it('explains a suspended account for ?error=account_suspended', async () => {
    render(await SignInPage({ searchParams: Promise.resolve({ error: 'account_suspended' }) }));
    expect(screen.getByRole('alert').textContent).toBe('Your account is suspended. Contact the firm for help.');
  });

  it('shows no notice for an unknown or missing error code', async () => {
    const { unmount } = render(await SignInPage({ searchParams: Promise.resolve({ error: 'whatever' }) }));
    expect(screen.queryByRole('alert')).toBeNull();
    unmount();
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
