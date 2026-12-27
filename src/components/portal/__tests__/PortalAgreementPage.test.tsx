import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AgreementPage from '@/app/portal/agreement/page';
import { AGREEMENT_INITIAL_FIELDS } from '@/lib/service-agreement-template';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/components/ui/AnimatedBackground', () => ({ GradientOrbs: () => null, AnimatedGrid: () => null, NoiseOverlay: () => null }));

const json = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });

const pending = {
  id: 'agr-1', status: 'pending', content: '<p>Terms {{initial_documents}}</p>', sent_at: '2026-12-01T00:00:00.000Z',
  expires_at: '2027-01-01T00:00:00.000Z', signed_at: null, cancellation_deadline: null, cancellation_window: 'not_applicable',
  disclosures: [
    { id: 'd-1', disclosure_type: 'right_to_cancel', disclosure_text: 'You may cancel within 3 business days.', acknowledged: false },
    { id: 'd-2', disclosure_type: 'no_guarantee', disclosure_text: 'No results are guaranteed.', acknowledged: false },
  ],
};

const signed = {
  ...pending, status: 'signed', signed_at: '2026-12-14T15:00:00.000Z',
  cancellation_deadline: '2026-12-17T15:00:00.000Z', cancellation_window: 'open',
};

describe('/portal/agreement signing', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('applies the typed initials to every section on one click, but never ticks a disclosure for the client', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ agreement: pending })));
    render(<AgreementPage />);

    await userEvent.type(await screen.findByLabelText('Your initials'), 'jd');
    await userEvent.click(screen.getByRole('button', { name: 'Apply my initials' }));

    for (let index = 0; index < AGREEMENT_INITIAL_FIELDS.length; index += 1) {
      expect(screen.getByLabelText(`Initials for section ${String.fromCharCode(65 + index)}`)).toHaveValue('JD');
    }
    // Disclosures are reviewed inline and stay unacknowledged until the client ticks each one.
    expect(screen.getByText('You may cancel within 3 business days.')).toBeVisible();
    for (const checkbox of screen.getAllByRole('checkbox', { name: /cancel within|guaranteed/ })) expect(checkbox).not.toBeChecked();
    expect(screen.getByRole('button', { name: /Sign Agreement/ })).toBeDisabled();
  });

  it('keeps the right to cancel when a signed agreement cannot be read', async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => json({ agreement: { ...signed, content: null, content_unreadable: true } }));
    vi.stubGlobal('fetch', fetchMock);
    render(<AgreementPage />);

    expect(await screen.findByText('Agreement unavailable')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel Agreement' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel my agreement' }));
    const cancel = fetchMock.mock.calls.find(([url]) => url === '/api/portal/agreement/cancel');
    expect(JSON.parse(String(cancel?.[1]?.body))).toEqual({ agreement_id: signed.id });
  });

  it('offers no cancellation for an unreadable agreement outside its window', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ agreement: { ...signed, cancellation_window: 'closed', content: null, content_unreadable: true } })));
    render(<AgreementPage />);
    expect(await screen.findByText('Agreement unavailable')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cancel Agreement' })).toBeNull();
  });

  it('shows "Set when you sign" for every occurrence of signature_date and cancellation_deadline while pending', async () => {
    const pendingWithDates = {
      ...pending,
      content: '<p>Signed: {{signature_date}} / Copy: {{signature_date}}</p><p>Cancel: {{cancellation_deadline}} / Again: {{cancellation_deadline}}</p><p>Sig: {{client_signature}} / {{client_signature}}</p>',
    };
    vi.stubGlobal('fetch', vi.fn(() => json({ agreement: pendingWithDates })));
    render(<AgreementPage />);

    const setWhenSignNodes = await screen.findAllByText('Set when you sign');
    expect(setWhenSignNodes).toHaveLength(4);
    expect(screen.getAllByText('Sign below')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('{{signature_date}}');
    expect(document.body.textContent).not.toContain('{{cancellation_deadline}}');
    expect(document.body.textContent).not.toContain('{{client_signature}}');
  });
});

