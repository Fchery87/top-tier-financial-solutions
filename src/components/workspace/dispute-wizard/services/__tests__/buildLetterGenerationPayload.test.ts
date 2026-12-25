import { describe, expect, it } from 'vitest';
import { buildLetterGenerationPayload } from '../buildLetterGenerationPayload';
import type { AIAnalysisResult, AIAnalysisSummary, InquiryItem, NegativeItem, PersonalInfoItem, RecipientAddress } from '../../types';
import type { LetterGenerationBuilderInput } from '../../types/letter-generation';

const tradeline: NegativeItem = {
  id: 'neg-1',
  creditor_name: 'Bank One',
  original_creditor: 'Original Bank',
  account_number: '1234',
  item_type: 'collection',
  amount: 500,
  date_reported: '2026-01-01',
  bureau: 'combined',
  bureaus: ['transunion', 'experian'],
  on_transunion: true,
  on_experian: true,
  on_equifax: false,
  risk_severity: 'high',
  recommended_action: 'dispute',
};

const personalItem: PersonalInfoItem = {
  id: 'pi-1',
  bureau: 'experian',
  type: 'old_address',
  value: '123 Old St',
};

const inquiry: InquiryItem = {
  id: 'inq-1',
  creditor_name: 'Inquiry Bank',
  bureau: 'equifax',
  inquiry_date: '2025-01-01',
  inquiry_type: 'hard',
  is_past_fcra_limit: true,
  days_since_inquiry: 800,
};

const analysis: AIAnalysisResult = {
  itemId: 'neg-1',
  creditorName: 'Bank One',
  itemType: 'collection',
  suggestedMethodology: 'factual',
  autoReasonCodes: ['metro2_violation'],
  metro2Violations: ['Missing DOFD'],
  fcraIssues: ['607b'],
  confidence: 0.9,
  analysisNotes: 'notes',
};

const summary: AIAnalysisSummary = {
  itemCount: 1,
  recommendedMethodology: 'method_of_verification',
  allReasonCodes: ['metro2_violation'],
  allMetro2Violations: ['Missing DOFD', 'Bad status'],
  allFcraIssues: ['607b'],
  averageConfidence: 0.9,
  analysisNotes: 'summary',
};

function baseInput(overrides: Partial<LetterGenerationBuilderInput> = {}): LetterGenerationBuilderInput {
  return {
    selectedClientId: 'client-1',
    negativeItems: [tradeline],
    selectedItems: ['neg-1'],
    personalInfoItems: [],
    selectedPersonalItems: [],
    inquiryItems: [],
    selectedInquiryItems: [],
    generationMethod: 'ai',
    selectedReasonCodes: ['verification_required'],
    effectiveAnalyses: [analysis],
    effectiveSummary: summary,
    selectedMethodology: 'factual',
    selectedBureaus: ['transunion', 'experian', 'equifax'],
    targetRecipient: 'bureau',
    selectedDisputeType: 'standard',
    disputeRound: 2,
    customReason: '',
    combineItemsPerBureau: true,
    selectedEvidenceIds: ['doc-1'],
    requestManualReview: true,
    getInstructionText: itemId => `Instruction for ${itemId}`,
    hasItemInstruction: itemId => itemId === 'neg-1',
    getItemReasonCode: itemId => (itemId === 'neg-1' ? 'wrong_balance' : null),
    itemAppearsOnBureau: (item, bureau) => {
      if (bureau === 'transunion') return item.on_transunion === true;
      if (bureau === 'experian') return item.on_experian === true;
      if (bureau === 'equifax') return item.on_equifax === true;
      return false;
    },
    ...overrides,
  };
}

