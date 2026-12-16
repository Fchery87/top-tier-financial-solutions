import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import PortalOverview from '../PortalOverview';
import type { PortalOverview as Overview } from '@/lib/portal/overview';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// Self-fetching cards are covered by their own tests.
vi.mock('../PortalLetterApprovals', () => ({ default: () => null }));
vi.mock('../PortalHighRiskConfirmations', () => ({ default: () => null }));

const loaded: Extract<Overview, { has_client: true }> = {
  has_client: true,
  engagement: {
    id: 'eng-1', service_type: 'credit_restoration', status: 'active', lifecycle_stage: 'onboarding_documents_required',
    opened_at: '2026-12-01T00:00:00.000Z', closed_at: null, closure_reason: null,
  },
  agreement: { id: 'agr-1', status: 'signed', signed_at: '2026-12-10T00:00:00.000Z', cancellation_deadline: '2026-12-16T00:00:00.000Z', cancellation_deadline_label: 'Wednesday, December 16, 2026 at 11:59 PM HST', cancellation_window: 'open', cancelled_at: null, open_cancellation: { id: 'agr-1', signed_at: '2026-12-10T00:00:00.000Z', cancellation_deadline: '2026-12-17T09:59:59.999Z', cancellation_deadline_label: 'Wednesday, December 16, 2026 at 11:59 PM HST' } },
  onboarding: {
    engagement_id: 'eng-1', is_ready_for_first_work: false,
    blockers: [{ key: 'proof_of_address_uploaded', label: 'Proof of address uploaded' }],
    document_checklist: [{ key: 'identity_document', label: 'Identity document', completed: true }, { key: 'proof_of_address', label: 'Proof of address', completed: false }],
  },
  progress: {
    engagement_id: 'eng-1', lifecycle_stage: 'onboarding_documents_required',
    tasks: { total_visible: 2, open: 1, blocking_open: 0 },
    documents: { completed: 1, total_required: 2 },
    dispute_cycles: { total: 0, active: 0 },
    outcomes: { deleted: 3, updated: 1, verified: 0 },
    report_history: { pulls: 1 },
  },
  tasks: [], disputes: [], dispute_stats: { total: 0, in_progress: 0, deleted: 0, awaiting: 0 },
  score_history: [], score_summary: null, documents: [], unread_threads: 2,
};

describe('PortalOverview', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) })));
  afterEach(() => vi.unstubAllGlobals());

  it('shows a set-up state, not "No Active Cases", for a user with no client record', () => {
    render(<PortalOverview overview={{ has_client: false }} />);
    expect(screen.getByRole('heading', { name: 'Your portal is being set up' })).toBeInTheDocument();
    expect(screen.queryByText(/No Active Cases/i)).not.toBeInTheDocument();
  });

  it('shows the engagement, onboarding blockers, document checklist and progress from service_engagements', () => {
    render(<PortalOverview overview={loaded} />);
    expect(screen.getByText('Credit restoration')).toBeInTheDocument();
    expect(screen.getByText('Onboarding documents required')).toBeInTheDocument();
    expect(screen.getByText('Proof of address uploaded')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 required documents accepted')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /2 unread messages/ })).toHaveAttribute('href', '/portal/messages');
  });

  it('tells the client while the Cancellation Window is open and links to the agreement', () => {
    render(<PortalOverview overview={loaded} />);
    expect(screen.getByRole('link', { name: /cancel/i })).toHaveAttribute('href', '/portal/agreement');
    expect(screen.getByRole('link', { name: /cancel/i })).toHaveTextContent('11:59 PM HST');
  });

  it('keeps the cancel notice while a newer agreement is pending', () => {
    render(<PortalOverview overview={{ ...loaded, agreement: { ...loaded.agreement!, id: 'agr-2', status: 'pending', signed_at: null, cancellation_deadline: null, cancellation_deadline_label: null, cancellation_window: 'not_applicable' } }} />);
    expect(screen.getByRole('link', { name: /cancel/i })).toHaveTextContent('11:59 PM HST');
    expect(screen.getByRole('link', { name: /Review and sign/ })).toBeInTheDocument();
  });

  it('says plainly that a cancelled engagement is closed and no fee will be charged', () => {
    render(<PortalOverview overview={{
      ...loaded,
      engagement: { ...loaded.engagement!, status: 'closed', lifecycle_stage: 'closed', closed_at: '2026-12-11T00:00:00.000Z', closure_reason: 'cancelled_by_client' },
      agreement: { ...loaded.agreement!, status: 'cancelled', cancellation_window: 'not_applicable', cancelled_at: '2026-12-11T00:00:00.000Z', open_cancellation: null },
    }} />);
    expect(screen.getByText(/You cancelled your service agreement/)).toBeInTheDocument();
    expect(screen.getByText(/no fees will be charged/i)).toBeInTheDocument();
  });

  it('shows a waiting state for a client with no engagement yet', () => {
    render(<PortalOverview overview={{ ...loaded, engagement: null, agreement: null, onboarding: { engagement_id: null, blockers: [], is_ready_for_first_work: false } }} />);
    expect(screen.getByText(/We are preparing your engagement/)).toBeInTheDocument();
  });
});
