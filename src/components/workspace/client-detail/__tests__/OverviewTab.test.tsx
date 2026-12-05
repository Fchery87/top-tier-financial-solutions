import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OverviewTab } from '@/components/workspace/client-detail/OverviewTab';
import type { ChecklistCardsProps } from '@/lib/client-workspace/checklist-types';
import type { ClientDetail } from '@/components/workspace/client-detail/types';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const client: ClientDetail = {
  id: 'c1', user_id: null, lead_id: null, first_name: 'Ada', last_name: 'Lovelace', email: 'a@example.com', phone: null,
  status: 'active', notes: null, converted_at: null, created_at: '2026-01-01T00:00:00.000Z', user_name: null,
};

const checklists: ChecklistCardsProps = {
  clientId: 'c1', canAttest: false, canWrite: false, steps: [],
  gates: [{ engagementId: 'e1', serviceType: 'credit_restoration', checks: [{ key: 'fee_terms_disclosed', label: 'Fee terms disclosed', source: 'derived', passed: true, checked_at: null, notes: null }] }],
  documents: [{ key: 'government_id', label: 'Government ID', status: 'accepted' }],
};

const base = { client, clientId: 'c1', latestAnalysis: null, readiness: null, scoreHistory: [], negativeItemsCount: 0, disputes: [], creditReports: [], clientNotes: [], clientTasks: [] };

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
