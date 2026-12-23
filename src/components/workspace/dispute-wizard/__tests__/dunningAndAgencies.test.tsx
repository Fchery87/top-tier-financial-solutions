import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAllSecondaryBureaus } from '@/lib/secondary-bureaus';
import { buildLetterGenerationPayload } from '../services/buildLetterGenerationPayload';
import { planCyclePrefill } from '../services/cyclePrefill';
import { StepConfigure } from '../StepConfigure';
import { itemAppearsOnBureau, SECONDARY_BUREAUS } from '../types';
import type { LetterGenerationBuilderInput } from '../types/letter-generation';

const useWizardContextMock = vi.hoisted(() => vi.fn());
vi.mock('../WizardContext', () => ({ useWizardContext: useWizardContextMock }));

const item = (id: string) => ({
  id, creditor_name: `Creditor ${id}`, original_creditor: null, item_type: 'collection', amount: 100,
  date_reported: null, bureau: null, bureaus: ['experian'], on_transunion: false, on_experian: true, on_equifax: false,
  risk_severity: 'medium', recommended_action: null, disposition: 'disputable',
});

const builder = (overrides: Partial<LetterGenerationBuilderInput> = {}): LetterGenerationBuilderInput => ({
  selectedClientId: 'c-1',
  negativeItems: [item('n-1')] as never,
  selectedItems: ['n-1'],
  personalInfoItems: [], selectedPersonalItems: [], inquiryItems: [], selectedInquiryItems: [],
  generationMethod: 'template', selectedReasonCodes: [], effectiveAnalyses: [], effectiveSummary: null,
  selectedMethodology: 'debt_validation', selectedBureaus: ['experian'], targetRecipient: 'collector',
  selectedDisputeType: 'standard', disputeRound: 2, customReason: '', combineItemsPerBureau: false,
  selectedEvidenceIds: [], requestManualReview: false, getInstructionText: () => '', hasItemInstruction: () => false,
  getItemReasonCode: () => 'wrong_balance', itemAppearsOnBureau, dunningNoticeDate: '2026-12-01',
  ...overrides,
});

describe('collection notice date in the payload', () => {
  it('goes with a debt-validation letter as the date typed', () => {
    const { requests } = buildLetterGenerationPayload(builder());
    expect(requests.map((request) => request.body.dunningNoticeDate)).toEqual(['2026-12-01']);
  });

  it('goes with a combined debt-validation letter', () => {
    const { requests } = buildLetterGenerationPayload(builder({ targetRecipient: 'bureau', combineItemsPerBureau: true }));
    expect(requests[0].combined).toBe(true);
    expect(requests[0].body.dunningNoticeDate).toBe('2026-12-01');
  });

  it.each([
    ['another strategy', { selectedMethodology: 'goodwill' }],
    ['no date', { dunningNoticeDate: '' }],
  ])('is left out for %s', (_name, overrides) => {
    const { requests } = buildLetterGenerationPayload(builder(overrides));
    expect(requests[0].body).not.toHaveProperty('dunningNoticeDate');
  });
});

describe('one collection notice date for one debt', () => {
  it('is not sent when several debts are selected', () => {
    const negativeItems = [item('n-1'), item('n-2')] as never;
    for (const combineItemsPerBureau of [false, true]) {
      const { requests } = buildLetterGenerationPayload(builder({ negativeItems, selectedItems: ['n-1', 'n-2'], targetRecipient: 'bureau', combineItemsPerBureau }));
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) expect(request.body).not.toHaveProperty('dunningNoticeDate');
    }
  });

  it.each([
    ['two debts', ['n-1', 'n-2']],
    ['no debt', []],
  ])('is not offered with %s selected', (_name, selectedItems) => {
    useWizardContextMock.mockReturnValue(context({ selectedItems }));
    render(<StepConfigure />);
    expect(screen.queryByLabelText('Collection notice date (optional)')).toBeNull();
  });

  it('says what the date does, and how the window is measured', () => {
    useWizardContextMock.mockReturnValue(context({ dunningNoticeDate: '2026-01-01' }));
    render(<StepConfigure />);
    expect(screen.getByLabelText('Collection notice date (optional)')).toHaveAccessibleDescription(/you see a warning here\. It is for staff and is not printed in the letter/);
    expect(screen.getByRole('status')).toHaveTextContent('runs from the day the client received the notice');
  });
});