describe('buildLetterGenerationPayload', () => {
  it('builds combined bureau requests only for bureaus where selected tradelines appear', () => {
    const plan = buildLetterGenerationPayload(baseInput());

    expect(plan.methodologyToUse).toBe('method_of_verification');
    expect(plan.reasonCodesToUse).toEqual(['metro2_violation']);
    expect(plan.requests).toHaveLength(2);
    expect(plan.requests.map(request => request.bureau)).toEqual(['transunion', 'experian']);
    expect(plan.requests[0].body).toMatchObject({
      clientId: 'client-1',
      bureau: 'transunion',
      combineItems: true,
      methodology: 'method_of_verification',
      reasonCodes: ['metro2_violation'],
      evidenceDocumentIds: ['doc-1'],
      requestManualReview: true,
    });
    // The server decides a combined letter's findings for this bureau's items; the wizard sends none.
    expect(plan.requests[0].body).not.toHaveProperty('metro2Violations');
    expect(plan.requests[0].items[0]).toMatchObject({
      id: 'neg-1',
      kind: 'tradeline',
      creditorName: 'Bank One',
      originalCreditor: 'Original Bank',
      accountNumber: '1234',
      itemType: 'collection',
      amount: 500,
      riskSeverity: 'high',
    });
  });

  it('adds deterministic reason codes for personal information and obsolete inquiries', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [],
      selectedItems: [],
      personalInfoItems: [personalItem],
      selectedPersonalItems: ['pi-1'],
      inquiryItems: [inquiry],
      selectedInquiryItems: ['inq-1'],
      selectedBureaus: ['experian', 'equifax'],
      effectiveSummary: { ...summary, allReasonCodes: [] },
    }));

    expect(plan.reasonCodesToUse).toEqual(['verification_required', 'inaccurate_reporting', 'obsolete']);
    expect(plan.requests.map(request => request.bureau)).toEqual(['experian', 'equifax']);
    expect(plan.requests[0].items[0]).toMatchObject({
      id: 'pi-1',
      kind: 'personal_info',
      itemType: 'personal_info_old_address',
      value: '123 Old St',
    });
    expect(plan.requests[1].items[0]).toMatchObject({
      id: 'inq-1',
      kind: 'inquiry',
      creditorName: 'Inquiry Bank',
      isPastFcraLimit: true,
    });
  });

  it('builds per-item direct-recipient requests with item bureau fallback and analysis-specific violations', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      combineItemsPerBureau: false,
      targetRecipient: 'creditor',
      customReason: 'custom direct reason',
    }));

    expect(plan.requests).toHaveLength(1);
    expect(plan.requests[0]).toMatchObject({
      combined: false,
      itemKind: 'tradeline',
      itemId: 'neg-1',
    });
    expect(plan.requests[0].body).toMatchObject({
      bureau: 'combined',
      targetRecipient: 'creditor',
      customReason: 'custom direct reason',
      disputeInstruction: 'custom direct reason',
      creditorName: 'Bank One',
      itemType: 'collection',
      amount: 500,
      metro2Violations: ['Missing DOFD'],
    });
  });

  it('does not send metro2Violations on a single bureau letter, since the server decides them', () => {
    const plan = buildLetterGenerationPayload(baseInput({ targetRecipient: 'bureau', combineItemsPerBureau: false }));
    expect(plan.requests.length).toBeGreaterThan(0);
    for (const request of plan.requests) expect(request.body.metro2Violations).toBeUndefined();
  });

  it('never sends one shared recipient address: the server resolves each creditor\'s own', () => {
    const recipientAddress: RecipientAddress = {
      normalizedName: 'Bank One', entityType: 'furnisher', street: '1 Main St', city: 'Albany', state: 'NY', zip: '12207',
    };
    const plan = buildLetterGenerationPayload(baseInput({ targetRecipient: 'creditor', combineItemsPerBureau: false, recipientAddress }));
    expect(plan.requests.every(request => !('recipientAddress' in request.body) || request.body.recipientAddress === undefined)).toBe(true);
  });

  it('uses template instructions and selected methodology for template generation', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      selectedMethodology: 'debt_validation',
      combineItemsPerBureau: false,
    }));

    expect(plan.reasonCodesToUse).toEqual(['wrong_balance']);
    expect(plan.methodologyToUse).toBe('debt_validation');
    expect(plan.requests[0].body).toMatchObject({
      reasonCodes: ['wrong_balance'],
      customReason: 'Instruction for neg-1',
      disputeInstruction: 'Instruction for neg-1',
      methodology: 'debt_validation',
      metro2Violations: undefined,
    });
  });

  it('sends no reason code in template mode until the staff member chooses one', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      combineItemsPerBureau: false,
      getItemReasonCode: () => null,
    }));

    expect(plan.reasonCodesToUse).toEqual([]);
    expect(plan.requests[0].body.reasonCodes).toEqual([]);
  });

  it('scopes template-mode reason codes to the items in each request', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      combineItemsPerBureau: true,
      personalInfoItems: [personalItem],
      selectedPersonalItems: ['pi-1'],
      inquiryItems: [inquiry],
      selectedInquiryItems: ['inq-1'],
    }));

    expect(plan.reasonCodesToUse).toEqual(['wrong_balance', 'verification_required', 'inaccurate_reporting', 'obsolete']);
    expect(plan.requests.map(request => [request.bureau, request.body.reasonCodes])).toEqual([
      ['transunion', ['wrong_balance']],
      ['experian', ['wrong_balance', 'verification_required', 'inaccurate_reporting']],
      ['equifax', ['obsolete', 'verification_required']],
    ]);
  });

  it('gives each tradeline its own analysis codes in AI mode', () => {
    const second: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Card Co' };
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [tradeline, second],
      selectedItems: ['neg-1', 'neg-2'],
      combineItemsPerBureau: false,
      selectedBureaus: ['experian'],
      effectiveAnalyses: [analysis, { ...analysis, itemId: 'neg-2', autoReasonCodes: ['not_mine'] }],
      effectiveSummary: { ...summary, allReasonCodes: ['metro2_violation', 'not_mine'] },
    }));

    expect(plan.requests.map(request => [request.itemId, request.body.reasonCodes])).toEqual([
      ['neg-1', ['metro2_violation']],
      ['neg-2', ['not_mine']],
    ]);
  });

  it('never spreads a summary-level high-risk code to a tradeline without its own analysis', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      combineItemsPerBureau: false,
      selectedBureaus: ['experian'],
      effectiveAnalyses: [],
      effectiveSummary: { ...summary, allReasonCodes: ['not_mine', 'metro2_violation'] },
    }));

    expect(plan.requests[0].body.reasonCodes).toEqual(['metro2_violation']);
  });

  it('splits high-risk items out of a combined letter into letters of their own', () => {
    const notMine: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Card Co' };
    const unauthorized: InquiryItem = { ...inquiry, id: 'inq-2', bureau: 'experian', is_past_fcra_limit: false };
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      negativeItems: [tradeline, notMine],
      selectedItems: ['neg-1', 'neg-2'],
      inquiryItems: [unauthorized],
      selectedInquiryItems: ['inq-2'],
      selectedBureaus: ['experian'],
      getItemReasonCode: itemId => (itemId === 'neg-2' ? 'not_mine' : 'wrong_balance'),
    }));

    expect(plan.requests.map(request => [request.combined, request.items.map(item => item.id), request.body.reasonCodes])).toEqual([
      [true, ['neg-1'], ['wrong_balance']],
      [false, ['neg-2'], ['not_mine']],
      [false, ['inq-2'], ['unauthorized_inquiry', 'verification_required']],
    ]);
    expect(plan.requests[0].body.combineItems).toBe(true);
    expect(plan.requests[1].body).not.toHaveProperty('combineItems');
  });

  it('leaves out excluded items so the ready ones still generate', () => {
    const notMine: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Card Co' };
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      negativeItems: [tradeline, notMine],
      selectedItems: ['neg-1', 'neg-2'],
      selectedBureaus: ['experian'],
      getItemReasonCode: itemId => (itemId === 'neg-2' ? 'not_mine' : 'wrong_balance'),
      excludedItemKeys: new Set(['tradeline:neg-2']),
    }));

    expect(plan.selectedDisputeItems.map(entry => entry.payload.id)).toEqual(['neg-1']);
    expect(plan.reasonCodesToUse).toEqual(['wrong_balance']);
    expect(plan.requests.map(request => request.items.map(item => item.id))).toEqual([['neg-1']]);
  });

  it('sends no client confirmation flag in any request body', () => {
    const plan = buildLetterGenerationPayload(baseInput({ generationMethod: 'template', getItemReasonCode: () => 'not_mine' }));
    for (const request of plan.requests) {
      expect(request.body).not.toHaveProperty('clientConfirmedOwnershipClaims');
    }
  });

  const draft = (extra: Partial<Record<'field' | 'reported' | 'accurate' | 'frivolousReason', string>> = {}) => ({
    field: 'payment status', reported: 'Late', accurate: 'Paid', frivolousReason: '', ...extra,
  });

  it('sends an item result and a different-item confirmation with their dispute ids, in AI mode too', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'ai', selectedBureaus: ['transunion'],
      staffFacts: { 'neg-1:transunion': { field: '', reported: '', accurate: '', frivolousReason: '', earlierResult: 'verified', differentItem: true } },
      historyQuestions: {
        'neg-1:transunion': {
          earlierResult: { disputes: [{ id: 'd1', sentDate: '2026-10-01' }] },
          differentItem: { disputes: [{ id: 'u1', sentDate: '2026-09-01' }, { id: 'u2', sentDate: '2026-09-15' }] },
        },
      },
    }));
    expect(plan.requests[0].body.staffFactsByItem).toEqual({
      'neg-1': {
        earlierResult: { disputeId: 'd1', result: 'verified' },
        differentItem: { disputeIds: ['u1', 'u2'] },
      },
    });
  });

  it('omits earlierResult and differentItem when no open question with dispute ids is present', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'ai', selectedBureaus: ['transunion'],
      staffFacts: { 'neg-1:transunion': { field: '', reported: '', accurate: '', frivolousReason: '', earlierResult: 'verified', differentItem: true } },
    }));
    expect(plan.requests[0].body.staffFactsByItem).toBeUndefined();
  });

  it('sends separate dispute ids per item and per bureau', () => {
    const second: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Bank Two', account_number: '5678' };
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      combineItemsPerBureau: true,
      negativeItems: [tradeline, second],
      selectedItems: ['neg-1', 'neg-2'],
      selectedBureaus: ['transunion', 'experian'],
      staffFacts: {
        'neg-1:transunion': { field: '', reported: '', accurate: '', frivolousReason: '', earlierResult: 'verified' },
        'neg-2:experian': { field: '', reported: '', accurate: '', frivolousReason: '', differentItem: true },
      },
      historyQuestions: {
        'neg-1:transunion': { earlierResult: { disputes: [{ id: 'd-tu', sentDate: '2026-10-01' }] } },
        'neg-2:experian': { differentItem: { disputes: [{ id: 'd-ex', sentDate: '2026-10-05' }] } },
      },
    }));

    const byBureau = Object.fromEntries(plan.requests.map(request => [request.bureau, request.body.staffFactsByItem]));
    expect(byBureau).toEqual({
      transunion: { 'neg-1': { earlierResult: { disputeId: 'd-tu', result: 'verified' } } },
      experian: { 'neg-2': { differentItem: { disputeIds: ['d-ex'] } } },
    });
  });

  it.each([true, false])('keys staff facts by item and bureau (combined: %s)', (combineItemsPerBureau) => {
    const second: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Bank Two', account_number: '5678' };
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      combineItemsPerBureau,
      negativeItems: [tradeline, second],
      selectedItems: ['neg-1', 'neg-2'],
      selectedBureaus: ['transunion', 'experian'],
      staffFacts: { 'neg-1:transunion': draft() },
    }));

    const sent = plan.requests.filter(request => request.body.staffFactsByItem);
    expect(sent).toHaveLength(1);
    expect(sent[0].bureau).toBe('transunion');
    expect(sent[0].body.staffFactsByItem).toEqual({ 'neg-1': { wrongField: { field: 'payment status', reported: 'Late', accurate: 'Paid' } } });
  });

  it('gives a high-risk item split into its own letter only its own facts', () => {
    const second: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Bank Two' };
    const plan = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      negativeItems: [tradeline, second],
      selectedItems: ['neg-1', 'neg-2'],
      selectedBureaus: ['transunion'],
      getItemReasonCode: itemId => (itemId === 'neg-2' ? 'not_mine' : 'wrong_balance'),
      staffFacts: { 'neg-1:transunion': draft() },
    }));

    const split = plan.requests.find(request => request.itemIds === undefined && request.itemId === 'neg-2');
    expect(split?.body.staffFactsByItem).toBeUndefined();
  });

  it('does not send a partial wrong field, and sends the frivolous reason in AI mode too', () => {
    const partial = buildLetterGenerationPayload(baseInput({
      generationMethod: 'template',
      staffFacts: { 'neg-1:transunion': draft({ reported: '', accurate: '' }) },
    }));
    expect(partial.requests.every(request => request.body.staffFactsByItem === undefined)).toBe(true);

    const ai = buildLetterGenerationPayload(baseInput({ staffFacts: { 'neg-1:transunion': draft({ frivolousReason: 'Too vague' }) } }));
    expect(ai.requests[0].body.staffFactsByItem).toEqual({ 'neg-1': { frivolousReason: 'Too vague' } });
  });

  it('returns no requests when no selected dispute items exist', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [],
      selectedItems: [],
      effectiveSummary: null,
    }));

    expect(plan.selectedDisputeItems).toEqual([]);
    expect(plan.requests).toEqual([]);
    expect(plan.methodologyToUse).toBe('factual');
  });
});

