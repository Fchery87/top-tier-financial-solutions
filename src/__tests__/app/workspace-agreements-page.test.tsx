import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AgreementsPage from '@/app/workspace/agreements/page';

const fetchMock = vi.fn();

describe('/workspace/agreements page placeholders hint and preview', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ items: [], total: 0, page: 1, limit: 100 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('lists all supported placeholders (excluding DOB and SSN) and previews the default template without raw {{', async () => {
    render(<AgreementsPage />);

    await userEvent.click(await screen.findByRole('button', { name: /create template/i }));

    const hint = screen.getByText(/available placeholders/i);
    expect(hint.textContent).toContain('{{company_address}}');
    expect(hint.textContent).toContain('{{company_phone}}');
    expect(hint.textContent).toContain('{{client_address}}');
    expect(hint.textContent).toContain('{{agreement_number}}');
    expect(hint.textContent).toContain('{{adverse_items_list}}');
    expect(hint.textContent).toContain('{{signature_date}}');
    expect(hint.textContent).toContain('{{cancellation_deadline}}');
    expect(hint.textContent).not.toContain('client_dob');
    expect(hint.textContent).not.toContain('client_ssn_last4');

    await userEvent.click(screen.getByRole('button', { name: /^preview$/i }));

    const previewDialog = await screen.findByRole('dialog', { name: /agreement preview/i });
    expect(previewDialog.textContent).not.toContain('{{');
    expect(previewDialog.textContent).toContain('AG-');
  });
});
