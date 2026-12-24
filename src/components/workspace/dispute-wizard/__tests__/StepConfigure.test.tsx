import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StepConfigure } from '../StepConfigure';

const useWizardContextMock = vi.hoisted(() => vi.fn());

vi.mock('../WizardContext', () => ({ useWizardContext: useWizardContextMock }));

function buildContext(targetRecipient: 'bureau' | 'creditor' | 'collector' | 'cfpb') {
  return {
    selectedClient: targetRecipient === 'cfpb' ? { id: 'client-1' } : null,
    selectedBureaus: ['experian'],
    disputeRound: targetRecipient === 'bureau' ? 1 : targetRecipient === 'cfpb' ? 3 : 2,
    setDisputeRound: vi.fn(),
    targetRecipient,
    setTargetRecipient: vi.fn(),
    priorDisputeId: targetRecipient === 'cfpb' ? 'cra-dispute-1' : '',
    setPriorDisputeId: vi.fn(),
    selectedMethodology: 'factual',
    setSelectedMethodology: vi.fn(),
    recommendedMethodology: null,
    methodologies: [],
    loadingMethodologies: false,
    generationMethod: 'ai',
    setGenerationMethod: vi.fn(),
    combineItemsPerBureau: false,
    setCombineItemsPerBureau: vi.fn(),
    requestManualReview: false,
    setRequestManualReview: vi.fn(),
    handleToggleBureau: vi.fn(),
    selectedItems: targetRecipient === 'cfpb' ? ['item-1'] : [],
    selectedPersonalItems: [],
    selectedInquiryItems: [],
    evidenceDocuments: [],
    selectedEvidenceIds: [],
    setSelectedEvidenceIds: vi.fn(),
    loadingEvidence: false,
    setShowEvidenceUploadModal: vi.fn(),
    highRiskClaims: [] as unknown[],
    requestingConfirmationKey: null,
    requestClientConfirmation: vi.fn(),
    refreshClientConfirmation: vi.fn(),
    creditReports: [],
    selectedReportId: null,
    setSelectedReportId: vi.fn(),
    discrepancySummary: null,
    loadingDiscrepancies: false,
    renderValidationMessages: () => null,
    getInstructionText: () => '',
  };
}

describe('StepConfigure direct-dispute advisory', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(['creditor', 'collector'] as const)('shows an advisory for %s without blocking the configuration', (targetRecipient) => {
    useWizardContextMock.mockReturnValue(buildContext(targetRecipient));

    render(<StepConfigure />);

    expect(screen.getByTestId('direct-dispute-advisory')).toHaveTextContent('Regulation V');
    expect(screen.getByTestId('direct-dispute-advisory')).toHaveTextContent('creates no duty to investigate');
    expect(screen.queryByText('CFPB complaint packet selected')).not.toBeInTheDocument();
  });

  it('keeps round 2 and round 3 escalations with the bureau', () => {
    const context = buildContext('bureau');
    useWizardContextMock.mockReturnValue(context);

    render(<StepConfigure />);
    fireEvent.click(screen.getByText('Round 2 - Method of Verification'));
    fireEvent.click(screen.getByText('Round 3 - New-Evidence Bureau Dispute'));

    expect(context.setDisputeRound.mock.calls).toEqual([[2], [3]]);
    expect(context.setTargetRecipient.mock.calls).toEqual([['bureau'], ['bureau']]);
  });

  it('does not show the direct-dispute advisory for a bureau recipient', () => {
    useWizardContextMock.mockReturnValue(buildContext('bureau'));

    render(<StepConfigure />);

    expect(screen.queryByTestId('direct-dispute-advisory')).not.toBeInTheDocument();
  });

  it('shows the server eligibility reason and date for a CFPB predecessor', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      eligible: false,
      reason: 'still_pending',
      eligible_at: '2026-08-15T00:00:00.000Z',
      message: 'CFPB escalation is deferred until 2026-08-15T00:00:00.000Z.',
    }), { status: 200 })) as typeof fetch;
    useWizardContextMock.mockReturnValue(buildContext('cfpb'));

    render(<StepConfigure />);

    await waitFor(() => expect(screen.getByTestId('cfpb-eligibility-preview')).toBeInTheDocument());
    expect(screen.getByTestId('cfpb-eligibility-preview')).toHaveTextContent('still pending');
    expect(screen.getByTestId('cfpb-eligibility-preview')).toHaveTextContent('August 15, 2026');
  });
});

