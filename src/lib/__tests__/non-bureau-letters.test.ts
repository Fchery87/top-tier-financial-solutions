import { beforeEach, describe, expect, it, vi } from 'vitest';

const getLLMConfigMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));

import { generateMultiItemDisputeLetter, generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { buildDisputeLetterPrompt } from '@/lib/letter-rendering/build-dispute-letter-prompt';
import { buildMultiItemDisputeLetterPrompt } from '@/lib/letter-rendering/build-multi-item-dispute-letter-prompt';
import { lintGeneratedLetter } from '@/lib/letter-lint';
import { NON_BUREAU_METHODOLOGIES } from '@/lib/non-bureau-dispute';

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

  it('cites FDCPA 1692g and the elapsed 30-day window in the debt validation letter', async () => {
    const old = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const prompt = buildDisputeLetterPrompt({ ...single('debt_validation', { dunningNoticeDate: old }), clientData: { name: 'Jane Sample' } });
    expect(prompt).toContain('1692g');
    expect(prompt).toContain('30-day FDCPA validation window has elapsed');

    const result = await generateUniqueDisputeLetter(single('debt_validation', { dunningNoticeDate: old }));
    expect(result.letter).toContain('1692g');
    expect(result.letter).toContain('30-day FDCPA validation window has elapsed');

    const recent = await generateUniqueDisputeLetter(single('debt_validation', { dunningNoticeDate: new Date().toISOString() }));
    expect(recent.letter).not.toContain('has elapsed');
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

  it('renders the disputed value as reported information, never as an account number', async () => {
    const prompt = buildDisputeLetterPrompt({
      round: 1, targetRecipient: 'bureau', clientData: { name: 'Jane Sample' }, itemData: personal, reasonCodes: ['verification_required'],
    });
    expect(prompt).toContain('Reported information: 742 Evergreen Terrace');
    expect(prompt).not.toContain('Account Number');
    expect(prompt).not.toContain('****');

    const result = await generateUniqueDisputeLetter({
      disputeType: 'standard', round: 1, targetRecipient: 'bureau', clientData: CLIENT, itemData: personal, reasonCodes: ['verification_required'],
    });
    expect(result.letter).toContain('Reported information: 742 Evergreen Terrace');
    expect(result.letter).not.toContain('Account Number');
    expect(result.letter).not.toContain('****');
  });

  it('renders it in the multi-item prompt and fallback', async () => {
    const prompt = buildMultiItemDisputeLetterPrompt({
      round: 1, targetRecipient: 'bureau', clientData: { name: 'Jane Sample' }, items: [personal], bureau: 'experian', reasonCodes: ['verification_required'],
    });
    expect(prompt).toContain('Reported information: 742 Evergreen Terrace');
    expect(prompt).not.toContain('****');

    const result = await generateMultiItemDisputeLetter({
      disputeType: 'standard', round: 1, targetRecipient: 'bureau', clientData: CLIENT, items: [personal], bureau: 'experian', reasonCodes: ['verification_required'],
    });
    expect(result.letter).toContain('Reported information: 742 Evergreen Terrace');
    expect(result.letter).not.toContain('****');
  });
});
