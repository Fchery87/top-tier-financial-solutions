import { buildLetterLintContextForDispute } from '../letter-lint-context';
import { lintLetterText } from '@/lib/letter-lint';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getLLMConfigMock = vi.hoisted(() => vi.fn());
const generateLetterDraftMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: generateLetterDraftMock,
}));

import { generateMultiItemDisputeLetter, generateUniqueDisputeLetter, getReasonDescriptions } from '@/lib/ai-letter-generator';
import { DISPUTE_REASON_CODES } from '@/lib/dispute-reason-codes';
import { buildDisputeLetterPrompt } from '@/lib/letter-rendering/build-dispute-letter-prompt';
import { buildMultiItemDisputeLetterPrompt } from '@/lib/letter-rendering/build-multi-item-dispute-letter-prompt';
import { lintGeneratedLetter } from '@/lib/letter-lint';
import { NON_BUREAU_REASON_DESCRIPTIONS } from '@/lib/letter-rendering/letter-prompt-data';
import { NON_BUREAU_METHODOLOGIES } from '@/lib/non-bureau-dispute';
import { substituteReportedInfo } from '@/lib/letter-rendering/non-bureau-letter';

const ADDRESS = { street: '500 Collector Way', city: 'Buffalo', state: 'NY', zip: '14201' };
const CLIENT = { fullName: 'Jane Sample', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' };
const ITEM = { creditorName: 'Acme Collections', itemType: 'collection', bureau: 'experian', accountNumber: '9876543210' };

function single(methodology: string, extra: Record<string, unknown> = {}) {
  return {
    disputeType: 'standard',
    round: 1,
    targetRecipient: 'collector' as const,
    clientData: CLIENT,
    itemData: ITEM,
    reasonCodes: ['verification_required'],
    methodology,
    recipientAddress: ADDRESS,
    ...extra,
  };
}

const BUREAU_ONLY = /reinvestigat|method of verification|623\(a\)\(8\)|611\(a\)\(7\)/i;

describe('non-bureau letters', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 });
  });

  describe.each(NON_BUREAU_METHODOLOGIES)('%s', (methodology) => {
    it('renders the street address in the single-item prompt, with its own strategy and no bureau demands', () => {
      const prompt = buildDisputeLetterPrompt({
        ...single(methodology),
        clientData: { name: 'Jane Sample' },
      });

      expect(prompt).toContain('500 Collector Way');
      expect(prompt).toContain('Buffalo, NY 14201');
      expect(prompt).not.toContain('Credit Dispute Department');
      const strategy = prompt.slice(prompt.lastIndexOf('ROUND STRATEGY'));
      expect(strategy).not.toMatch(BUREAU_ONLY);
      expect(prompt).not.toMatch(/include a request for the method of verification/i);
    });

    it('renders the street address in the multi-item prompt', () => {
      const prompt = buildMultiItemDisputeLetterPrompt({
        round: 1,
        targetRecipient: 'collector',
        clientData: { name: 'Jane Sample' },
        items: [ITEM, { ...ITEM, creditorName: 'Acme Collections' }],
        bureau: 'experian',
        reasonCodes: ['verification_required'],
        methodology,
        recipientAddress: ADDRESS,
      });

      expect(prompt).toContain('500 Collector Way');
      expect(prompt).toContain('Buffalo, NY 14201');
      expect(prompt.slice(prompt.lastIndexOf('ROUND STRATEGY'))).not.toMatch(BUREAU_ONLY);
      expect(prompt).not.toMatch(/request the method of verification/i);
    });

    it('prints the street address in the single-item fallback and passes lint', async () => {
      const result = await generateUniqueDisputeLetter(single(methodology));

      expect(result.source).toBe('template_fallback');
      expect(result.letter).toContain('500 Collector Way');
      expect(result.letter).toContain('Buffalo, NY 14201');
      expect(result.letter).not.toContain('Credit Dispute Department');
      expect(result.letter).not.toMatch(BUREAU_ONLY);
      expect(lintGeneratedLetter(result.letter, {
        reasonCodes: ['verification_required'],
        items: [ITEM],
        identityTheftFlag: false,
      }).blocked).toBe(false);
    });

    it('prints the street address in the multi-item fallback and passes lint', async () => {
      const items = [ITEM, { ...ITEM, accountNumber: '1111222233' }];
      const result = await generateMultiItemDisputeLetter({
        disputeType: 'standard',
        round: 1,
        targetRecipient: 'collector',
        clientData: CLIENT,
        items,
        bureau: 'experian',
        reasonCodes: ['verification_required'],
        methodology,
        recipientAddress: ADDRESS,
      });

      expect(result.letter).toContain('500 Collector Way');
      expect(result.letter).not.toContain('Credit Dispute Department');
      expect(result.letter).not.toMatch(BUREAU_ONLY);
      expect(lintGeneratedLetter(result.letter, {
        reasonCodes: ['verification_required'],
        items,
        identityTheftFlag: false,
      }).blocked).toBe(false);
    });
  });

  it('gives each methodology its own deterministic strategy and ignores a library bureau context', () => {
    const library = {
      chosen: {
        id: 'lib', methodology: 'factual', targetRecipient: 'bureau', round: 2, itemTypes: [], bureau: null, reasonCodes: [],
        promptContext: 'Request the method of verification from the bureau.', legalCitations: ['FCRA 611'],
        effectivenessRating: null, timesUsed: 0, lastUsedAt: null,
      },
      score: 1, rationale: [], runnersUp: [],
    };
    const prompts = NON_BUREAU_METHODOLOGIES.map(methodology => buildDisputeLetterPrompt({
      ...single(methodology), clientData: { name: 'Jane Sample' }, librarySelection: library,
    }));

    expect(new Set(prompts.map(prompt => prompt.slice(prompt.lastIndexOf('ROUND STRATEGY')))).size).toBe(NON_BUREAU_METHODOLOGIES.length);
    for (const prompt of prompts) expect(prompt).not.toContain('Request the method of verification from the bureau');
  });

  it('keeps the notice date and the 30-day warning out of the debt validation prompt and letter', async () => {
    const old = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    // The generator takes no notice date; one handed to it anyway must reach neither the provider nor the letter.
    const params = { ...single('debt_validation'), dunningNoticeDate: old };
    const prompt = buildDisputeLetterPrompt({ ...params, clientData: { name: 'Jane Sample' } });
    const { letter } = await generateUniqueDisputeLetter(params);

    for (const text of [prompt, letter]) {
      expect(text).toContain('1692g');
      expect(text).not.toContain(old);
      expect(text).not.toMatch(/(?:30|thirty)[\s-]*days? (?:have|has) passed|within (?:the )?(?:30|thirty)[\s-]*day|INFORMATIONAL NOTICE/i);
    }
  });

  const debtLetter = { nonBureau: true, debtValidation: true };

  it.each([
    'I am sending this request within the 30-day validation period.',
    'I dispute this debt within thirty days of receiving your notice.',
    'More than 30 days have passed since the recorded collection notice date.',
    'This request is timely under 15 U.S.C. § 1692g.',
    'The validation period has not expired.',
    'The dispute period remains open.',
    'I received your notice on March 3, 2026.',
    'I received your collection letter on 3/3/2026.',
  ])('blocks a debt validation letter that says where the window stands: %s', (sentence) => {
    expect(lintLetterText(sentence, debtLetter).map(finding => finding.code)).toEqual(['validation_window_claim']);
    expect(lintLetterText(sentence, { nonBureau: true })).toEqual([]);
    expect(lintLetterText(sentence, {})).toEqual([]);
  });

  it.each([
    'I was never more than 30 days past due on this account.',
    'Please reply within 30 days of receiving this notice.',
    'Please reply in writing within 30 days.',
    'The account was 30 days late once, in March.',
  ])('lets a debt validation letter say: %s', (sentence) => {
    expect(lintLetterText(sentence, debtLetter)).toEqual([]);
  });

  it('keeps the reason code out of a goodwill letter, which claims no inaccuracy', async () => {
    const params = { ...single('goodwill'), reasonCodes: ['never_late'] };
    const prompt = buildDisputeLetterPrompt({ ...params, clientData: { name: 'Jane Sample' } });
    const { letter } = await generateUniqueDisputeLetter(params);

    expect(letter).not.toMatch(/inaccurate|Reason for this request/i);
    expect(prompt).not.toMatch(/why it is inaccurate|factual credit dispute|Reason Description/i);
  });

  it('keeps bureau letters on the bureau strategy', () => {
    const prompt = buildDisputeLetterPrompt({
      ...single('debt_validation'), targetRecipient: 'bureau', round: 2, clientData: { name: 'Jane Sample' },
    });
    expect(prompt).toContain('method-of-verification follow-up');
  });
});