describe('typed item instructions and the AI method', () => {
  it('says the instructions will not be used', () => {
    useWizardContextMock.mockReturnValue(context({ generationMethod: 'ai', getInstructionText: () => 'Paid on March 3.' }));
    render(<StepConfigure />);
    expect(screen.getByRole('status')).toHaveTextContent('will not use the instructions typed for individual items');
  });

  it.each([['template', 'Paid on March 3.'], ['ai', '']])('stays quiet for %s with "%s"', (generationMethod, typed) => {
    useWizardContextMock.mockReturnValue(context({ generationMethod, getInstructionText: () => typed }));
    render(<StepConfigure />);
    expect(screen.queryByText(/will not use the instructions/)).toBeNull();
  });
});

describe('generation method in the payload', () => {
  it.each(['template', 'ai'] as const)('sends %s for single and combined letters', (generationMethod) => {
    const methods = [false, true].flatMap((combineItemsPerBureau) =>
      buildLetterGenerationPayload(builder({ generationMethod, targetRecipient: 'bureau', combineItemsPerBureau }))
        .requests.map((request) => request.body.generationMethod));
    expect(methods).toEqual([generationMethod, generationMethod]);
  });
});

describe('item instructions in the payload', () => {
  it('sends no empty instruction for an item with a preset reason', () => {
    const overrides = { selectedMethodology: 'factual', targetRecipient: 'bureau' as const, hasItemInstruction: () => true };
    const combined = buildLetterGenerationPayload(builder({ ...overrides, combineItemsPerBureau: true })).requests[0];
    expect(combined.body.perItemInstructions).toEqual({});
    expect(buildLetterGenerationPayload(builder(overrides)).requests[0].body.customReason).toBeUndefined();
  });
});

function context(overrides: Record<string, unknown> = {}) {
  return {
    selectedClient: null, selectedBureaus: ['experian'], disputeRound: 2, setDisputeRound: vi.fn(),
    targetRecipient: 'collector', setTargetRecipient: vi.fn(), priorDisputeId: '', setPriorDisputeId: vi.fn(),
    selectedMethodology: 'debt_validation', setSelectedMethodology: vi.fn(), recommendedMethodology: null,
    methodologies: [], loadingMethodologies: false, generationMethod: 'template', setGenerationMethod: vi.fn(),
    combineItemsPerBureau: false, setCombineItemsPerBureau: vi.fn(), requestManualReview: false,
    setRequestManualReview: vi.fn(), handleToggleBureau: vi.fn(), selectedItems: ['n-1'], selectedPersonalItems: [],
    negativeItems: [], itemDisputeInstructions: new Map(), updateItemInstruction: vi.fn(), updateItemCustomReasonCode: vi.fn(),
    selectedInquiryItems: [], evidenceDocuments: [], selectedEvidenceIds: [], setSelectedEvidenceIds: vi.fn(),
    loadingEvidence: false, setShowEvidenceUploadModal: vi.fn(), highRiskClaims: [], requestingConfirmationKey: null,
    requestClientConfirmation: vi.fn(), refreshClientConfirmation: vi.fn(), creditReports: [], selectedReportId: null,
    setSelectedReportId: vi.fn(), discrepancySummary: null, loadingDiscrepancies: false,
    renderValidationMessages: () => null, aiAnalysisSummary: null, getInstructionText: () => '', dunningNoticeDate: '', setDunningNoticeDate: vi.fn(),
    ...overrides,
  };
}

