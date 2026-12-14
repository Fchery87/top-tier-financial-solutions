import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { InvoiceList } from '@/components/workspace/billing/InvoiceList';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const invoice = {
  id: 'invoice-1',
  client_id: 'client 7',
  invoice_number: 'INV-2603-ABCDEF0123',
  amount: 15000,
  status: 'pending',
  services_rendered: '{"round":1}',
  created_at: '2026-03-01T00:00:00.000Z',
  due_date: null,
  client_name: 'Jo Client',
  client_email: 'jo@example.com',
};

describe('InvoiceList (global /workspace/billing)', () => {
  it('links each invoice to its client Billing tab', () => {
    render(<InvoiceList invoices={[invoice]} loading={false} />);

    expect(screen.getByRole('link', { name: 'INV-2603-ABCDEF0123' })).toHaveAttribute('href', '/workspace/clients/client%207/billing');
  });

  it('navigates to the client Billing tab when the row is clicked', () => {
    render(<InvoiceList invoices={[invoice]} loading={false} />);

    fireEvent.click(screen.getByText('Jo Client'));

    expect(push).toHaveBeenCalledWith('/workspace/clients/client%207/billing');
  });
});