describe('personal-information letter item', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 });
  });

  const personal = {
    creditorName: 'Personal Information',
    itemType: 'personal_info_address',
    bureau: 'experian',
    disputedValue: '742 Evergreen Terrace',
  };
  const personalParams = {
    disputeType: 'standard', round: 1, targetRecipient: 'bureau' as const, clientData: CLIENT, itemData: personal, reasonCodes: ['verification_required'],
  };
  const AI_BODY = (token: string) => [
    'Re: Dispute of personal information',
    '',
    'To Whom It May Concern:',
    '',
    `Your file lists the following information that I am disputing: ${token}.`,
    '',
    'Please correct it if it is inaccurate.',
    '',
    'Sincerely,',
    'Jane Sample',
  ].join('\n');

  it('keeps the value out of the prompt: it carries an opaque placeholder', () => {
    const prompt = buildDisputeLetterPrompt({
      round: 1, targetRecipient: 'bureau', clientData: { name: 'Jane Sample' }, itemData: personal, reasonCodes: ['verification_required'],
    });
    expect(prompt).toContain('Reported information: [[REPORTED_INFO_1]]');
    expect(prompt).not.toContain('742 Evergreen Terrace');
    expect(prompt).not.toContain('Account Number');
    expect(prompt).not.toContain('****');

    const multi = buildMultiItemDisputeLetterPrompt({
      round: 1, targetRecipient: 'bureau', clientData: { name: 'Jane Sample' }, items: [ITEM, personal], bureau: 'experian', reasonCodes: ['verification_required'],
    });
    expect(multi).toContain('Reported information: [[REPORTED_INFO_2]]');
    expect(multi).not.toContain('742 Evergreen Terrace');
  });

  it('puts the real value back after generation, before the letter is returned', async () => {
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
    generateLetterDraftMock.mockResolvedValue(AI_BODY('[[REPORTED_INFO_1]]'));

    const result = await generateUniqueDisputeLetter(personalParams);

    expect(result.source).toBe('ai');
    expect(result.letter).toContain('742 Evergreen Terrace');
    expect(result.letter).not.toContain('[[REPORTED_INFO');
    expect(generateLetterDraftMock.mock.calls.every(call => !String(call[0].prompt).includes('742 Evergreen Terrace'))).toBe(true);
  });

  it('retries once and then falls back to the template when the model drops the placeholder', async () => {
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
    generateLetterDraftMock.mockResolvedValue(AI_BODY('the address on file'));

    const result = await generateUniqueDisputeLetter(personalParams);

    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    expect(String(generateLetterDraftMock.mock.calls[1][0].prompt)).not.toContain('742 Evergreen Terrace');
    expect(result).toMatchObject({ source: 'template_fallback', failureReason: 'lint_failed' });
    expect(result.letter).toContain('Reported information: 742 Evergreen Terrace');
  });

  it('never sends a reported value back to the provider in retry feedback', async () => {
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
    // The first draft is substituted and then fails lint on an account number the source data does not have, and the
    // lint message quotes letter text that contains the reported value as the creditor line.
    generateLetterDraftMock.mockResolvedValue(`${AI_BODY('[[REPORTED_INFO_1]]')}\nCreditor Name: 742 Evergreen Terrace`);

    const result = await generateUniqueDisputeLetter(personalParams);

    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    for (const call of generateLetterDraftMock.mock.calls) expect(String(call[0].prompt).toLowerCase()).not.toContain('742 evergreen terrace');
    expect(String(generateLetterDraftMock.mock.calls[1][0].prompt)).toContain('[[REPORTED_INFO_1]]');
    expect(result.source).toBe('template_fallback');
  });

  it('writes a value that looks like a placeholder out literally, never expanding it into another slot', () => {
    const letter = substituteReportedInfo('A [[REPORTED_INFO_1]] and B [[REPORTED_INFO_2]]', ['see [[REPORTED_INFO_2]]', 'second']);
    expect(letter).toBe('A see [[REPORTED_INFO_2]] and B second');
    expect(() => substituteReportedInfo('only [[REPORTED_INFO_1]]', ['x', 'y'])).toThrow();
    expect(() => substituteReportedInfo('[[REPORTED_INFO_1]] [[REPORTED_INFO_1]]', ['x'])).toThrow();
    expect(() => substituteReportedInfo('[[REPORTED_INFO_1]] [[REPORTED_INFO_3]]', ['x'])).toThrow();
  });

  it('falls back for a multi-item letter that alters the placeholder', async () => {
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
    generateLetterDraftMock.mockResolvedValue(AI_BODY('[[REPORTED_INFO_9]]'));

    const result = await generateMultiItemDisputeLetter({
      disputeType: 'standard', round: 1, targetRecipient: 'bureau', clientData: CLIENT, items: [personal], bureau: 'experian', reasonCodes: ['verification_required'],
    });

    expect(result.source).toBe('template_fallback');
    expect(result.letter).toContain('Reported information: 742 Evergreen Terrace');
    expect(result.letter).not.toContain('****');
  });

  it('renders the value directly in the fallback templates', async () => {
    const single = await generateUniqueDisputeLetter(personalParams);
    expect(single.letter).toContain('Reported information: 742 Evergreen Terrace');
    expect(single.letter).not.toContain('Account Number');
  });
});

