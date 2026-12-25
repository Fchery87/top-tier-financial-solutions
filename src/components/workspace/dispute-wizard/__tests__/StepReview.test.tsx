import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StepReview } from '../StepReview';

const useWizardContextMock = vi.hoisted(() => vi.fn());
const letterStudioMock = vi.hoisted(() => vi.fn(({ disputeId }: { disputeId: string }) => <div data-testid="letter-studio">{disputeId}</div>));

vi.mock('../WizardContext', () => ({ useWizardContext: useWizardContextMock }));
vi.mock('@/components/workspace/disputes/LetterStudio', () => ({ LetterStudio: letterStudioMock }));

function buildContext() {
  return {
    generationMethod: 'ai',
    aiAnalysisResults: [],
    aiAnalysisSummary: null,
    setCurrentStep: vi.fn(),
    generatedLetters: [{
      id: 'draft-1',
      content: 'Generated draft',
      bureau: 'experian',
      round: 1,
      disputeType: 'standard',
      reasonCodes: ['verification_required'],
      items: [{ id: 'item-1', kind: 'tradeline', creditorName: 'Example Bank' }],
      combined: false,
    }],
    setGeneratedLetters: vi.fn(),
    bulkSendDate: '',
    setBulkSendDate: vi.fn(),
    markingAsSent: false,
    bulkSentSuccess: false,
    handleBulkMarkAsSent: vi.fn(),
    selectedEvidenceIds: [],
    evidenceDocuments: [],
    setShowEvidenceUploadModal: vi.fn(),
    handleRemoveEvidence: vi.fn(),
    copyToClipboard: vi.fn(),
    downloadLetter: vi.fn(),
    renderValidationMessages: () => null,
  };
}