describe('buildLetterGenerationPayload from a round list', () => {
  const secondItem: NegativeItem = { ...tradeline, id: 'neg-2', creditor_name: 'Bank Two', on_transunion: true, on_experian: true };

  const roundOnly = { 'neg-1': ['transunion', 'experian'] };

  it('puts the dispute cycle id on every combined and single request body of round items', () => {
    const combined = buildLetterGenerationPayload(baseInput({ disputeCycleId: 'cycle-1', itemBureaus: roundOnly }));
    expect(combined.requests.length).toBeGreaterThan(0);
    for (const request of combined.requests) expect(request.body.disputeCycleId).toBe('cycle-1');

    const single = buildLetterGenerationPayload(baseInput({ disputeCycleId: 'cycle-1', itemBureaus: roundOnly, combineItemsPerBureau: false }));
    expect(single.requests.length).toBeGreaterThan(0);
    for (const request of single.requests) expect(request.body.disputeCycleId).toBe('cycle-1');
  });

  it('sends no cycle id without a round list', () => {
    const plan = buildLetterGenerationPayload(baseInput());
    for (const request of plan.requests) expect(request.body).not.toHaveProperty('disputeCycleId');
  });

  it('sends a round item only to the bureaus in its round entry', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [tradeline, secondItem],
      selectedItems: ['neg-1', 'neg-2'],
      itemBureaus: { 'neg-1': ['experian'], 'neg-2': ['transunion', 'experian'] },
      combineItemsPerBureau: false,
    }));
    expect(plan.requests.map(request => request.key).sort()).toEqual([
      'single-experian-neg-1',
      'single-experian-neg-2',
      'single-transunion-neg-2',
    ]);
  });

  it('still requires the item to appear on the bureau (a correction may have turned it off)', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [{ ...tradeline, on_experian: false }],
      itemBureaus: { 'neg-1': ['experian'] },
    }));
    expect(plan.requests).toEqual([]);
  });

  it('leaves items outside the round list on the normal bureau rule', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [tradeline, secondItem],
      selectedItems: ['neg-1', 'neg-2'],
      itemBureaus: { 'neg-1': ['experian'] },
      combineItemsPerBureau: false,
    }));
    expect(plan.requests.map(request => request.key).sort()).toEqual([
      'single-experian-neg-1',
      'single-experian-neg-2',
      'single-transunion-neg-2',
    ]);
  });
  it('sends items outside the round list in their own combined letters, without the cycle id', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [tradeline, secondItem],
      selectedItems: ['neg-1', 'neg-2'],
      personalInfoItems: [personalItem],
      selectedPersonalItems: ['pi-1'],
      itemBureaus: { 'neg-1': ['experian'] },
      disputeCycleId: 'cycle-1',
    }));
    const summary = plan.requests.map(request => ({ bureau: request.bureau, items: request.items.map(entry => entry.id), cycle: request.body.disputeCycleId ?? null }));
    expect(summary).toEqual(expect.arrayContaining([
      { bureau: 'experian', items: ['neg-1'], cycle: 'cycle-1' },
      { bureau: 'experian', items: ['neg-2', 'pi-1'], cycle: null },
      { bureau: 'transunion', items: ['neg-2'], cycle: null },
    ]));
    expect(summary).toHaveLength(3);
  });

  it('sends single letters for items outside the round list without the cycle id', () => {
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [tradeline, secondItem],
      selectedItems: ['neg-1', 'neg-2'],
      itemBureaus: { 'neg-1': ['experian'] },
      disputeCycleId: 'cycle-1',
      combineItemsPerBureau: false,
    }));
    const byKey = Object.fromEntries(plan.requests.map(request => [request.key, request.body.disputeCycleId ?? null]));
    expect(byKey).toEqual({
      'single-experian-neg-1': 'cycle-1',
      'single-transunion-neg-2': null,
      'single-experian-neg-2': null,
    });
  });
});

describe('a round list inquiry', () => {
  it('carries the cycle id on its letter', () => {
    const inquiry = { id: 'iq-1', creditorName: 'Lender', bureau: 'experian' } as never;
    const plan = buildLetterGenerationPayload(baseInput({
      negativeItems: [], selectedItems: [], inquiryItems: [inquiry], selectedInquiryItems: ['iq-1'],
      disputeCycleId: 'cycle-1', itemBureaus: { 'iq-1': ['experian'] }, selectedBureaus: ['experian'], combineItemsPerBureau: false,
    }));
    expect(plan.requests.map(request => request.body.disputeCycleId)).toEqual(['cycle-1']);
  });
});