describe('ADR 0004: no bureau language anywhere in a non-bureau prompt', () => {
  const FORBIDDEN = [/reinvestigat/i, /method of verification/i, /investigation/i, /unverifiable/i, /Bureau:/, /1681i/, /623\(a\)\(8\)/];
  const cases: Array<[string, Record<string, unknown>]> = [
    ...NON_BUREAU_METHODOLOGIES.map((methodology): [string, Record<string, unknown>] => [methodology, { methodology }]),
    ['direct_dispute with a bureau methodology', { methodology: 'factual', disputeType: 'direct_dispute' }],
    ['no methodology at all', { methodology: undefined }],
  ];

  it.each(cases)('single and multi prompts for %s carry none of the bureau demands', (_label, extra) => {
    const single = buildDisputeLetterPrompt({ ...single_(extra), clientData: { name: 'Jane Sample' }, metro2Violations: ['Bad field'] });
    const multi = buildMultiItemDisputeLetterPrompt({
      round: 1, targetRecipient: 'collector', clientData: { name: 'Jane Sample' }, items: [ITEM], bureau: 'experian',
      reasonCodes: ['verification_required'], recipientAddress: ADDRESS, metro2Violations: ['Bad field'], ...(extra as { methodology?: string }),
    });
    for (const prompt of [single, multi]) {
      for (const pattern of FORBIDDEN) expect(prompt).not.toMatch(pattern);
    }
  });

  it('gives a recipient-addressed letter the courtesy strategy when the methodology is a bureau one', async () => {
    const result = await generateUniqueDisputeLetter(single('factual', { disputeType: 'direct_dispute' }));
    expect(result.letter).toContain('Courtesy Request');
    expect(result.letter).not.toMatch(BUREAU_ONLY);
  });
});

