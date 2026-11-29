import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChecklistCards, type ChecklistCardsProps } from '@/components/workspace/client-detail/ChecklistCards';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const props: ChecklistCardsProps = {
  clientId: 'c1',
  engagementId: 'e1',
  canAttest: true,
  canWrite: true,
  gateChecks: [
    { key: 'fee_terms_disclosed', label: 'Fee terms disclosed', source: 'derived', passed: true, checked_at: null, notes: null },
    { key: 'onboarding_review_complete', label: 'Onboarding review complete', source: 'attested', passed: false, checked_at: null, notes: null },
  ],
  steps: [
    { key: 'report_imported', label: 'Credit report imported', done: true },
    { key: 'first_package', label: 'First dispute package submitted', done: false },
  ],
  documents: [
    { key: 'government_id', label: 'Government ID', status: 'missing' },
    { key: 'proof_of_address', label: 'Proof of address', status: 'pending_review' },
    { key: 'signed_agreement', label: 'Signed agreement', status: 'accepted' },
  ],
};

function respond(status: number, body: unknown = {}) {
  global.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status })) as never;
}

describe('ChecklistCards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    respond(200);
  });

  it('renders the two cards as labelled lists', () => {
    render(<ChecklistCards {...props} />);
    expect(screen.getByRole('heading', { name: 'Onboarding and progress' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Required documents' })).toBeInTheDocument();
    expect(screen.getAllByRole('list').length).toBeGreaterThanOrEqual(2);
  });

  it('shows gate checks and steps as text states, not colour alone', () => {
    render(<ChecklistCards {...props} />);
    const gate = screen.getByRole('list', { name: 'Compliance gate checks' });
    const fee = within(gate).getByText('Fee terms disclosed').closest('li') as HTMLElement;
    expect(within(fee).getByText('Passed')).toBeInTheDocument();
    expect(within(fee).getByText('From records')).toBeInTheDocument();
    const review = within(gate).getByText('Onboarding review complete').closest('li') as HTMLElement;
    expect(within(review).getByText('Open')).toBeInTheDocument();
    const steps = screen.getByRole('list', { name: 'Stage steps' });
    expect(within(steps.children[0] as HTMLElement).getByText('Done')).toBeInTheDocument();
    expect(within(steps.children[1] as HTMLElement).getByText('Open')).toBeInTheDocument();
  });

  it('renders every required document status as text', () => {
    render(<ChecklistCards {...props} />);
    const list = screen.getByRole('list', { name: 'Required documents' });
    const rows = within(list).getAllByRole('listitem');
    expect(within(rows[0]).getByText('Missing')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Needs review')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Accepted')).toBeInTheDocument();
  });

  it.each([
    ['requested', 'Requested'],
    ['rejected', 'Rejected'],
  ] as const)('labels %s documents', (status, text) => {
    render(<ChecklistCards {...props} documents={[{ key: 'government_id', label: 'Government ID', status }]} />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('offers Request on a missing document and Review on one waiting for review', () => {
    render(<ChecklistCards {...props} />);
    expect(screen.getByRole('button', { name: 'Request Government ID' })).toBeInTheDocument();
    const review = screen.getByRole('link', { name: 'Review Proof of address' });
    expect(review).toHaveAttribute('href', '/workspace/clients/c1/documents');
    expect(screen.queryByRole('button', { name: /Request Proof of address/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Request Signed agreement/ })).not.toBeInTheDocument();
  });

  it('offers a new request for a rejected document and none for a requested one', () => {
    render(<ChecklistCards {...props} documents={[
      { key: 'government_id', label: 'Government ID', status: 'rejected' },
      { key: 'proof_of_address', label: 'Proof of address', status: 'requested' },
    ]} />);
    expect(screen.getByRole('button', { name: 'Request Government ID' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Request Proof of address/ })).not.toBeInTheDocument();
  });

  it('hides write actions without write access', () => {
    render(<ChecklistCards {...props} canWrite={false} canAttest={false} />);
    expect(screen.queryByRole('button', { name: /^Request / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Attest|Revoke/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review Proof of address' })).toBeInTheDocument();
  });

  it('sends a document request and refreshes', async () => {
    const user = userEvent.setup();
    render(<ChecklistCards {...props} />);
    await user.click(screen.getByRole('button', { name: 'Request Government ID' }));
    await user.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('/api/workspace/clients/c1/requests');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ kind: 'upload_document', documentType: 'government_id' });
  });

  it('shows the server error when a request fails', async () => {
    respond(409, { error: 'Already requested' });
    const user = userEvent.setup();
    render(<ChecklistCards {...props} />);
    await user.click(screen.getByRole('button', { name: 'Request Government ID' }));
    await user.click(screen.getByRole('button', { name: 'Send request' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Already requested');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('attests an attested check with a note and refreshes', async () => {
    const user = userEvent.setup();
    render(<ChecklistCards {...props} />);
    await user.click(screen.getByRole('button', { name: 'Attest' }));
    await user.type(screen.getByLabelText('What did you confirm, and where is the record?'), 'Checked the file');
    await user.click(screen.getAllByRole('button', { name: 'Attest' }).at(-1)!);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('/api/workspace/service-engagements/e1/compliance-gate');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ checkKey: 'onboarding_review_complete', passed: true, notes: 'Checked the file' });
  });

  it('explains when there is no active engagement or no gate access', () => {
    const { rerender } = render(<ChecklistCards {...props} engagementId={null} gateChecks={null} steps={[]} />);
    expect(screen.getByText('No active engagement yet.')).toBeInTheDocument();
    rerender(<ChecklistCards {...props} gateChecks={null} />);
    expect(screen.getByText('The onboarding checks are not available to your role.')).toBeInTheDocument();
  });
});
