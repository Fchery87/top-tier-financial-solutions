import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pushMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock, refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: toastMock }));

import { ConvertLeadAction } from '@/components/workspace/leads/ConvertLeadAction';

const LEAD = '6f1c2a8e-4b5d-4e7f-9a1b-2c3d4e5f6a7b';

describe('ConvertLeadAction', () => {
  beforeEach(() => {
    pushMock.mockReset();
    toastMock.error.mockReset();
  });

  it('converts with the chosen service type and opens the new client workspace', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ client_id: 'client-9', engagement_id: 'e9' }), { status: 201 })) as never;
    const onConverted = vi.fn();
    render(<ConvertLeadAction leadId={LEAD} onConverted={onConverted} />);
    await userEvent.selectOptions(screen.getByLabelText('Service'), 'credit_audit');
    await userEvent.click(screen.getByRole('button', { name: 'Convert to Client' }));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/workspace/clients/client-9'));
    const [url, init] = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0];
    expect(url).toBe(`/api/workspace/leads/${LEAD}/convert`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ service_type: 'credit_audit' });
    expect(onConverted).toHaveBeenCalled();
  });

  it('defaults to Credit Restoration', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ client_id: 'c' }), { status: 201 })) as never;
    render(<ConvertLeadAction leadId={LEAD} />);
    await userEvent.click(screen.getByRole('button', { name: 'Convert to Client' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const [, init] = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0];
    expect(JSON.parse(String(init.body))).toEqual({ service_type: 'credit_restoration' });
  });

  it('shows the 409 for an already-converted lead and does not navigate', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'This lead has already been converted to a client', client_id: null }), { status: 409 })) as never;
    render(<ConvertLeadAction leadId={LEAD} />);
    await userEvent.click(screen.getByRole('button', { name: 'Convert to Client' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('This lead has already been converted to a client'));
    expect(pushMock).not.toHaveBeenCalled();
  });
});