function single_(extra: Record<string, unknown>) {
  return single('x', extra);
}

describe('recipient-safe reasons on non-bureau letters', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 });
  });
  const FORBIDDEN_TERMS = [/reinvestigat/i, /method of verification/i, /investigation/i, /unverifiable/i, /Bureau:/, /1681i/, /623\(a\)\(8\)/];

  it('states a factual reason from the reason code in the single-item fallback, with no customReason', async () => {
    const result = await generateUniqueDisputeLetter(single('direct_dispute', { reasonCodes: ['wrong_balance'] }));
    expect(result.source).toBe('template_fallback');
    expect(result.letter).toContain('The reported balance and/or payment amounts are incorrect');
    for (const pattern of FORBIDDEN_TERMS) expect(result.letter).not.toMatch(pattern);
  });

  it('states a factual reason from the reason code in the multi-item fallback', async () => {
    const result = await generateMultiItemDisputeLetter({
      disputeType: 'standard', round: 1, targetRecipient: 'collector', clientData: CLIENT, items: [ITEM], bureau: 'experian',
      reasonCodes: ['wrong_balance'], methodology: 'direct_dispute', recipientAddress: ADDRESS,
    });
    expect(result.letter).toContain('The reported balance and/or payment amounts are incorrect');
    for (const pattern of FORBIDDEN_TERMS) expect(result.letter).not.toMatch(pattern);
  });

  it('puts the reason in both non-bureau prompts', () => {
    const prompt = buildDisputeLetterPrompt({ ...single('direct_dispute', { reasonCodes: ['wrong_balance'] }), clientData: { name: 'Jane Sample' } });
    const multi = buildMultiItemDisputeLetterPrompt({
      round: 1, targetRecipient: 'collector', clientData: { name: 'Jane Sample' }, items: [ITEM], bureau: 'experian',
      reasonCodes: ['wrong_balance'], methodology: 'direct_dispute', recipientAddress: ADDRESS,
    });
    for (const text of [prompt, multi]) expect(text).toContain('The reported balance and/or payment amounts are incorrect');
  });

  it('keeps every non-bureau reason description free of bureau demands, in prompts and letters', async () => {
    const codes = Object.keys(NON_BUREAU_REASON_DESCRIPTIONS);
    expect(codes.length).toBeGreaterThan(5);
    const prompt = buildDisputeLetterPrompt({ ...single('direct_dispute', { reasonCodes: codes }), clientData: { name: 'Jane Sample' } });
    const letter = (await generateUniqueDisputeLetter(single('direct_dispute', { reasonCodes: codes }))).letter;
    for (const text of [prompt, letter]) for (const pattern of FORBIDDEN_TERMS) expect(text).not.toMatch(pattern);
  });

  it('leaves a bureau-only code (such as a reinvestigation request) out of a non-bureau letter', async () => {
    const result = await generateUniqueDisputeLetter(single('direct_dispute', { reasonCodes: ['verification_required'] }));
    expect(result.letter).not.toMatch(/reinvestigat/i);
  });
});

