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