describe('collection notice date field', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 11pm in New York on the 21st is already the 22nd in UTC.
    vi.setSystemTime(new Date('2026-12-22T04:00:00.000Z'));
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ addresses: [] }) })) as never;
  });
  afterEach(() => vi.useRealTimers());

  it('is offered for debt validation, capped at the business date', () => {
    const state = context();
    useWizardContextMock.mockReturnValue(state);
    render(<StepConfigure />);

    const field = screen.getByLabelText('Collection notice date (optional)');
    expect(field).toHaveAttribute('type', 'date');
    expect(field).toHaveAttribute('max', '2026-12-21');
    fireEvent.change(field, { target: { value: '2026-12-01' } });
    expect(state.setDunningNoticeDate).toHaveBeenCalledWith('2026-12-01');
    expect(screen.queryByText(/More than 30 days have passed since the recorded/)).toBeNull();
  });

  it('shows the elapsed-window notice for an old date', () => {
    useWizardContextMock.mockReturnValue(context({ dunningNoticeDate: '2026-10-01' }));
    render(<StepConfigure />);
    expect(screen.getByRole('status')).toHaveTextContent('More than 30 days have passed since the recorded collection notice date.');
  });

  it('refuses a future date with a visible reason', () => {
    useWizardContextMock.mockReturnValue(context({ dunningNoticeDate: '2027-01-01' }));
    render(<StepConfigure />);
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be in the future');
  });

  it('is not offered for another strategy', () => {
    useWizardContextMock.mockReturnValue(context({ selectedMethodology: 'goodwill' }));
    render(<StepConfigure />);
    expect(screen.queryByLabelText('Collection notice date (optional)')).toBeNull();
  });
});

describe('secondary agencies in the wizard', () => {
  it('offers all seven, from the shared list', () => {
    expect(SECONDARY_BUREAUS.map((bureau) => bureau.code)).toEqual(getAllSecondaryBureaus().map((bureau) => bureau.id));
    expect(SECONDARY_BUREAUS.every((bureau) => bureau.label)).toBe(true);
  });
});

describe('round list prefill of non-tradeline entries', () => {
  const entry = (itemKind: string, id: string, bureaus: string[]) => ({
    negativeItemId: id, itemId: id, itemKind, bureaus, reasonCode: 'verification_required', reasonText: 'x', evidenceDocumentIds: ['doc-1'],
  });
  const cycle = (items: ReturnType<typeof entry>[]) => ({ id: 'cy-1', status: 'draft', clientId: 'c-1', items }) as never;
  const personal = [{ id: 'p-1', bureau: 'equifax', type: 'name', value: 'x' }];
  const inquiries = [{ id: 'q-1', bureau: 'transunion', creditor_name: 'Lender' }];

  it('preselects personal-information, inquiry and agency entries instead of calling them missing', () => {
    const plan = planCyclePrefill(
      cycle([entry('personal_info', 'p-1', ['equifax']), entry('inquiry', 'q-1', ['transunion']), entry('secondary_bureau', 'ars', ['ars'])]),
      [], itemAppearsOnBureau, personal, inquiries,
    );

    expect(plan.selectedPersonalItems).toEqual(['p-1']);
    expect(plan.selectedInquiryItems).toEqual(['q-1']);
    // Neither item is reported by ARS, so it gets no letter and says so.
    expect(plan.selectedBureaus).toEqual(['transunion', 'equifax']);
    expect(plan.selectedEvidenceIds).toEqual(['doc-1']);
    expect(plan.notices).toEqual([expect.stringMatching(/ARS.*no .*letter will be generated/)]);
  });

  it('asks staff to choose items for an agency entry that has none', () => {
    const plan = planCyclePrefill(cycle([entry('secondary_bureau', 'ars', ['ars'])]), [], itemAppearsOnBureau, [], []);
    expect(plan.selectedBureaus).toEqual(['ars']);
    expect(plan.notices).toEqual([expect.stringContaining('ARS')]);
  });

  it('still reports an entry whose item has gone', () => {
    const plan = planCyclePrefill(cycle([entry('inquiry', 'gone', ['experian'])]), [], itemAppearsOnBureau, personal, inquiries);
    expect(plan.notices).toEqual([expect.stringContaining('no longer on the client')]);
    expect(plan.selectedBureaus).toEqual([]);
  });
});
