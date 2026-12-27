import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OverviewTab } from '@/components/workspace/client-detail/OverviewTab';
import type { ChecklistCardsProps } from '@/lib/client-workspace/checklist-types';
import type { ClientDetail } from '@/components/workspace/client-detail/types';

const refreshMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock, push: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: toastMock }));

const client: ClientDetail = {
  id: 'c1', user_id: null, lead_id: null, first_name: 'Ada', last_name: 'Lovelace', email: 'a@example.com', phone: null,
  status: 'active', notes: null, converted_at: null, created_at: '2026-01-01T00:00:00.000Z', user_name: null,
};

const checklists: ChecklistCardsProps = {
  clientId: 'c1', canAttest: false, canWrite: false, steps: [],
  gates: [{ engagementId: 'e1', serviceType: 'credit_restoration', checks: [{ key: 'fee_terms_disclosed', label: 'Fee terms disclosed', source: 'derived', passed: true, checked_at: null, notes: null }] }],
  documents: [{ key: 'government_id', label: 'Government ID', status: 'accepted' }],
};

const base = { client, clientId: 'c1', latestAnalysis: null, readiness: null, scoreHistory: [], negativeItemsCount: 0, disputes: [], creditReports: [], clientTasks: [] };

describe('OverviewTab checklists', () => {
  it('renders the checklists above the contact card when provided', () => {
    render(<OverviewTab {...base} checklists={checklists} />);
    expect(screen.getByRole('heading', { name: 'Onboarding and progress' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Required documents' })).toBeInTheDocument();
    expect(screen.getByText('Fee terms disclosed')).toBeInTheDocument();
  });

  it('omits them when not provided', () => {
    render(<OverviewTab {...base} />);
    expect(screen.queryByRole('heading', { name: 'Onboarding and progress' })).not.toBeInTheDocument();
  });
});

describe('OverviewTab recent communications', () => {
  const entries = [{ id: 'm1', at: '2026-12-01T10:00:00.000Z', kind: 'message_in' as const, title: 'Question', detail: 'Hi there', href: '/workspace/clients/c1/messages' }];

  it('shows the entries and a View all link to the Messages tab', () => {
    render(<OverviewTab {...base} recentCommunications={entries} />);
    expect(screen.getByRole('list', { name: 'Recent communications' })).toBeInTheDocument();
    expect(screen.getByText('Message from client')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute('href', '/workspace/clients/c1/messages');
  });

  it('shows an empty state, and omits the card when not provided', () => {
    const { unmount } = render(<OverviewTab {...base} recentCommunications={[]} />);
    expect(screen.getByText('No communications yet.')).toBeInTheDocument();
    unmount();
    render(<OverviewTab {...base} />);
    expect(screen.queryByText('Recent communications')).toBeNull();
  });
});

describe('OverviewTab contact editing', () => {
  const fullClient: ClientDetail = {
    ...client, phone: '555-0100', street_address: '1 Main St', city: 'Miami', state: 'FL', zip_code: '33101',
    assigned_to: null,
  };
  const identity = { date_of_birth: '1990-01-02', ssn_last_4: '1234' };
  const staff = [{ id: 'staff-1', name: 'Sam Staff' }, { id: 'staff-2', name: 'Tia Team' }];

  beforeEach(() => {
    refreshMock.mockReset();
    toastMock.error.mockReset();
  });

  const lastBody = () => {
    const calls = (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls;
    const [url, init] = calls[calls.length - 1];
    return { url, method: init.method, body: JSON.parse(String(init.body)) };
  };

  it('sends only the editable fields, with a cleared DOB as null and the assigned staff member', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as never;
    render(<OverviewTab {...base} client={fullClient} assignableStaff={staff} editableIdentity={identity} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.clear(screen.getByLabelText('Date of birth'));
    await userEvent.clear(screen.getByLabelText('City'));
    await userEvent.type(screen.getByLabelText('City'), 'Tampa');
    await userEvent.selectOptions(screen.getByLabelText('Assigned staff'), 'staff-2');
    await userEvent.click(screen.getByRole('button', { name: 'Save contact details' }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    const { url, method, body } = lastBody();
    expect(url).toBe('/api/workspace/clients/c1');
    expect(method).toBe('PUT');
    expect(body).toEqual({
      first_name: 'Ada', last_name: 'Lovelace', email: 'a@example.com', phone: '555-0100',
      street_address: '1 Main St', city: 'Tampa', state: 'FL', zip_code: '33101',
      date_of_birth: null, ssn_last_4: '1234', status: 'active', notes: null, assigned_to: 'staff-2',
    });
  });

  it('hides date of birth and SSN last 4, and never sends them, without the loaded identity (read-only viewer)', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as never;
    render(<OverviewTab {...base} client={fullClient} assignableStaff={staff} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByLabelText('Date of birth')).toBeNull();
    expect(screen.queryByLabelText('SSN last 4')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save contact details' }));
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(lastBody().body).not.toHaveProperty('date_of_birth');
    expect(lastBody().body).not.toHaveProperty('ssn_last_4');
  });

  it('shows the refusal in a toast and stays in edit mode', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'Invalid request payload' }), { status: 400 })) as never;
    render(<OverviewTab {...base} client={fullClient} assignableStaff={staff} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save contact details' }));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Invalid request payload'));
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('City')).toBeInTheDocument();
  });

  it('no longer renders the legacy readiness and activity timeline cards', () => {
    const readiness = {
      has_portal_user: false, has_signed_agreement: false, has_credit_report: false, has_analyzed_report: false,
      has_engagement: false, has_disputes: false, unfinished_client_tasks: 0, blocking_tasks: 0,
      waiting_on_client_since: null, waiting_on_client_days: null, at_risk: false, is_ready_for_round: false,
    };
    render(<OverviewTab {...base} readiness={readiness as never} />);
    expect(screen.queryByText('Onboarding & Readiness')).toBeNull();
    expect(screen.queryByText('Activity Timeline')).toBeNull();
  });

  describe('unreadable saved note handling', () => {
    const unreadableClient: ClientDetail = {
      ...fullClient,
      notes: null,
      notes_unreadable: true,
    };
    const hintText = 'The saved note could not be read. Leave this blank to keep it, or type a new note to replace it.';

    it('keep: shows the hint and omits notes when saving other fields with the notes box blank', async () => {
      global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as never;
      render(<OverviewTab {...base} client={unreadableClient} assignableStaff={staff} />);
      await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
      expect(screen.getByText(hintText)).toBeInTheDocument();
      expect(screen.getByLabelText('Clear saved note')).toBeInTheDocument();
      await userEvent.clear(screen.getByLabelText('City'));
      await userEvent.type(screen.getByLabelText('City'), 'Orlando');
      await userEvent.click(screen.getByRole('button', { name: 'Save contact details' }));

      await waitFor(() => expect(refreshMock).toHaveBeenCalled());
      expect(lastBody().body.city).toBe('Orlando');
      expect(lastBody().body).not.toHaveProperty('notes');
    });

    it('replace: sends the typed note when staff enters a replacement note', async () => {
      global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as never;
      render(<OverviewTab {...base} client={unreadableClient} assignableStaff={staff} />);
      await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await userEvent.type(screen.getByLabelText('Notes'), 'Replacement staff note');
      await userEvent.click(screen.getByRole('button', { name: 'Save contact details' }));

      await waitFor(() => expect(refreshMock).toHaveBeenCalled());
      expect(lastBody().body.notes).toBe('Replacement staff note');
    });

    it('clear: sends notes as null when staff activates Clear saved note', async () => {
      global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as never;
      render(<OverviewTab {...base} client={unreadableClient} assignableStaff={staff} />);
      await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await userEvent.click(screen.getByLabelText('Clear saved note'));
      await userEvent.click(screen.getByRole('button', { name: 'Save contact details' }));

      await waitFor(() => expect(refreshMock).toHaveBeenCalled());
      expect(lastBody().body).toHaveProperty('notes', null);
    });
  });
});
