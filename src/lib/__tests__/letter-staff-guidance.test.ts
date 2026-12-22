import { beforeEach, describe, expect, it, vi } from 'vitest';

const generateLetterDraftMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: vi.fn(async () => ({ provider: 'custom', model: 'm', apiKey: 'test-key', maxTokens: 1000 })) }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: generateLetterDraftMock,
}));
vi.mock('@/db/client', () => ({ db: {} }));

import { generateMultiItemDisputeLetter, generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { DISPUTE_REASON_CODES, WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';
import { buildEscalationPlan } from '@/lib/dispute-automation';
import { lintGeneratedLetter } from '@/lib/letter-lint';
import { buildLetterLintContextForDispute } from '@/lib/letter-lint-context';

const PRESETS = [...WIZARD_REASON_PRESETS.filter(preset => preset.code !== 'custom'), ...DISPUTE_REASON_CODES];
const RECIPIENTS = ['bureau', 'creditor', 'collector'] as const;
const METHODOLOGIES = ['factual', 'metro2_compliance', 'consumer_law', 'method_of_verification', 'debt_validation', 'goodwill', 'direct_dispute', 'pay_for_delete', 'cease_desist'];
const BUREAU_DEMAND = /\b(?:611|623)\b|reinvestigat|reasonable investigation|method of verification|documented verification/i;

const client = { fullName: 'Jane Client', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' };
const item = (creditorName: string, instruction?: string) => ({ creditorName, itemType: 'collection', bureau: 'experian', instruction });

type Recipient = (typeof RECIPIENTS)[number];
interface Options { recipient: Recipient; methodology: string; reasonCode: string; typed?: string; instruction?: string; templateOnly?: boolean }

const single = (o: Options) => generateUniqueDisputeLetter({
  disputeType: 'standard', round: 1, targetRecipient: o.recipient, methodology: o.methodology, clientData: client,
  itemData: item('Alpha Lending'), reasonCodes: [o.reasonCode], customReason: o.typed, templateOnly: o.templateOnly ?? true,
});
const combined = (o: Options) => generateMultiItemDisputeLetter({
  disputeType: 'standard', round: 1, targetRecipient: o.recipient, methodology: o.methodology, clientData: client, bureau: 'experian',
  items: [item('Alpha Lending', o.instruction), item('Beta Bank', o.instruction)],
  reasonCodes: [o.reasonCode], customReason: o.typed, templateOnly: o.templateOnly ?? true,
});

beforeEach(() => {
  vi.clearAllMocks();
  generateLetterDraftMock.mockRejectedValue(new Error('no provider in tests'));
});

describe.each([['single', single], ['combined', combined]] as const)('%s template letters with preset descriptions sent as staff text', (_shape, generate) => {
  it.each(RECIPIENTS)('print no staff warning, preset text or bureau demand to a %s', async (recipient) => {
    const problems: string[] = [];
    for (const methodology of METHODOLOGIES) {
      for (const preset of PRESETS) {
        const { letter } = await generate({ recipient, methodology, reasonCode: preset.code, typed: preset.description, instruction: preset.description });
        const at = `${methodology}/${preset.code}`;
        if (/warning\s*:|client confirms|police report or FTC/i.test(letter)) problems.push(`${at}: staff warning`);
        if (/Additional Information|^Details:/m.test(letter)) problems.push(`${at}: preset text printed`);
        if (recipient !== 'bureau' && BUREAU_DEMAND.test(letter)) problems.push(`${at}: bureau demand`);
      }
    }
    expect(problems.slice(0, 5)).toEqual([]);
  });
});

describe('text staff typed', () => {
  const DEMANDS = [
    'Demanding a reasonable investigation of this account.',
    'You are required to verify it under FCRA Section 611.',
    'I dispute this under section 623 of the act.',
    'Please reinvestigate and tell me the method of verification.',
    'You must delete this entry.',
  ];

  it.each(['creditor', 'collector'] as const)('is refused in a %s letter when it makes a bureau demand, even in a courtesy request', async (recipient) => {
    for (const typed of DEMANDS) {
      const options = { recipient, methodology: 'direct_dispute', reasonCode: 'inaccurate_reporting' };
      const refused = { findingCodes: ['bureau_demand_to_non_bureau'] };
      await expect(single({ ...options, typed }), typed).rejects.toMatchObject(refused);
      await expect(combined({ ...options, typed }), typed).rejects.toMatchObject(refused);
      await expect(combined({ ...options, instruction: typed }), typed).rejects.toMatchObject(refused);
      await expect(single({ ...options, typed, templateOnly: false }), typed).rejects.toMatchObject(refused);
    }
    expect(generateLetterDraftMock).not.toHaveBeenCalled();
  });

  it('is refused when it carries a staff warning, in a letter to anyone', async () => {
    const typed = 'Balance is wrong. WARNING: confirm with the client first.';
    for (const recipient of RECIPIENTS) {
      await expect(single({ recipient, methodology: 'factual', reasonCode: 'wrong_balance', typed })).rejects.toMatchObject({ findingCodes: ['staff_warning'] });
      await expect(combined({ recipient, methodology: 'factual', reasonCode: 'wrong_balance', instruction: typed })).rejects.toMatchObject({ findingCodes: ['staff_warning'] });
    }
  });

  it('is printed when it is ordinary', async () => {
    const typed = 'The balance was paid on March 3.';
    const { letter } = await single({ recipient: 'collector', methodology: 'debt_validation', reasonCode: 'wrong_balance', typed });
    expect(letter).toContain(typed);
    const bureau = await single({ recipient: 'bureau', methodology: 'factual', reasonCode: 'wrong_balance', typed: 'Please reinvestigate the March payment.' });
    expect(bureau.letter).toContain('Please reinvestigate the March payment.');
  });

  it('never reaches the AI prompt when it is a preset description', async () => {
    for (const preset of PRESETS) {
      await single({ recipient: 'bureau', methodology: 'factual', reasonCode: preset.code, typed: preset.description, templateOnly: false });
    }
    const prompts = generateLetterDraftMock.mock.calls.map(call => JSON.stringify(call)).join('\n');
    expect(generateLetterDraftMock).toHaveBeenCalled();
    expect(prompts).not.toMatch(/WARNING:|Additional Context:/);
  });
});

describe('the letter lint', () => {
  const base = { reasonCodes: ['inaccurate_reporting'], items: [] };
  const codes = (letter: string, nonBureau?: boolean) => lintGeneratedLetter(letter, { ...base, nonBureau }).findings.filter(f => f.severity === 'block').map(f => f.code);

  it('does not let "courtesy request" switch off the direct-dispute demand check', () => {
    expect(codes('This is a courtesy request. You must investigate under FCRA Section 623(a)(8).')).toContain('direct_dispute_investigation_demand');
  });

  it('blocks a staff warning in any letter', () => {
    expect(codes('My balance is wrong. WARNING: Only use if confirmed.')).toEqual(['staff_warning']);
  });

  it('blocks bureau demands in a non-bureau letter, but not in its enclosure names', () => {
    expect(codes('This is a courtesy request. I demand a reasonable investigation.', true)).toEqual(['bureau_demand_to_non_bureau']);
    expect(codes('I demand a reasonable investigation.', false)).toEqual([]);
    expect(codes('Please review this account.\n\nEnclosures:\n- Bureau reinvestigation results.pdf', true)).toEqual([]);
  });
});

describe('escalation letters', () => {
  it('give the letter only the new facts, never the staff note about the plan', () => {
    const plans = [
      buildEscalationPlan({ currentRound: 1, trigger: 'verified', currentBureau: 'equifax', newFacts: [] }),
      buildEscalationPlan({ currentRound: 3, trigger: 'verified', currentBureau: 'equifax', newFacts: [] }),
      buildEscalationPlan({ currentRound: 1, trigger: 'no_response', currentBureau: 'equifax' }),
      buildEscalationPlan({ currentRound: 3, trigger: 'no_response', currentBureau: 'equifax' }),
    ];
    expect(plans.map(plan => plan.letterDetail)).toEqual([undefined, undefined, undefined, undefined]);
    const withFacts = buildEscalationPlan({ currentRound: 2, trigger: 'verified', currentBureau: 'equifax', newFacts: ['a bank statement', 'a payoff letter'] });
    expect(withFacts.letterDetail).toBe('Information my earlier disputes did not include: a bank statement; a payoff letter.');
  });
});

describe('the lint of a saved letter', () => {
  const saved = (escalationPath: string | null, letterContextSnapshot?: string) => lintGeneratedLetter(
    'This is a courtesy request. I demand a reasonable investigation.',
    buildLetterLintContextForDispute({ reasonCodes: ['inaccurate_reporting'], escalationPath, letterContextSnapshot }),
  ).blocked;

  it('applies the non-bureau rules by the recipient the dispute was drafted for', () => {
    const snapshot = JSON.stringify({ reasonCodes: ['inaccurate_reporting'], items: [] });
    expect([saved('collector'), saved('creditor', snapshot), saved('furnisher')]).toEqual([true, true, true]);
    expect([saved('bureau'), saved('cfpb'), saved(null)]).toEqual([false, false, false]);
  });
});
