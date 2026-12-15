import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ClientSidebar } from '@/components/workspace/client-detail/ClientSidebar';
import type { ClientSummary } from '@/lib/client-workspace/loaders';

const summary: ClientSummary = {
  id: 'c1',
  name: 'Jane Doe',
  email: 'jane@example.com',
  phone: '555-0100',
  assignedTo: { id: 'u1', name: 'Sam Staff' },
  engagement: { id: 'e1', serviceType: 'credit_restoration', stage: 'awaiting_response', round: 2 },
  activeEngagements: [{ id: 'e1', serviceType: 'credit_restoration', stage: 'awaiting_response' }],
  canManageEngagements: true,
  archivedAt: null,
  scores: {
    transunion: 600,
    experian: 642,
    equifax: 580,
    changeSinceFirst: { transunion: null, experian: 24, equifax: -5 },
  },
  balanceDueCents: 123450,
  nextAction: { label: 'Send agreement', href: '/workspace/clients/c1/overview' },
  openRequestCount: 0,
};

describe('ClientSidebar', () => {
  it('shows contact, staff, scores with signed change, balance and next action link', () => {
    render(<ClientSidebar summary={summary} />);
    expect(screen.getAllByText('Jane Doe').length).toBeGreaterThan(0);
    expect(screen.getAllByText('555-0100')[0]).toBeInTheDocument();
    expect(screen.getAllByText('Sam Staff')[0]).toBeInTheDocument();
    expect(screen.getAllByLabelText('Experian 642, up 24 since first report')[0]).toHaveTextContent('+24');
    expect(screen.getAllByLabelText('Equifax 580, down 5 since first report')[0]).toHaveTextContent('−5');
    expect(screen.getAllByLabelText('TransUnion 600, no change data')[0]).toHaveTextContent('—');
    expect(screen.getAllByText('$1,234.50')[0]).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Send agreement/ })[0]).toHaveAttribute('href', '/workspace/clients/c1/overview');
  });
});