describe('StepConfigure client confirmation', () => {
  it('shows a client confirmation panel per high-risk item and no staff override', () => {
    useWizardContextMock.mockReturnValue({
      ...buildContext('bureau'),
      highRiskClaims: [{
        key: 'inquiry:inq-1:unauthorized_inquiry',
        itemKind: 'inquiry',
        itemId: 'inq-1',
        itemLabel: 'Inquiry Bank',
        bureau: 'equifax',
        claimType: 'unauthorized_inquiry',
        confirmation: { state: 'awaiting_client_confirmation', packetId: 'packet-1' },
      }],
    });

    render(<StepConfigure />);

    expect(screen.getByTestId('client-confirmation-inquiry:inq-1:unauthorized_inquiry')).toHaveTextContent('Inquiry Bank · Equifax · Unauthorized inquiry');
    expect(screen.queryByText(/verbal verification/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/override/i)).not.toBeInTheDocument();
  });
});

describe('StepConfigure settings with no policy effect', () => {
  it('has no confidence threshold or aggressiveness controls, even in AI mode', () => {
    useWizardContextMock.mockReturnValue({ ...buildContext('bureau'), generationMethod: 'ai' });

    const { container } = render(<StepConfigure />);

    expect(container.querySelector('[data-analysis-settings]')).toBeNull();
    expect(screen.queryByText(/confidence threshold/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/aggressiveness/i)).not.toBeInTheDocument();
  });

  it('lists addresses on file for a direct dispute without a selector that affects requests', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      addresses: [{ normalizedName: 'beta recovery', entityType: 'collector', street: '2 Beta Road', city: 'Dallas', state: 'TX', zip: '75201' }],
    }), { status: 200 })) as typeof fetch;
    useWizardContextMock.mockReturnValue(buildContext('collector'));

    render(<StepConfigure />);

    await waitFor(() => expect(screen.getByText(/beta recovery — Dallas, TX/)).toBeInTheDocument());
    expect(screen.queryByLabelText('Saved recipient addresses')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /recipient/i })).not.toBeInTheDocument();
  });
});

describe('StepConfigure a creditor name close to a saved one', () => {
  const addresses = [{ normalizedName: 'portfolio recovery associates llc', entityType: 'collector', street: '1 Sample Road', city: 'Dallas', state: 'TX', zip: '75201' }];
  const show = async (creditorName: string) => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ addresses }), { status: 200 })) as typeof fetch;
    useWizardContextMock.mockReturnValue({ ...buildContext('collector'), selectedItems: ['item-1'], negativeItems: [{ id: 'item-1', creditor_name: creditorName, item_type: 'collection' }] });
    render(<StepConfigure />);
    await waitFor(() => expect(screen.getByText(/Dallas, TX/)).toBeInTheDocument());
  };

  it('warns that it may be the same company, and uses neither address for it', async () => {
    await show('Portfolio Recovery');

    expect(screen.getByTestId('similar-creditor-warning')).toHaveTextContent('“Portfolio Recovery” may be the same company as the saved “portfolio recovery associates llc”');
    expect(screen.getByTestId('similar-creditor-warning')).toHaveTextContent('not used for it');
  });

  it('says nothing when the name is saved as written', async () => {
    await show('Portfolio Recovery Associates LLC');

    expect(screen.queryByTestId('similar-creditor-warning')).not.toBeInTheDocument();
  });
});
