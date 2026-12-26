import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ usePathname: () => '/workspace/settings/company' }));

import { AdminProvider } from '@/contexts/AdminContext';
import CompanyDetailsPage from '@/app/workspace/settings/company/page';
import { SettingsNav } from '@/components/workspace/settings/SettingsNav';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

describe('/workspace/settings/company page and SettingsNav', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('includes Company Details in SettingsNav', () => {
    render(
      <AdminProvider role="admin" userId="u-1" userEmail="admin@example.com">
        <SettingsNav />
      </AdminProvider>,
    );

    const link = screen.getByRole('link', { name: 'Company Details' });
    expect(link).toHaveAttribute('href', '/workspace/settings/company');
    expect(link).toHaveAttribute('aria-current', 'page');
  });

  it('loads and saves company address and phone with labels tied to inputs', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return json({ success: true, address: '100 Main St\nNew York, NY 10001', phone: '(212) 555-0199' });
      }
      return json({ address: 'Old Address', phone: '(555) 000-0000' });
    });

    render(
      <AdminProvider role="admin" userId="u-1" userEmail="admin@example.com">
        <CompanyDetailsPage />
      </AdminProvider>,
    );

    const addressInput = await screen.findByLabelText(/company address/i);
    const phoneInput = screen.getByLabelText(/company phone/i);
    expect(addressInput).toHaveValue('Old Address');
    expect(phoneInput).toHaveValue('(555) 000-0000');
    expect(screen.getByText(/client agreements and/i)).toBeInTheDocument();

    await userEvent.clear(addressInput);
    await userEvent.type(addressInput, '100 Main St{enter}New York, NY 10001');
    await userEvent.clear(phoneInput);
    await userEvent.type(phoneInput, '(212) 555-0199');
    await userEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspace/settings/company',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ address: '100 Main St\nNew York, NY 10001', phone: '(212) 555-0199' }),
      }),
    ));
    expect(await screen.findByRole('status')).toHaveTextContent(/saved/i);
  });

  it('shows an error alert when saving fails', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => (
      init?.method === 'PUT'
        ? json({ error: 'Invalid company details' }, 400)
        : json({ address: '', phone: '' })
    ));

    render(
      <AdminProvider role="admin" userId="u-1" userEmail="admin@example.com">
        <CompanyDetailsPage />
      </AdminProvider>,
    );

    await screen.findByLabelText(/company address/i);
    await userEvent.click(screen.getByRole('button', { name: /save/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid company details/i);
  });

  it('renders read-only for someone without settings:write', async () => {
    fetchMock.mockResolvedValue(json({ address: '100 Main St', phone: '(212) 555-0199' }));

    render(
      <AdminProvider role="staff" userId="u-2" userEmail="staff@example.com">
        <CompanyDetailsPage />
      </AdminProvider>,
    );

    const addressInput = await screen.findByLabelText(/company address/i);
    const phoneInput = screen.getByLabelText(/company phone/i);
    expect(addressInput).toBeDisabled();
    expect(phoneInput).toBeDisabled();
    expect(screen.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
  });
});
