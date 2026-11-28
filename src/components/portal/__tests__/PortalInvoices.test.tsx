import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PortalInvoices from '../PortalInvoices';

const invoice = {
  id: 'inv-1', invoiceNumber: 'INV-0001', status: 'pending' as const, issuedAt: '2027-01-10T12:00:00.000Z', totalCents: 12000, balanceCents: 4550,
  lines: [
    { description: 'Midland, Collection, Experian', amountCents: 8000, accountNumberMasked: '****7890', proof: { kind: 'report_absence' as const, beforeReportDate: '2026-11-01T12:00:00.000Z', afterReportDate: '2027-01-05T12:00:00.000Z' } },
    { description: 'Capital One, Charge-off, Equifax', amountCents: 4000, accountNumberMasked: null, proof: { kind: 'bureau_letter' as const, letterName: 'Equifax response' } },
    { description: 'Credit: Midland reappeared on Experian', amountCents: -450, accountNumberMasked: null, proof: null },
  ],
};

function mockFetch(invoices: unknown[]) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ invoices }) }));
}

describe('PortalInvoices', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('renders nothing when there are no invoices', async () => {
    mockFetch([]);
    const { container } = render(<PortalInvoices />);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('formats totals from cents and expands lines with proof', async () => {
    mockFetch([invoice]);
    render(<PortalInvoices />);
    expect(await screen.findByText('INV-0001')).toBeInTheDocument();
    expect(screen.getByText('$120.00')).toBeInTheDocument();
    expect(screen.getByText('$45.50')).toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: /Midland, Collection, Experian/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/Before: on your report dated/)).not.toBeVisible();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Before: on your report dated Nov 1, 2026 · After: not on your report dated Jan 5, 2027/)).toBeInTheDocument();
    expect(screen.getByText(/Account ending 7890/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Capital One/ }));
    expect(screen.getByText('Proof: bureau letter Equifax response')).toBeInTheDocument();
  });

  it('shows credit lines as negative amounts without proof', async () => {
    mockFetch([invoice]);
    render(<PortalInvoices />);
    const credit = await screen.findByRole('button', { name: /Credit: Midland reappeared/ });
    expect(credit).toHaveTextContent('-$4.50');
    await userEvent.click(credit);
    expect(screen.getByText('No further details for this line.')).toBeVisible();
  });

  it('shows the UTC calendar day for midnight-UTC dates in a US timezone', async () => {
    const original = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      mockFetch([{ ...invoice, issuedAt: '2027-01-10T00:00:00.000Z', lines: [{ ...invoice.lines[0], proof: { kind: 'report_absence', beforeReportDate: '2026-11-01T00:00:00.000Z', afterReportDate: '2027-01-05T00:00:00.000Z' } }] }]);
      render(<PortalInvoices />);
      expect(await screen.findByText(/Issued Jan 10, 2027/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /Midland/ }));
      expect(screen.getByText(/dated Nov 1, 2026 · After: not on your report dated Jan 5, 2027/)).toBeInTheDocument();
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it('hides the balance on a refunded invoice', async () => {
    mockFetch([{ ...invoice, status: 'refunded', balanceCents: 12000 }]);
    render(<PortalInvoices />);
    await screen.findByText('INV-0001');
    expect(screen.queryByText('Balance')).not.toBeInTheDocument();
  });

  it('does not claim report dates it does not have, and keeps aria-controls resolvable', async () => {
    mockFetch([{ ...invoice, lines: [{ ...invoice.lines[0], proof: { kind: 'report_absence', beforeReportDate: null, afterReportDate: null } }] }]);
    render(<PortalInvoices />);
    const toggle = await screen.findByRole('button', { name: /Midland/ });
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).not.toBeNull();
    await userEvent.click(toggle);
    expect(screen.getByText('Proof on file')).toBeInTheDocument();
    expect(screen.queryByText(/earlier report|later report/)).not.toBeInTheDocument();
  });

  it('does not write invoice data to localStorage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    mockFetch([invoice]);
    render(<PortalInvoices />);
    await screen.findByText('INV-0001');
    expect(setItem).not.toHaveBeenCalled();
  });
});
