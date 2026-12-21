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

  it('records a submission method for each bureau', () => {
    const setSubmissionMethodsByBureau = vi.fn();
    const context = buildContext();
    useWizardContextMock.mockReturnValue({
      ...context,
      generatedLetters: [context.generatedLetters[0], { ...context.generatedLetters[0], id: 'draft-2', bureau: 'transunion' }],
      submissionMethodsByBureau: { experian: 'email' },
      setSubmissionMethodsByBureau,
    });

    render(<StepReview />);
    expect(screen.getByLabelText('experian submission method')).toHaveValue('email');
    fireEvent.change(screen.getByLabelText('transunion submission method'), { target: { value: 'certified_mail' } });

    expect(setSubmissionMethodsByBureau).toHaveBeenCalledWith({ experian: 'email', transunion: 'certified_mail' });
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