describe('StepReview Letter Studio integration', () => {
  beforeEach(() => vi.clearAllMocks());

  it('mounts Letter Studio with the persisted generated dispute ID', () => {
    useWizardContextMock.mockReturnValue(buildContext());

    render(<StepReview />);

    expect(screen.getByTestId('letter-studio')).toHaveTextContent('draft-1');
    expect(letterStudioMock.mock.calls[0]?.[0]).toMatchObject({
      disputeId: 'draft-1',
      initialLetter: 'Generated draft',
    });
  });

  it('says which letters were not generated beside the ones that were', () => {
    useWizardContextMock.mockReturnValue({ ...buildContext(), generationFailure: 'Could not generate the equifax letter: Record the result' });
    render(<StepReview />);
    expect(screen.getByRole('alert')).toHaveTextContent('Some letters were not generated');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not generate the equifax letter: Record the result');
  });

  it('shows no warning when every letter was generated', () => {
    useWizardContextMock.mockReturnValue({ ...buildContext(), generationFailure: null });
    render(<StepReview />);
    expect(screen.queryByText('Some letters were not generated')).toBeNull();
  });

  const twoLetters = () => {
    const context = buildContext();
    const creditorLetter = (id: string, creditorName: string) => ({ ...context.generatedLetters[0], id, bureau: 'direct', items: [{ id, kind: 'tradeline', creditorName }] });
    return {
      ...context,
      targetRecipient: 'collector',
      generatedLetters: [creditorLetter('draft-a', 'Acme Collections'), creditorLetter('draft-b', 'Beta Recovery')],
    };
  };

  it('labels each creditor letter by creditor, with its own method and tracking number', () => {
    const setSubmissionMethodsByLetter = vi.fn();
    const setTrackingNumbersByLetter = vi.fn();
    useWizardContextMock.mockReturnValue({ ...twoLetters(), submissionMethodsByLetter: { 'draft-a': 'email' }, setSubmissionMethodsByLetter, setTrackingNumbersByLetter });

    render(<StepReview />);
    expect(screen.getByLabelText('Acme Collections submission method')).toHaveValue('email');
    expect(screen.getByLabelText('Beta Recovery submission method')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Beta Recovery submission method'), { target: { value: 'certified_mail' } });
    fireEvent.change(screen.getByLabelText('Beta Recovery tracking number'), { target: { value: 'B-1' } });

    expect(setSubmissionMethodsByLetter).toHaveBeenCalledWith({ 'draft-a': 'email', 'draft-b': 'certified_mail' });
    expect(setTrackingNumbersByLetter).toHaveBeenCalledWith({ 'draft-b': 'B-1' });
    expect(screen.getByRole('button', { name: /mark all 2 disputes as sent/i })).toBeDisabled();
  });

  it('locks every send field while saving', () => {
    useWizardContextMock.mockReturnValue({ ...twoLetters(), markingAsSent: true });
    render(<StepReview />);
    expect(screen.getByLabelText('Send Date')).toBeDisabled();
    for (const creditor of ['Acme Collections', 'Beta Recovery']) {
      expect(screen.getByLabelText(`${creditor} submission method`)).toBeDisabled();
      expect(screen.getByLabelText(`${creditor} tracking number`)).toBeDisabled();
    }
  });

  it('labels CFPB letters "CFPB", the recipient they are recorded as sent to', () => {
    useWizardContextMock.mockReturnValue({ ...twoLetters(), targetRecipient: 'cfpb' });
    render(<StepReview />);
    expect(screen.getByLabelText('CFPB 1 (Acme Collections) submission method')).toBeInTheDocument();
    expect(screen.getByLabelText('CFPB 2 (Beta Recovery) submission method')).toBeInTheDocument();
  });

  it('enables Mark All once every letter has a method', () => {
    useWizardContextMock.mockReturnValue({ ...twoLetters(), submissionMethodsByLetter: { 'draft-a': 'email', 'draft-b': 'email' } });
    render(<StepReview />);
    expect(screen.getByRole('button', { name: /mark all 2 disputes as sent/i })).toBeEnabled();
  });

  it('goes back to the configuration step from the AI analysis summary', () => {
    const context = {
      ...buildContext(),
      aiAnalysisSummary: { averageConfidence: 0.7, itemCount: 1, recommendedMethodology: 'factual', allReasonCodes: [], allMetro2Violations: [] },
    };
    useWizardContextMock.mockReturnValue(context);

    render(<StepReview />);
    fireEvent.click(screen.getByRole('button', { name: /back to configuration/i }));

    expect(context.setCurrentStep).toHaveBeenCalledWith(3);
  });
});

describe('StepReview sent letters', () => {
  const context = (sent: string[]) => {
    const base = buildContext();
    return {
      ...base,
      generatedLetters: [{ ...base.generatedLetters[0], id: 'draft-a', bureau: 'experian' }, { ...base.generatedLetters[0], id: 'draft-b', bureau: 'equifax' }],
      submissionMethodsByLetter: { 'draft-a': 'email', 'draft-b': 'email' },
      sentLetterIds: new Set(sent),
    };
  };

  it('makes a sent letter read-only and says it is sent', () => {
    useWizardContextMock.mockReturnValue(context(['draft-a']));
    render(<StepReview />);

    expect(screen.getByLabelText('experian submission method')).toBeDisabled();
    expect(screen.getByLabelText('experian tracking number')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('experian tracking number')).toHaveAccessibleDescription(/sent/i);
    expect(screen.getByLabelText('equifax submission method')).toBeEnabled();
    expect(screen.getByLabelText('equifax tracking number')).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('Send Date')).toBeEnabled();
    expect(screen.getByRole('button', { name: /mark 1 remaining dispute as sent/i })).toBeEnabled();
  });

  it('locks the shared date and the button once every letter is sent', () => {
    useWizardContextMock.mockReturnValue(context(['draft-a', 'draft-b']));
    render(<StepReview />);

    expect(screen.getByLabelText('Send Date')).toBeDisabled();
    expect(screen.getByRole('button', { name: /all disputes marked as sent/i })).toBeDisabled();
  });
});

describe('StepReview analysis summary', () => {
  it('shows the strategy the letters were written with, not a recommendation that was not used', () => {
    useWizardContextMock.mockReturnValue({
      ...buildContext(),
      aiAnalysisSummary: { itemCount: 1, averageConfidence: 0.9, recommendedMethodology: 'metro2_compliance', allReasonCodes: [], allMetro2Violations: [] },
      selectedMethodology: 'goodwill', targetRecipient: 'creditor', disputeRound: 1, methodologies: [],
    });

    render(<StepReview />);

    expect(screen.getByText('goodwill')).toBeInTheDocument();
    expect(screen.queryByText('metro2 compliance')).toBeNull();
  });
});
