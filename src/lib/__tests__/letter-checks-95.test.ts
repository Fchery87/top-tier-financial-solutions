/** Issue #95: what the letter lint and the letter signing missed or raised falsely. All data here is invented. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/settings-service', () => ({ getLLMConfig: vi.fn(async () => ({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 })) }));
vi.mock('@/db/client', () => ({ db: {} }));

import { generateMultiItemDisputeLetter, generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { DISPUTE_REASON_CODES, WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';
import { lintGeneratedLetter, lintLetterText } from '@/lib/letter-lint';
import { buildLetterLintContextForDispute } from '@/lib/letter-lint-context';
import { lintFeedbackForCodes } from '@/lib/letter-rendering/lint-feedback';
import { lintRefusalBody } from '@/lib/letter-rendering/lint-refusal';
import { hasSignOff, keepEnclosureList, signRewrittenBody } from '@/lib/letter-rendering/render-generated-letter';

beforeEach(() => vi.clearAllMocks());

const context = { reasonCodes: ['inaccurate_reporting'], items: [] };
const found = (letter: string, extra: Partial<Parameters<typeof lintGeneratedLetter>[1]> = {}) =>
  lintGeneratedLetter(letter, { ...context, ...extra }).findings.map(finding => finding.code);

describe('statute citations', () => {
  it.each([
    'This is a request under the FDCPA 15 U.S.C. § 1692g.',
    'This is a request under the FDCPA 15 USC § 1692g.',
    'FDCPA 15 U.S.C § 1692g applies.',
    'FDCPA, 15 U.S.C. Section 1692g, applies.',
    'Please see 15 U.S.C. § 1692g(b).',
  ])('accepts %s', (sentence) => {
    expect(found(sentence)).toEqual([]);
  });

  it.each([
    ['15 U.S.C. § 1692z', '1692z'],
    ['the FDCPA 15 USC § 1692z', '1692z'],
    ['15 U.S.C § 9999', '9999'],
    ['FDCPA 999', '999'],
    ['FDCPA Section 15', '15'],
  ])('still warns about %s', (cited, token) => {
    const statute = lintGeneratedLetter(`I rely on ${cited}.`, context).findings.filter(finding => finding.code === 'statute_not_allowlisted');
    expect(statute).toHaveLength(1);
    expect(statute[0].message).toBe(`Letter cites statutes outside the allowlist: ${token}`);
  });
});

describe('an inaccuracy claim in a goodwill letter', () => {
  const CLAIMS = [
    'This late payment is inaccurate.',
    'The account information is being reported incorrectly.',
    'You reported this payment in error.',
    'I am disputing this account.',
    'I dispute the late payment shown.',
    'Please correct this inaccurate information.',
    'The balance is not correct.',
    'There is a reporting error on this account.',
    'This late mark is a mistake.',
    'The late payment should never have been reported.',
    'I challenge the accuracy of this entry.',
    'The address and balance are reported incorrectly.',
    'This information is not only wrong but old.',
    'I dispute the late payment on my bank account.',
    'I am disputing the late payment on my bank account.',
    'I challenge the late payment on my bank account.',
    'I do not dispute the balance, but the late payment is inaccurate.',
    'I do not dispute the balance; the late payment is inaccurate.',
    'I do not dispute the balance, and the late payment is inaccurate.',
    'My bank had an outage, and the balance is not correct.',
    'The date reported is wrong.',
    'The date shown on my report is inaccurate.',
    'The date listed on this entry is incorrect.',
    'This account has an incorrect date.',
    'The late payment is inaccurate on my bank account.',
    'The balance is wrong on the statement.',
    'I provided proof of the incorrect balance.',
    'I noticed incorrect payment information.',
    'I believe you provided incorrect payment information to the credit bureaus.',
    'I know someone submitted incorrect payment information.',
  ];
  const ALLOWED = [
    'I made a mistake and paid late.',
    'It was wrong of me to miss that payment.',
    'I do not dispute the accuracy of this account.',
    'I am not disputing the late payment.',
    'I am not claiming that this information is inaccurate.',
    'I would be grateful for a goodwill adjustment to this account.',
    'My records may be incomplete, but I have paid on time since then.',
    'My mailing address on the account was incorrect, so I never received the statement.',
    'Your representative gave me incorrect information about the due date.',
    'I agree the late payment was not reported in error.',
    'The autopay date was wrong, so my payment went out two days late.',
    'My paycheck date was wrong, so I paid late.',
    'The late payment was a mistake on my part.',
    'I entered incorrect payment information when setting up autopay.',
    'I accidentally gave you the incorrect payment information.',
    'I must have accidentally entered the incorrect payment information.',
    'I once entered incorrect payment information when setting up autopay.',
  ];

  it.each(CLAIMS)('is refused: %s', (claim) => {
    expect(lintLetterText(claim, { goodwill: true })).toEqual([expect.objectContaining({ code: 'goodwill_inaccuracy_claim', severity: 'block' })]);
    expect(found(claim, { goodwill: true })).toContain('goodwill_inaccuracy_claim');
    expect(found(claim)).not.toContain('goodwill_inaccuracy_claim');
  });

  it.each(ALLOWED)('allows: %s', (sentence) => {
    expect(lintLetterText(sentence, { goodwill: true })).toEqual([]);
  });

  it('applies to a saved goodwill letter, and staff are told why', () => {
    const saved = buildLetterLintContextForDispute({ reasonCodes: [], escalationPath: 'creditor', methodology: 'goodwill' });
    expect(lintGeneratedLetter(CLAIMS[0], saved).blocked).toBe(true);
    expect(lintRefusalBody({ findingCodes: ['goodwill_inaccuracy_claim'] }).error).toMatch(/goodwill/i);
    expect(lintFeedbackForCodes(['goodwill_inaccuracy_claim'])).toMatch(/goodwill_inaccuracy_claim\].*accurate/);
  });

  it('is refused when staff type it into a goodwill letter', async () => {
    await expect(generateUniqueDisputeLetter({
      disputeType: 'goodwill', round: 1, targetRecipient: 'creditor', methodology: 'goodwill', clientData: CLIENT,
      itemData: { creditorName: 'Alpha Lending', itemType: 'late_payment', bureau: 'experian' }, reasonCodes: [], customReason: 'This late payment is inaccurate.', templateOnly: true,
    })).rejects.toMatchObject({ findingCodes: ['goodwill_inaccuracy_claim'] });
  });
});

describe('staff guidance that shares a line with other text', () => {
  it.each([
    'The balance is wrong. Client confirms they never opened this account.',
    'Balance is wrong - client must confirm before sending.',
    'Opened in my name by someone else. Account opened fraudulently - requires documentation',
    'This is fraud (REQUIRES DOCUMENTATION).',
    'I was a victim. Should have police report or FTC Identity Theft Report.',
    'Never late. Only use if the client agrees.',
    '⚠️ Never Late',
    'Please review. Note to staff: attach the receipt.',
    'For internal use only: balance was checked.',
  ])('is refused: %s', (text) => {
    expect(lintLetterText(text, {}).map(finding => finding.code)).toContain('staff_warning');
  });

  it.each([
    'I only use this card when I travel.',
    'Your staff only told me about the balance by phone.',
    'The lender requires documentation for every change.',
    'I should have a police report number by Friday.',
    'I can confirm the payment was made.',
    'Please confirm in writing that you have noted this request.',
  ])('allows: %s', (text) => {
    expect(lintLetterText(text, {})).toEqual([]);
  });
});

describe('a softly worded bureau demand to a company', () => {
  it.each([
    'Please investigate this account.',
    'Please take another look and investigate the March payment.',
    'I ask that you investigate this balance.',
    'I would appreciate an investigation of this account.',
    'Could you investigate this entry?',
    'Kindly open an investigation into this account.',
    'Please tell me how you verified this account.',
    'Please describe the procedure used to verify it.',
    'I am asking you to reinvestigate this account.',
    'I want you to look again and investigate.',
    'I would like your office to open an investigation.',
    'I request an investigation.',
    'Could you please consider opening an investigation?',
    'Could you consider opening an investigation?',
    'Please consider investigating this account.',
    'I would appreciate you investigating this account.',
    'I would be grateful if you could investigate this account.',
    'It would help if you would please open an investigation.',
    "I'd appreciate an investigation of this account.",
    'I would greatly appreciate your investigation of this account.',
  ])('is refused: %s', (text) => {
    expect(lintLetterText(text, { nonBureau: true }).map(finding => finding.code)).toEqual(['bureau_demand_to_non_bureau']);
    expect(lintLetterText(text, { nonBureau: false })).toEqual([]);
  });

  it.each([
    'Please review this account and correct it.',
    'Please verify my mailing address.',
    'Please remove the late payment as a courtesy.',
    'The police are investigating the theft.',
    'Please note that an insurance investigation delayed my pay.',
    'I need to explain that a police investigation froze my wages.',
    'Could you consider that an investigation held up my benefits?',
    'I am not asking you to remove anything that is accurate.',
    'I appreciate you investigating my missing payment last month.',
  ])('allows: %s', (text) => {
    expect(lintLetterText(text, { nonBureau: true })).toEqual([]);
  });
});

it('lets a debt-validation letter ask how the debt was verified', () => {
  const text = 'Please explain how this was verified.';
  expect(lintLetterText(text, { nonBureau: true, debtValidation: true })).toEqual([]);
  expect(lintLetterText(text, { nonBureau: true })).toHaveLength(1);
});

describe('a bureau reason that reads like a note to staff', () => {
  it.each(['Suspected third party - requires documentation', 'Incomplete (requires documentation of identity)', 'Notice: For internal use only'])('is quoted in the reply: %s', async (reason) => {
    const { letter } = await generateUniqueDisputeLetter({
      disputeType: 'standard', round: 2, targetRecipient: 'bureau', methodology: 'factual', clientData: CLIENT, reasonCodes: ['verification_required'], templateOnly: true,
      itemData: { creditorName: 'Alpha Lending', itemType: 'collection', bureau: 'experian',
        bureauFacts: { today: '2026-12-23', newFacts: [], findings: [], staff: { frivolousReason: reason },
          earlier: [{ date: '2026-10-01', outcome: 'frivolous', deadline: '2026-10-31', trackingNumber: null, methodOfVerification: false }] } },
    });
    expect(letter).toContain(`"${reason}"`);
    expect(lintLetterText(reason, {})).toHaveLength(1);
  });
});

it('checks a long letter of blank lines quickly', () => {
  const started = performance.now();
  lintLetterText(`Body.${'\n'.repeat(100_000)}End.`, { nonBureau: true, goodwill: true });
  expect(performance.now() - started).toBeLessThan(1000);
});

it('checks a goodwill letter with a long run of spaces quickly', () => {
  const started = performance.now();
  lintLetterText(`Body${' '.repeat(100_000)}end.`, { nonBureau: true, goodwill: true });
  expect(performance.now() - started).toBeLessThan(1000);
});

describe('text after an Enclosures heading', () => {
  const after = (rest: string, heading = 'Enclosures:') => found(`Please review this account.\n\n${heading}\n${rest}`, { nonBureau: true });

  it.each([
    ['- Receipt\n\nPlease reinvestigate this account.'],
    ['- Receipt\nPlease reinvestigate this account.'],
    ['- Please reinvestigate this account.'],
    ['- Please reinvestigate this account'],
    ['- Kindly open an investigation'],
    ['- Open an investigation'],
    ['- I demand an investigation'],
    ['- You must investigate this account'],
    ['- Must investigate this account'],
    ['- Demand immediate investigation'],
    ['- Reinvestigate this account'],
    ['- Investigate this account'],
    ['- Delete this account under FCRA 611'],
    ['- Remove this entry under FCRA 611'],
    ['- Verify this balance under FCRA 611'],
    ['Please reinvestigate this account.'],
    ['Reinvestigate this account'],
  ])('is still checked: %j', (rest) => {
    expect(after(rest)).toEqual(['bureau_demand_to_non_bureau']);
  });

  it('checks a bulleted company-voice statement with no full stop', () => {
    expect(after('- We represent Jane Sample')).toEqual(['company_voice']);
  });

  it.each(['Enclosures (2):', 'Attachments', 'Enclosures:'])('leaves names ending in a full stop, and bare file names, alone under %s', (heading) => {
    expect(after('- Letter from Acme Inc.\n- Bureau reinvestigation results.pdf', heading)).toEqual([]);
    expect(after('Letter from Acme.pdf\nBureau reinvestigation results.pdf', heading)).toEqual([]);
  });

  it('checks a request with no full stop, but not a document whose name starts with the same word', () => {
    expect(after('- Call me at the office of my client')).toEqual(['company_voice']);
    expect(after('- Provide written confirmation to my client')).toEqual(['company_voice']);
    expect(after('- Written confirmation for our client')).toEqual(['company_voice']);
    expect(after('- Complete payment history of staff only account')).toEqual([]);
  });

  it('checks words on the heading line itself', () => {
    expect(after('- Receipt', 'Enclosures: please reinvestigate this account')).toEqual(['bureau_demand_to_non_bureau']);
  });

  it('is still checked for the company voice and staff notes', () => {
    expect(after('- Receipt\n\nMy client disputes this.')).toEqual(['company_voice']);
    expect(after('- Receipt\nWARNING: check first', '**Enclosures:**')).toEqual(['staff_warning']);
  });

  it.each(['Enclosures:', '**Enclosures:**'])('leaves a list of files under %s alone', (heading) => {
    expect(after('- Bureau reinvestigation results.pdf\n- Staff only scan.png\n\n- Copy of government-issued identification', heading)).toEqual([]);
  });
});

describe('closings and headings written other ways', () => {
  const HEADER = 'Jane Sample\n100 Main St\nAlbany, NY 12207';

  it.each(['Yours,', 'Thanks again,', '**Sincerely,**', '**Sincerely**,'])('knows %s as the closing and signs once', (closing) => {
    const signed = signRewrittenBody(HEADER, `The balance is wrong.\n\n${closing}\n\nJ. Sample\nCredit Specialist`);
    expect(signed).toBe(`The balance is wrong.\n\n${closing.replaceAll('*', '')}\n\nJane Sample`);
  });

  it.each(['Yours,', '**Sincerely,**'])('counts %s as a sign-off', (closing) => {
    expect(hasSignOff(`Body.\n\n${closing}\nJane Sample`)).toBe(true);
  });

  it('keeps a sentence that only starts like a closing', () => {
    expect(hasSignOff('Yours is the only report that shows it.')).toBe(false);
    for (const kept of ['Mine\nYours\nAccount 1234\nBalance 500', 'Yours, not mine\nCall 555-1234', 'Thanks again\nBalance 500']) {
      expect(signRewrittenBody(HEADER, kept)).toBe(`${kept}\n\nSincerely,\n\nJane Sample`);
    }
  });

  it('knows a bold enclosure heading', () => {
    const stored = 'Body.\n\nSincerely,\n\nJane Sample\n\nEnclosures:\n- Receipt';
    const rewritten = 'Body again.\n\nSincerely,\n\nJane Sample\n\n**Enclosures:**\n- Invented affidavit';
    expect(keepEnclosureList(rewritten, stored)).toBe('Body again.\n\nSincerely,\n\nJane Sample\n\nEnclosures:\n- Receipt');
  });

  it('keeps a bulleted sentence after an enclosure bullet under a bold heading when the stored letter had no attachments', () => {
    const stored = 'Body.\n\nSincerely,\n\nJane Sample';
    const rewritten = 'Body.\n\nSincerely,\n\nJane Sample\n\n**Enclosures:**\n- Receipt\n- Please call me after reviewing it.';
    expect(keepEnclosureList(rewritten, stored)).toBe('Body.\n\nSincerely,\n\nJane Sample\n\n- Please call me after reviewing it.');
  });
});

describe('a client whose surname is part of another name', () => {
  const codes = (text: string, consumerName: string) => lintLetterText(text, { consumerName }).map(finding => finding.code);

  it.each([
    ['I authorized nobody to act on behalf of Mr. John Cooper.', 'Jane Cooper'],
    ['I spoke with a representative of Ms. Dana Cooper, your manager.', 'Jane Cooper'],
    ['I was told this on behalf of Mr. Cooper Home Loans.', 'Jane Cooper'],
    ['I paid a representative of John Deere Financial.', 'John Deere'],
    ['They collect on behalf of Morgan Stanley Services.', 'Morgan Stanley'],
    ['I paid on behalf of J. Smith.', 'Jane Smith'],
  ])('is not refused: %s', (text, consumerName) => {
    expect(codes(text, consumerName)).toEqual([]);
  });

  it.each([
    ['I write on behalf of Ms. Sample.', 'Jane Sample'],
    ['I write on behalf of Ms. Jane Sample.', 'Jane Sample'],
    ['I write on behalf of Mrs. J. Sample.', 'Jane Sample'],
    ['I am the authorized representative of J. Sample.', 'Jane Sample'],
    ['I write on behalf of Jane Sample.', 'Jane Q. Sample'],
    ['I write on behalf of J. Jones.', 'J. Jones'],
    ['I am the authorized representative of Jane Sample.', 'Jane Sample'],
    ['We represent Mr. Cooper.', 'John Cooper'],
    ['We represent Mr. J Jones.', 'J Jones'],
    ['Top Tier Financial Solutions, on behalf of the client.', 'Jane Cooper'],
    ['My client, Jane Cooper, disputes this.', 'Jane Cooper'],
  ])('is still refused: %s', (text, consumerName) => {
    expect(codes(text, consumerName)).toEqual(['company_voice']);
  });

  it.each([30, 5_000])('does not backtrack exponentially on a single-initial given name (%i repetitions)', (count) => {
    const started = performance.now();
    expect(codes(`We represent Mr. ${'J '.repeat(count)}Smith.`, 'J Jones')).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

const CLIENT = { fullName: 'Jane Sample', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207' };

describe('every letter the templates write', () => {
  const PRESETS = [...WIZARD_REASON_PRESETS.filter(preset => preset.code !== 'custom'), ...DISPUTE_REASON_CODES];
  const METHODOLOGIES = ['factual', 'metro2_compliance', 'consumer_law', 'method_of_verification', 'debt_validation', 'goodwill', 'direct_dispute', 'pay_for_delete', 'cease_desist'];
  const item = (creditorName: string) => ({ creditorName, itemType: 'collection', bureau: 'experian', accountNumber: '12345678', amount: 45000 });

  it.each(['bureau', 'creditor', 'collector', 'furnisher', 'cfpb'] as const)('passes every check to a %s', async (recipient) => {
    const problems = new Set<string>();
    for (const methodology of METHODOLOGIES) {
      for (const preset of PRESETS) {
        const shared = { disputeType: 'standard', round: 1, targetRecipient: recipient, methodology, clientData: CLIENT, reasonCodes: [preset.code], templateOnly: true };
        const letters = [
          () => generateUniqueDisputeLetter({ ...shared, itemData: item('Alpha Lending') }),
          () => generateMultiItemDisputeLetter({ ...shared, items: [item('Alpha Lending'), item('Beta Bank')], bureau: 'experian' }),
        ];
        for (const generate of letters) {
          const { letter } = await generate();
          const saved = buildLetterLintContextForDispute({ reasonCodes: [preset.code], escalationPath: recipient, methodology, creditorName: 'Alpha Lending', accountNumber: '12345678' });
          const items = [{ creditorName: 'Alpha Lending', accountNumber: '12345678' }, { creditorName: 'Beta Bank', accountNumber: '12345678' }];
          for (const finding of lintGeneratedLetter(letter, { ...saved, items }).findings) {
            // Threat and ownership wording follow the reason code and are not what this issue is about.
            if (finding.severity === 'block' || finding.code === 'statute_not_allowlisted') problems.add(`${methodology}/${preset.code}: ${finding.message}`);
          }
        }
      }
    }
    expect([...problems].slice(0, 5)).toEqual([]);
  }, 60_000);
});
