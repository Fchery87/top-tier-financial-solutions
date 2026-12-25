import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => ({ rows: [] as Array<{ firstName: string | null }> }));
vi.mock('@/db/client', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => stored.rows }) }) }) },
}));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: vi.fn(async () => 'client-1') }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { findPortalClientId } from '@/lib/portal/client';
import { loadPortalGreetingName } from '@/lib/portal/greeting';
import { encrypt } from '@/lib/encryption';
import { logServerEvent } from '@/lib/server-logger';
import PortalHeader from '@/components/portal/PortalHeader';

describe('portal greeting name', () => {
  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(64));
    stored.rows = [];
    vi.mocked(findPortalClientId).mockResolvedValue('client-1');
  });

  it('decrypts the stored first name', async () => {
    stored.rows = [{ firstName: encrypt('Avery') }];
    await expect(loadPortalGreetingName('user-1')).resolves.toBe('Avery');
    expect(findPortalClientId).toHaveBeenCalledWith('user-1');
  });

  it.each([[[]], [[{ firstName: '' }]], [[{ firstName: 'v1:not-readable' }]]])('gives no name for %j', async (rows) => {
    stored.rows = rows as never;
    await expect(loadPortalGreetingName('user-1')).resolves.toBeNull();
  });

  it('gives no name, and does not throw, when the lookup fails', async () => {
    vi.mocked(findPortalClientId).mockRejectedValue(new Error('down'));
    await expect(loadPortalGreetingName('user-1')).resolves.toBeNull();
    expect(logServerEvent).toHaveBeenCalled();
  });

  it('greets by name, or neutrally without one', () => {
    const { rerender } = render(<PortalHeader userName="Avery" />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Welcome back, Avery');
    rerender(<PortalHeader userName={null} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Welcome back');
  });
});
