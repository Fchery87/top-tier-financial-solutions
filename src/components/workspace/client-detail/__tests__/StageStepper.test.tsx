import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const refreshMock = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock, push: vi.fn() }) }));

import { StageStepper } from '@/components/workspace/client-detail/StageStepper';

describe('StageStepper', () => {
  it('marks earlier groups complete, the current group current, and shows the caption', () => {
    render(<StageStepper stage="cancellation_window" round={null} />);
    const steps = screen.getAllByRole('listitem');
    expect(steps).toHaveLength(6);
    expect(steps[0]).toHaveTextContent('Lead');
    expect(steps[0]).toHaveTextContent('Done');
    expect(steps[2]).toHaveAttribute('aria-current', 'step');
    expect(steps[2]).toHaveTextContent('Cancellation window');
    expect(steps[3]).not.toHaveTextContent('Done');
  });

  it('shows the round inside Active', () => {
    render(<StageStepper stage="awaiting_response" round={2} />);
    expect(screen.getAllByRole('listitem')[4]).toHaveTextContent('Round 2');
  });

  it('renders an empty state without an engagement', () => {
    render(<StageStepper stage={null} round={null} />);
    expect(screen.getByText('No active engagement')).toBeInTheDocument();
  });
});

describe('StageStepper stage controls', () => {
  const refresh = refreshMock;
  beforeEach(() => {
    refresh.mockReset();
    toastMock.error.mockReset();
    toastMock.success.mockReset();
  });

  const engaged = {
    stage: 'cancellation_window' as const,
    round: null,
    clientId: 'c1',
    engagementId: 'e1',
    activeServiceTypes: ['credit_restoration' as const],
    canManage: true,
  };

  it('is read-only without permission', () => {
    render(<StageStepper {...engaged} canManage={false} />);
    expect(screen.queryByLabelText('Lifecycle stage')).not.toBeInTheDocument();
  });

  it('moves the engagement through PATCH /api/workspace/service-engagements and refreshes', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'e1', lifecycle_stage: 'onboarding_documents_required' }), { status: 200 })) as never;
    render(<StageStepper {...engaged} />);
    const move = screen.getByRole('button', { name: 'Move stage' });
    expect(move).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('Lifecycle stage'), 'onboarding_documents_required');
    await userEvent.click(move);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0];
    expect(url).toBe('/api/workspace/service-engagements');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ id: 'e1', lifecycle_stage: 'onboarding_documents_required' });
  });

  it('lists the Compliance Gate blockers when the move is refused', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'Compliance Gate must pass before Ready for First Work',
      blocking_checks: ['Signed agreement', 'Cancellation window elapsed'],
    }), { status: 409 })) as never;
    render(<StageStepper {...engaged} />);
    await userEvent.selectOptions(screen.getByLabelText('Lifecycle stage'), 'ready_for_first_work');
    await userEvent.click(screen.getByRole('button', { name: 'Move stage' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Compliance Gate must pass before Ready for First Work');
    expect(alert).toHaveTextContent('Signed agreement');
    expect(alert).toHaveTextContent('Cancellation window elapsed');
    expect(toastMock.error).toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('opens a new engagement of a service type that is not already active', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'e2' }), { status: 201 })) as never;
    render(<StageStepper {...engaged} />);
    const select = screen.getByLabelText('New engagement');
    expect(within(select).queryByRole('option', { name: 'Credit Restoration' })).toBeNull();
    await userEvent.selectOptions(select, 'credit_audit');
    await userEvent.click(screen.getByRole('button', { name: 'Open engagement' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0];
    expect(url).toBe('/api/workspace/service-engagements');
    expect(JSON.parse(String(init.body))).toEqual({ client_id: 'c1', service_type: 'credit_audit' });
  });

  it('offers to open an engagement when the client has none', () => {
    render(<StageStepper stage={null} round={null} clientId="c1" engagementId={null} activeServiceTypes={[]} canManage />);
    expect(screen.getByText('No active engagement')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open engagement' })).toBeInTheDocument();
  });
});