describe('retry feedback carries no letter text', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
  });
  const body = (token: string, extra = '') => [
    'Re: Dispute of personal information', '', 'To Whom It May Concern:', '',
    `Your file lists the following information that I am disputing: ${token}.`, '', 'Please correct it if it is inaccurate.', '',
    'Sincerely,', 'Jane Sample', extra,
  ].join('\n');
  const personal = (value: string) => ({ creditorName: 'Personal Information', itemType: 'personal_info_address', bureau: 'experian', disputedValue: value });
  const params = (value: string) => ({
    disputeType: 'standard', round: 1, targetRecipient: 'bureau' as const, clientData: CLIENT, itemData: personal(value), reasonCodes: ['verification_required'],
  });

  it('does not leak the first line of a multi-line value that lint quotes on its own', async () => {
    generateLetterDraftMock.mockResolvedValue(body('[[REPORTED_INFO_1]]', 'Creditor Name: 742 Evergreen Terrace'));

    await generateUniqueDisputeLetter(params('742 Evergreen Terrace\nAlbany, NY 12207'));

    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    const retry = String(generateLetterDraftMock.mock.calls[1][0].prompt).toLowerCase();
    expect(retry).toContain('lint feedback');
    expect(retry).not.toContain('742 evergreen');
    expect(retry).not.toContain('albany');
  });

  it('does not leak a value whose lower-cased form differs from a case-insensitive match (dotted capital I)', async () => {
    generateLetterDraftMock.mockResolvedValue(body('[[REPORTED_INFO_1]]', 'Creditor Name: İstanbul Street 5'));

    await generateUniqueDisputeLetter(params('İstanbul Street 5'));

    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    const retry = String(generateLetterDraftMock.mock.calls[1][0].prompt).toLowerCase();
    expect(retry).not.toContain('stanbul');
  });

  it('names the lint finding by a static description, never by quoting the letter', async () => {
    generateLetterDraftMock.mockResolvedValue(body('[[REPORTED_INFO_1]]', 'Creditor Name: Totally Other Bank'));

    await generateUniqueDisputeLetter(params('742 Evergreen Terrace'));

    const retry = String(generateLetterDraftMock.mock.calls[1][0].prompt);
    expect(retry).not.toMatch(/totally other bank/i);
    expect(retry).toMatch(/creditor/i);
  });

  it('sends value-free feedback from the multi-item entry point too', async () => {
    generateLetterDraftMock.mockResolvedValue(body('[[REPORTED_INFO_1]]', 'Creditor Name: 742 Evergreen Terrace'));

    await generateMultiItemDisputeLetter({
      disputeType: 'standard', round: 1, targetRecipient: 'bureau', clientData: CLIENT, items: [personal('742 Evergreen Terrace\nAlbany, NY 12207')], bureau: 'experian', reasonCodes: ['verification_required'],
    });

    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    expect(String(generateLetterDraftMock.mock.calls[1][0].prompt).toLowerCase()).not.toContain('742 evergreen');
  });
});

