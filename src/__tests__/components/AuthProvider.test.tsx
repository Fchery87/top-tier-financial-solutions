import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionState = vi.hoisted(() => ({
  current: { data: null as { user: { id: string; name: string; email: string } } | null, isPending: false },
}));
const clearWizardDraftMemory = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth-client', () => ({ useSession: () => sessionState.current }));
vi.mock('@/hooks/useWizardDraft', () => ({ clearWizardDraftMemory }));

import { AuthProvider } from '@/components/AuthProvider';

const signedIn = (id: string) => ({ data: { user: { id, name: 'Staff', email: 'staff@example.com' } }, isPending: false });

function renderProvider() {
  return render(
    <AuthProvider>
      <span>child</span>
    </AuthProvider>,
  );
}

describe('AuthProvider sign-out cleanup', () => {
  it('removes only obsolete browser drafts left by earlier releases', () => {
    localStorage.setItem('dispute-wizard-draft', 'legacy');
    localStorage.setItem('dispute-wizard-metadata', 'legacy');
    localStorage.setItem('theme', 'light');
    renderProvider();
    expect(localStorage.getItem('dispute-wizard-draft')).toBeNull();
    expect(localStorage.getItem('dispute-wizard-metadata')).toBeNull();
    expect(localStorage.getItem('theme')).toBe('light');
    localStorage.removeItem('theme');
  });

  beforeEach(() => {
    clearWizardDraftMemory.mockReset();
    sessionState.current = signedIn('staff-1');
  });

  it('clears the in-memory dispute wizard draft when the session ends', () => {
    const view = renderProvider();
    expect(clearWizardDraftMemory).not.toHaveBeenCalled();

    sessionState.current = { data: null, isPending: false };
    view.rerender(
      <AuthProvider>
        <span>child</span>
      </AuthProvider>,
    );

    expect(clearWizardDraftMemory).toHaveBeenCalledTimes(1);
  });

  it('clears the draft when a different user signs in on the same page', () => {
    const view = renderProvider();

    sessionState.current = signedIn('staff-2');
    view.rerender(
      <AuthProvider>
        <span>child</span>
      </AuthProvider>,
    );

    expect(clearWizardDraftMemory).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft while the session is loading or unchanged', () => {
    const view = renderProvider();

    sessionState.current = { data: null, isPending: true };
    view.rerender(
      <AuthProvider>
        <span>child</span>
      </AuthProvider>,
    );
    sessionState.current = signedIn('staff-1');
    view.rerender(
      <AuthProvider>
        <span>child</span>
      </AuthProvider>,
    );

    expect(clearWizardDraftMemory).not.toHaveBeenCalled();
  });
});