describe('/portal/agreement cancellation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('cancels a signed agreement inside the window after an explicit confirmation', async () => {
    let current: unknown = signed;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/portal/agreement/cancel') {
        current = { ...signed, status: 'cancelled', cancellation_window: 'not_applicable', cancelled_at: '2026-12-15T10:00:00.000Z' };
        return json({ status: 'cancelled', cancelled_at: '2026-12-15T10:00:00.000Z', closure_reason: 'cancelled_by_client', closed_engagement_count: 1 });
      }
      void init;
      return json({ agreement: current });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<AgreementPage />);

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel Agreement' }));
    expect(fetchMock).not.toHaveBeenCalledWith('/api/portal/agreement/cancel', expect.anything());
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel my agreement' }));

    const call = fetchMock.mock.calls.find(([url]) => url === '/api/portal/agreement/cancel');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ agreement_id: 'agr-1' });
    expect(await screen.findByText('Agreement cancelled')).toBeInTheDocument();
    expect(screen.getByText(/no fees will be charged/)).toBeInTheDocument();
  });

  it('still offers Cancel Agreement for an earlier signed agreement when a newer one is pending', async () => {
    const open = { id: 'agr-0', signed_at: '2026-12-14T15:00:00.000Z', cancellation_deadline: '2026-12-18T09:59:59.999Z', cancellation_deadline_label: 'Thursday, December 17, 2026 at 11:59 PM SST' };
    const fetchMock = vi.fn((url: string) => (url === '/api/portal/agreement/cancel'
      ? json({ status: 'cancelled' })
      : json({ agreement: { ...pending, id: 'agr-1' }, open_cancellation: open })));
    vi.stubGlobal('fetch', fetchMock);
    render(<AgreementPage />);

    expect(await screen.findByText(/11:59 PM SST/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel Agreement' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel my agreement' }));

    // The cancel targets the signed agreement, never the pending one.
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/portal/agreement/cancel');
    expect(JSON.parse(String((call as unknown as [string, RequestInit])[1].body))).toEqual({ agreement_id: 'agr-0' });
  });

  it('offers Cancel Agreement for the earlier open agreement when the displayed signed agreement is already closed', async () => {
    const open = { id: 'agr-0', signed_at: '2026-12-14T15:00:00.000Z', cancellation_deadline: '2026-12-18T09:59:59.999Z', cancellation_deadline_label: 'Thursday, December 17, 2026 at 11:59 PM SST' };
    const fetchMock = vi.fn((url: string) => (url === '/api/portal/agreement/cancel'
      ? json({ status: 'cancelled' })
      : json({ agreement: { ...signed, id: 'agr-1', cancellation_window: 'closed' }, open_cancellation: open })));
    vi.stubGlobal('fetch', fetchMock);
    render(<AgreementPage />);

    expect(await screen.findByText(/until Thursday, December 17, 2026 at 11:59 PM SST/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Cancel Agreement' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel Agreement' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel my agreement' }));

    // The cancel targets the agreement that is still inside its window, not the displayed closed one.
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/portal/agreement/cancel');
    expect(JSON.parse(String((call as unknown as [string, RequestInit])[1].body))).toEqual({ agreement_id: 'agr-0' });
  });

  it('shows the deadline with its time and zone for a signed agreement', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ agreement: { ...signed, cancellation_deadline_label: 'Thursday, December 17, 2026 at 11:59 PM SST' } })));
    render(<AgreementPage />);
    expect(await screen.findByText(/until Thursday, December 17, 2026 at 11:59 PM SST/)).toBeInTheDocument();
  });

  it('shows the 409 reason inline when the window has already closed on the server', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => (url === '/api/portal/agreement/cancel'
      ? json({ error: 'The 3-business-day cancellation window for this agreement has ended.', code: 'window_closed' }, 409)
      : json({ agreement: signed }))));
    render(<AgreementPage />);

    await userEvent.click(await screen.findByRole('button', { name: 'Cancel Agreement' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel my agreement' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('cancellation window for this agreement has ended');
  });

  it('offers no cancel button once the window is closed', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ agreement: { ...signed, cancellation_window: 'closed' } })));
    render(<AgreementPage />);

    expect(await screen.findByText('Agreement Signed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel Agreement' })).not.toBeInTheDocument();
  });
});