describe('placeholders are checked after the letter is rendered', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'key', maxTokens: 1000 });
  });
  const enclosures = [{ documentType: 'id_document', documentName: 'Driver license' }];
  const personal = { creditorName: 'Personal Information', itemType: 'personal_info_address', bureau: 'experian', disputedValue: '742 Evergreen Terrace' };
  const draft = (inBody: boolean, inEnclosures: boolean) => [
    'Re: Dispute of personal information', '', 'To Whom It May Concern:', '',
    inBody ? 'Your file lists the following information that I am disputing: [[REPORTED_INFO_1]].' : 'Your file lists information that I am disputing.', '',
    'Please correct it if it is inaccurate.', '', 'Sincerely,', 'Jane Sample',
    ...(inEnclosures ? ['', 'Enclosures:', '- [[REPORTED_INFO_1]]'] : []),
  ].join('\n');
  const params = {
    disputeType: 'standard', round: 1, targetRecipient: 'bureau' as const, clientData: CLIENT, itemData: personal, reasonCodes: ['verification_required'], enclosures,
  };

  it('does not count a placeholder that only appears in the Enclosures section the renderer replaces', async () => {
    generateLetterDraftMock.mockResolvedValue(draft(true, true));

    const result = await generateUniqueDisputeLetter(params);

    expect(result.source).toBe('ai');
    expect(result.letter.split('742 Evergreen Terrace')).toHaveLength(2);
    expect(result.letter).not.toContain('[[REPORTED_INFO');
  });

  it('does not accept a draft whose only placeholder is in the replaced Enclosures section', async () => {
    generateLetterDraftMock.mockResolvedValue(draft(false, true));

    const result = await generateUniqueDisputeLetter(params);

    expect(generateLetterDraftMock).toHaveBeenCalledTimes(2);
    expect(result.source).toBe('template_fallback');
    expect(result.letter).toContain('742 Evergreen Terrace');
  });

  it('applies the same order on the multi-item path', async () => {
    generateLetterDraftMock.mockResolvedValue(draft(true, true));

    const result = await generateMultiItemDisputeLetter({
      disputeType: 'standard', round: 1, targetRecipient: 'bureau', clientData: CLIENT, items: [personal], bureau: 'experian', reasonCodes: ['verification_required'], enclosures,
    });

    expect(result.source).toBe('ai');
    expect(result.letter.split('742 Evergreen Terrace')).toHaveLength(2);
  });
  it('ignores placeholder-looking text in an enclosure name, without a fallback or an injected value', async () => {
    const trap = [{ documentType: 'other', documentName: '[[REPORTED_INFO_1]] and [[REPORTED_INFO_7]] scan.pdf' }];
    generateLetterDraftMock.mockResolvedValue(draft(true, false));

    const result = await generateUniqueDisputeLetter({ ...params, enclosures: trap });

    expect(result.source).toBe('ai');
    // The value is written once, in the body only; the file name stays as the uploaded name.
    expect(result.letter.split('742 Evergreen Terrace')).toHaveLength(2);
    expect(result.letter).toContain('- [[REPORTED_INFO_1]] and [[REPORTED_INFO_7]] scan.pdf');
  });

  it('does not let a draft token be satisfied by the same text in an enclosure name', async () => {
    const trap = [{ documentType: 'other', documentName: '[[REPORTED_INFO_1]] scan.pdf' }];
    generateLetterDraftMock.mockResolvedValue(draft(false, false));

    const result = await generateUniqueDisputeLetter({ ...params, enclosures: trap });

    expect(result.source).toBe('template_fallback');
  });
});

describe('staff notes and reported personal information', () => {
  const NOTE = 'I have never lived at 42 Former Street.';
  const personalItem = { creditorName: 'Personal Information', itemType: 'address', bureau: 'experian', disputedValue: '42 Former Street' };
  const bureau = { disputeType: 'standard', round: 1, targetRecipient: 'bureau' as const, clientData: CLIENT, bureau: 'experian', reasonCodes: ['verification_required'], customReason: NOTE };

  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 });
    generateLetterDraftMock.mockRejectedValue(new Error('provider down'));
  });

  const prompts = () => generateLetterDraftMock.mock.calls.map(([input]) => input.prompt as string);

  it('keeps staff notes out of a single personal-info prompt', async () => {
    const result = await generateUniqueDisputeLetter({ ...bureau, itemData: personalItem });

    expect(prompts().length).toBeGreaterThan(0);
    for (const prompt of prompts()) expect(prompt).not.toContain('42 Former Street');
    // The code-written fallback never reaches a provider, so it keeps the note.
    expect(result.letter).toContain(NOTE);
  });

  it('keeps staff notes out of a combined prompt that includes a personal-info item', async () => {
    await generateMultiItemDisputeLetter({ ...bureau, items: [ITEM, personalItem] });

    expect(prompts().length).toBeGreaterThan(0);
    for (const prompt of prompts()) expect(prompt).not.toContain('42 Former Street');
  });

  it('still sends staff notes when no personal-info item is covered', async () => {
    await generateUniqueDisputeLetter({ ...bureau, itemData: ITEM });

    expect(prompts()[0]).toContain(NOTE);
  });
});

describe('unknown reason codes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 });
    generateLetterDraftMock.mockRejectedValue(new Error('provider down'));
  });

  const reasonCodes = ['verification_required', 'I lived at 42 Former Street', 'constructor'];
  const base = { disputeType: 'standard', round: 1, clientData: CLIENT, bureau: 'experian', reasonCodes };

  it.each(['bureau', 'collector'] as const)('are left out of single and combined %s prompts', async (targetRecipient) => {
    const recipient = { targetRecipient, ...(targetRecipient === 'collector' ? { methodology: 'debt_validation', recipientAddress: ADDRESS } : {}) };

    await generateUniqueDisputeLetter({ ...base, ...recipient, itemData: ITEM });
    await generateMultiItemDisputeLetter({ ...base, ...recipient, items: [ITEM, ITEM] });

    const prompts = generateLetterDraftMock.mock.calls.map(([input]) => input.prompt as string);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    for (const prompt of prompts) {
      expect(prompt).not.toContain('42 Former Street');
      expect(prompt).not.toContain('native code');
    }
  });
});

describe('reason code descriptions in templates', () => {
  it('leaves an unknown code out instead of printing it', () => {
    expect(getReasonDescriptions(['not_mine', 'please print this'])).toBe(getReasonDescriptions(['not_mine']));
    expect(getReasonDescriptions(['made_up'])).toBe('');
  });

  it('has a description for every code staff can choose', () => {
    for (const { code } of DISPUTE_REASON_CODES) expect(getReasonDescriptions([code]), code).not.toBe('');
  });
});

describe('a saved letter is judged by its own strategy', () => {
  it.each([
    [{ methodology: 'debt_validation' }, true],
    [{ disputeType: 'debt_validation' }, true],
    [{ methodology: 'goodwill' }, false],
  ])('%o', (strategy, blocked) => {
    const context = buildLetterLintContextForDispute({ reasonCodes: [], escalationPath: 'collector', ...strategy });
    expect(lintGeneratedLetter('The validation period has not expired.', context).blocked).toBe(blocked);
  });
});
