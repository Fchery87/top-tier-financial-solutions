import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMultiItemDisputeLetter, generateUniqueDisputeLetter } from '@/lib/ai-letter-generator';
import { assembleCfpbPacket } from '@/lib/cfpb-packets/packet';
import { REASON_CODE_REGISTRY } from '@/lib/dispute-reason-codes';
import { lintGeneratedLetter, lintLetterText } from '@/lib/letter-lint';
import { buildDisputeLetterPrompt } from '@/lib/letter-rendering/build-dispute-letter-prompt';
import { buildMultiItemDisputeLetterPrompt } from '@/lib/letter-rendering/build-multi-item-dispute-letter-prompt';
import { lintFeedbackForCodes } from '@/lib/letter-rendering/lint-feedback';
import { lintRefusalBody } from '@/lib/letter-rendering/lint-refusal';
import { buildRewritePrompt } from '@/lib/letter-rewriter';

const draftMock = vi.hoisted(() => vi.fn());
const getLLMConfigMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/settings-service', () => ({ getLLMConfig: getLLMConfigMock }));
vi.mock('@/lib/letter-rendering/provider-adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rendering/provider-adapter')>()),
  generateLetterDraft: draftMock,
}));

const CLIENT = { fullName: 'Jane Sample', streetAddress: '100 Main St', city: 'Albany', state: 'NY', zip: '12207', dateOfBirth: '1990-04-05', ssnLast4: '6789' };
const ADDRESS = { street: '1 Alpha Way', city: 'Buffalo', state: 'NY', zip: '14201' };
const ITEM = { creditorName: 'Alpha Lending', itemType: 'collection', amount: 45000 };
const IDENTIFIERS = [/Date of Birth/i, /SSN/i, /6789/, /1990/];

const single = (targetRecipient: 'bureau' | 'creditor' | 'collector' | 'furnisher', extra: Record<string, unknown> = {}) => ({
  disputeType: 'standard', round: 1, targetRecipient, clientData: CLIENT, itemData: { ...ITEM, bureau: 'experian' },
  reasonCodes: ['wrong_balance'], methodology: targetRecipient === 'bureau' ? 'factual' : 'direct_dispute',
  recipientAddress: targetRecipient === 'bureau' ? undefined : ADDRESS, ...extra,
});
const multi = (targetRecipient: 'bureau' | 'collector', extra: Record<string, unknown> = {}) => ({
  disputeType: 'standard', round: 2, targetRecipient, clientData: CLIENT, items: [{ ...ITEM, bureau: 'experian' }, { ...ITEM, bureau: 'experian', creditorName: 'Beta Bank' }], bureau: 'experian',
  reasonCodes: ['wrong_balance'], methodology: targetRecipient === 'bureau' ? 'factual' : 'direct_dispute',
  recipientAddress: targetRecipient === 'bureau' ? undefined : ADDRESS, ...extra,
});

/** A provider that answers with this draft. */
function provider(draft: string) {
  getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: 'k', maxTokens: 1000 });
  draftMock.mockResolvedValue(draft);
}

beforeEach(() => {
  vi.clearAllMocks();
  getLLMConfigMock.mockResolvedValue({ provider: 'custom', model: 'm', apiKey: '', maxTokens: 1000 });
});

describe('the company voice lint', () => {
  it.each([
    'Top Tier Financial Solutions prepared this dispute.',
    'TOP TIER FINANCIAL is assisting with this file.',
    'My client disputes this account.',
    'I write for our client, Jane Sample.',
    'I am writing on behalf of the client.',
    'This is sent on behalf of my client.',
    'Our firm has reviewed the report.',
    'We represent Jane Sample.',
    'This firm has been retained to dispute the account.',
  ])('refuses: %s', (sentence) => {
    const findings = lintLetterText(sentence, {});
    expect(findings).toEqual([expect.objectContaining({ code: 'company_voice', severity: 'block' })]);
  });

  it.each([
    'I contacted your firm in March.',
    'I am writing a letter on behalf of my late father.',
    'Our family reviewed the report.',
    'Please tell me which clients of yours reported this.',
    'I need financial solutions to get back on top.',
  ])('allows: %s', (sentence) => {
    expect(lintLetterText(sentence, {})).toEqual([]);
  });

  it('refuses a letter written on behalf of the person who signs it', () => {
    const letter = 'Jane Sample\n100 Main St\nAlbany, NY 12207\n\nI am writing on behalf of Jane Sample about this account.';
    expect(lintGeneratedLetter(letter, { reasonCodes: [], items: [] }).findings.map(finding => finding.code)).toContain('company_voice');
  });

  it('never fires on a creditor’s own name', () => {
    const items = [{ creditorName: 'Top Tier Financial' }, { creditorName: 'Our Firm Credit Union' }];
    const letter = 'Account: Top Tier Financial\nI dispute the Our Firm Credit Union account.';
    expect(lintGeneratedLetter(letter, { reasonCodes: [], items }).findings).toEqual([]);
  });

  it('says why when staff type it, and tells the provider what to fix', async () => {
    const error = await generateUniqueDisputeLetter(single('bureau', { templateOnly: true, customReason: 'My client paid this.' })).catch(value => value);

    expect(lintRefusalBody(error).error).toMatch(/client’s own|client's own/);
    expect(lintFeedbackForCodes(['company_voice'])).toMatch(/first person/);
    expect(lintRefusalBody({ findingCodes: ['unreadable_value'] }).error).toMatch(/cannot be read/);
  });

  it('replaces an AI draft in the company’s voice with the template', async () => {
    provider('Re: Dispute\n\nTo Whom It May Concern:\n\nOur firm writes on behalf of our client.\n\nSincerely,\n\nJane Sample');
    const result = await generateUniqueDisputeLetter(single('bureau'));

    expect(result.source).toBe('template_fallback');
    expect(result.letter).not.toMatch(/our firm|our client/i);
  });
});

describe('bureau template content', () => {
  const facts = (extra: Record<string, unknown> = {}) => ({ today: '2026-12-23', earlier: [], newFacts: [], staff: {}, findings: [], ...extra });

  it('prints each account with its own history, facts and masked number, and no internal label', async () => {
    const result = await generateMultiItemDisputeLetter(multi('bureau', {
      round: 1,
      templateOnly: true,
      items: [
        { ...ITEM, id: 'a', bureau: 'experian', accountNumber: '12345678', bureauFacts: facts({ reportingPeriod: { state: 'ended', endedOn: '2025-01-01' }, findings: ['First account finding.'] }) },
        { ...ITEM, id: 'b', bureau: 'experian', creditorName: 'Beta Bank', accountNumber: '87654321', bureauFacts: facts({
          earlier: [{ date: '2026-09-02', outcome: 'verified', deadline: '2026-10-02', trackingNumber: 'TRK-B', methodOfVerification: false }],
          staff: { wrongField: { field: 'payment status', reported: 'Late', accurate: 'Paid' } },
        }) },
      ],
    }));
    const [first, second] = result.letter.split('Account: ').slice(1);
    expect(first).toContain('****5678');
    expect(first).toContain('1/1/2025');
    expect(first).toContain('First account finding.');
    expect(first).not.toMatch(/TRK-B|Payment status/);
    expect(second).toContain('****4321');
    expect(second).toContain('On 9/2/2026, I sent you a written dispute');
    expect(second).toContain('(tracking number TRK-B)');
    expect(second).toContain('Payment status is reported as Late. The accurate information is Paid.');
    expect(second).not.toContain('First account finding.');
    expect(result.letter).not.toMatch(/Template:|_dispute|obsolete_item|method_of_verification/);
  });

  it('ignores the round number: an item with no recorded history gets a first dispute', async () => {
    const { letter } = await generateUniqueDisputeLetter(single('bureau', { templateOnly: true, round: 3 }));
    expect(letter).toContain('I dispute the accuracy and completeness of this account.');
    expect(letter).toContain('my Experian credit report');
    expect(letter).not.toMatch(/earlier|method of verification/i);
  });
});

describe('one signature', () => {
  it.each([
    'Sincerely,\n\nJane Sample\nCredit Specialist\nTop Tier Financial Solutions',
    'Sincerely,\n\nJ. Sample',
    'Sincerely,\nJane Sample\n\nJane Sample',
    'Sincerely, Jane Sample',
    'Sincerely,\n\n_______________________\nAuthorized Representative',
  ])('keeps only the client’s: %j', async (closing) => {
    provider(`Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\n${closing}`);
    const { letter, source } = await generateUniqueDisputeLetter(single('bureau'));

    expect(source).not.toBe('template_fallback');
    expect(letter.slice(letter.indexOf('Sincerely'))).toMatch(/^Sincerely,\n\n?Jane Sample\n\nEnclosures:\n- Copy of government-issued identification\n- Proof of current address$/);
  });

  it.each([
    ['Sincerely,\nJane Sample\n\nPlease correct the balance.'],
    ['Sincerely,\n\nJane Sample\n\nEnclosures:\n- Receipt\nPlease correct the balance.'],
  ])('keeps a short request below the signature or the list: %j', async (ending) => {
    provider(`Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\n${ending}`);
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter).toContain('Please correct the balance.');
    expect(letter).not.toContain('- Receipt');
  });

  it.each([
    ['Sincerely,\n\nJane Sample\n\nInvestigate.', 'Investigate.'],
    ['Sincerely,\n\nJane Sample\n\nReply by 5 p.m.', 'Reply by 5 p.m.'],
    ['Sincerely,\n\nJane Sample\n\nI moved to D.C.', 'I moved to D.C.'],
    ['Sincerely,\n\nJane Sample\n\nThe answer is no.', 'The answer is no.'],
    ['Sincerely,\n\nJane Sample\n\nEnclosures:\n- Receipt\nInvestigate.', 'Investigate.'],
  ])('keeps a very short sentence below the signature or the list: %j', async (ending, sentence) => {
    provider(`Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\n${ending}`);
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter).toContain(sentence);
    expect(letter).not.toContain('- Receipt');
  });

  it.each([
    ['Jane Sample.'],
    ['Jane.'],
    ['J. Sample.'],
    ['Jane Sample\nAuthorized Representative.'],
    ['Jane Sample\nCredit Helpers, L.L.C.'],
  ])('signs once, dropping what the draft wrote as a signature: %j', async (signature) => {
    provider(`Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\nSincerely,\n\n${signature}`);
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter.slice(letter.indexOf('Sincerely'))).toMatch(/^Sincerely,\n\nJane Sample\n\nEnclosures:/);
  });

  it('still drops a company name that ends in a full stop', async () => {
    provider('Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\nSincerely,\n\nJane Sample\nCredit Helpers, Inc.');
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter).not.toContain('Credit Helpers');
  });

  it('keeps a postscript after the signature', async () => {
    provider('Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance is wrong.\n\nSincerely,\n\nJ. Sample\n\nP.S. Please reply to me in writing at my address above.');
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter).toMatch(/Sincerely,\n\nJane Sample\n\nP\.S\. Please reply/);
    expect(letter).not.toContain('J. Sample');
  });
});

describe('no internal labels', () => {
  it('leaves the dispute round off templates and AI drafts', async () => {
    const letters = [
      (await generateUniqueDisputeLetter(single('bureau', { templateOnly: true, round: 2 }))).letter,
      (await generateMultiItemDisputeLetter(multi('bureau', { templateOnly: true }))).letter,
    ];
    provider('Re: Dispute\nDispute Round: 2\n\nTo Whom It May Concern:\n\nThe balance is wrong.\n\nSincerely,\n\nJane Sample');
    letters.push((await generateUniqueDisputeLetter(single('bureau'))).letter);

    for (const letter of letters) expect(letter).not.toMatch(/dispute round/i);
  });
});

describe('what a company is told', () => {
  it.each(['creditor', 'collector', 'furnisher'] as const)('gives a %s no birth date, SSN digits or enclosure list', async (recipient) => {
    const { letter } = await generateUniqueDisputeLetter(single(recipient, { templateOnly: true }));

    for (const pattern of IDENTIFIERS) expect(letter).not.toMatch(pattern);
    expect(letter).not.toMatch(/Enclosures|government-issued|Proof of current address/);
    expect(letter.endsWith('Jane Sample')).toBe(true);
  });

  it('does the same for a combined letter', async () => {
    const { letter } = await generateMultiItemDisputeLetter(multi('collector', { templateOnly: true }));

    for (const pattern of IDENTIFIERS) expect(letter).not.toMatch(pattern);
    expect(letter).not.toContain('Enclosures');
  });

  it('keeps both identifiers and the two standard enclosures for a bureau', async () => {
    const { letter } = await generateUniqueDisputeLetter(single('bureau', { templateOnly: true }));

    expect(letter).toContain('Date of Birth: ');
    expect(letter).toContain('SSN (last 4): XXX-XX-6789');
    expect(letter).toContain('Enclosures:\n- Copy of government-issued identification\n- Proof of current address');
  });

  it.each(['', 'Enclosures:\n- Notarized affidavit', 'Enclosures: my passport'])('writes a bureau enclosure list itself, whatever the AI wrote: %j', async (section) => {
    provider(`Re: Dispute\n\nTo Whom It May Concern:\n\nPlease review this account.\n\nSincerely,\n\nJane Sample\n\n${section}`);
    const bare = await generateUniqueDisputeLetter(single('bureau'));
    const attached = await generateUniqueDisputeLetter(single('bureau', { enclosures: [{ documentType: 'payment_receipt', documentName: 'March receipt' }] }));
    const standard = 'Sincerely,\n\nJane Sample\n\nEnclosures:\n- Copy of government-issued identification\n- Proof of current address';

    expect(bare.source).toBe('ai');
    expect(bare.letter.endsWith(standard)).toBe(true);
    expect(attached.letter.endsWith(`${standard}\n- March receipt`)).toBe(true);
  });

  it('lists only what staff attached', async () => {
    const { letter } = await generateUniqueDisputeLetter(single('collector', { templateOnly: true, enclosures: [{ documentType: 'payment_receipt', documentName: 'March receipt' }] }));

    expect(letter.slice(letter.indexOf('Enclosures:'))).toBe('Enclosures:\n- March receipt');
  });

  it.each([
    'Enclosures:\n- Copy of government-issued identification\n- Proof of current address',
    'Enclosures: Copy of ID, proof of address',
    'Enclosed Documents\n1. Driver license',
    'Attachments (2):\n• ID\n• Utility bill',
  ])('drops an enclosure list the AI wrote itself: %j', async (section) => {
    provider(`Re: Request\n\nTo Whom It May Concern:\n\nPlease review this account.\n\nSincerely,\n\nJane Sample\n\n${section}`);
    const bare = await generateUniqueDisputeLetter(single('collector'));
    const attached = await generateUniqueDisputeLetter(single('collector', { enclosures: [{ documentType: 'payment_receipt', documentName: 'March receipt' }] }));

    expect(bare.source).not.toBe('template_fallback');
    for (const pattern of IDENTIFIERS) expect(bare.letter).not.toMatch(pattern);
    expect(bare.letter.endsWith('Sincerely,\n\nJane Sample')).toBe(true);
    expect(attached.letter.endsWith('Sincerely,\n\nJane Sample\n\nEnclosures:\n- March receipt')).toBe(true);
  });
});

describe('the prompts', () => {
  const VOICE = /first person[\s\S]*my client/i;

  it('require the client’s own voice', () => {
    for (const prompt of [
      buildDisputeLetterPrompt({ ...single('bureau'), clientData: { name: 'Jane Sample' } }),
      buildMultiItemDisputeLetterPrompt({ ...multi('collector'), clientData: { name: 'Jane Sample' } }),
      buildRewritePrompt({ currentLetter: 'x', mode: 'rewrite', lintContext: { reasonCodes: [], items: [] } }),
    ]) {
      expect(prompt).toMatch(VOICE);
      expect(prompt).toMatch(/company/i);
      expect(prompt.match(/Do not write an Enclosures section/g)).toHaveLength(1);
    }
  });
});

describe('reason texts', () => {
  const texts = Object.fromEntries(REASON_CODE_REGISTRY.map(definition => [definition.code, definition.letter]));

  it('claims no 30-day validation deadline', () => {
    expect(texts.no_validation).toMatch(/^I /);
    expect(texts.no_validation).not.toMatch(/30|FDCPA|failed/);
  });

  it.each(['invalid_status_code', 'payment_rating_mismatch', 'balance_exceeds_limit', 'no_validation', 'repeat_verification', 'previously_disputed', 'fcra_non_compliance', 'changed_after_verification', 'settled_not_updated'])(
    '%s reads as the client’s own statement', (code) => {
      expect(texts[code]).toMatch(/\b(?:I|my|me)\b/);
      expect(texts[code]).not.toMatch(/failed|Your handling|The information you verified was not accurate/);
    },
  );
});

describe('statute check', () => {
  const findings = (text: string) => lintGeneratedLetter(text, { reasonCodes: [], items: [] }).findings.filter(finding => finding.code === 'statute_not_allowlisted');

  it('reads "FDCPA 15 U.S.C. § 1692g" as section 1692g', () => {
    expect(findings('Re: Request for Debt Validation - FDCPA 15 U.S.C. § 1692g')).toEqual([]);
  });

  it.each(['FDCPA 15 U.S.C. § 1692z', 'FDCPA 999', 'FDCPA Section 15'])('still reports %s', (text) => {
    expect(findings(text)).toHaveLength(1);
  });
});

describe('the CFPB narrative', () => {
  it('is the client’s own', () => {
    const { narrative } = assembleCfpbPacket({ client_name: 'Jane Sample', item_label: 'Alpha Lending', current_dispute_id: 'd', prior_dispute_count: 2, timeline: [], findings: [] });

    expect(narrative).toContain('My name is Jane Sample');
    expect(narrative).toMatch(/I have/);
    expect(narrative).not.toMatch(/the consumer|my client|on behalf/i);
  });
});

describe('staff text in a template is printed whole', () => {
  const NOTE = 'I paid this.\nEnclosures: receipt';

  it('keeps the second account, the reasons and every request after a note that looks like a list', async () => {
    const items = [{ ...ITEM, bureau: 'experian', instruction: NOTE }, { ...ITEM, bureau: 'experian', creditorName: 'Beta Bank' }];
    const { letter } = await generateMultiItemDisputeLetter(multi('bureau', { templateOnly: true, items }));
    const plain = await generateMultiItemDisputeLetter(multi('bureau', { templateOnly: true }));

    expect(letter).toContain(NOTE);
    expect(letter).toContain('Beta Bank');
    const squeeze = (text: string) => text.replace(/\n{2,}/g, '\n');
    expect(squeeze(letter.replace(`${NOTE}.`, ''))).toBe(squeeze(plain.letter));
  });

  it('keeps a one-item note that starts a line with Attachments', async () => {
    const note = 'I paid this in March.\nAttachments: receipt and bank letter';
    const { letter } = await generateUniqueDisputeLetter(single('bureau', { templateOnly: true, customReason: note }));

    expect(letter).toContain(note);
    expect(letter).toMatch(/Sincerely,\n\n?Jane Sample\n\nEnclosures:\n- Copy of government-issued identification\n- Proof of current address$/);
  });
});

describe('a list an AI draft writes itself', () => {
  const draft = (tail: string) => `Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\n${tail}`;
  const CODE_LIST = 'Enclosures:\n- Copy of government-issued identification\n- Proof of current address';

  it('leaves a mid-letter Attachments heading and the paragraph under it', async () => {
    provider(draft('Attachments\nMy bank statement shows the payment cleared on March 3.\n\nPlease correct the balance.\n\nSincerely,\n\nJane Sample'));
    const { letter, source } = await generateUniqueDisputeLetter(single('bureau'));

    expect(source).toBe('ai');
    expect(letter).toContain('Attachments\nMy bank statement shows the payment cleared on March 3.\n\nPlease correct the balance.');
  });

  it('removes only the list’s own lines after the closing, so a copy line and a postscript stay', async () => {
    provider(draft('Sincerely,\n\nJane Sample\n\nEnclosures:\n- Copy of passport\n- A utility bill\n\ncc: my records\n\nP.S. Please reply to me in writing.'));
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter.slice(letter.indexOf('Sincerely'))).toBe(`Sincerely,\n\nJane Sample\n\ncc: my records\n\nP.S. Please reply to me in writing.\n\n${CODE_LIST}`);
  });

  it('removes a list that ends a draft with no closing', async () => {
    provider(draft('Enclosures:\n- Copy of passport'));
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter).not.toContain('passport');
    expect(letter.match(/Enclosures:/g)).toHaveLength(1);
  });

  it('keeps a sentence that begins with the words Dispute Round, and drops a bare label', async () => {
    provider(draft('Dispute Round: 2\nDispute Round 1 ended on March 3 without a reply.\n\nSincerely,\n\nJane Sample'));
    const { letter } = await generateUniqueDisputeLetter(single('bureau'));

    expect(letter).toContain('Dispute Round 1 ended on March 3 without a reply.');
    expect(letter).not.toContain('Dispute Round: 2');
  });
});

const CLOSINGS = [
  'Yours sincerely,', 'Sincerely yours,', 'Yours faithfully,', 'Warm regards,', 'Warmest regards,', 'With regards,', 'Very truly yours,', 'Very sincerely,', 'Cordially,', 'Respectfully submitted,', 'Best,', 'Many thanks,',
];

describe('a draft that already closes', () => {
  it.each(CLOSINGS)('is signed once after "%s"', async (closing) => {
    provider(`Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\n${closing}\nJane Sample`);
    const { letter, source } = await generateUniqueDisputeLetter(single('collector'));

    expect(source).toBe('ai');
    expect(letter.endsWith(`The balance on this account is wrong.\n\n${closing}\nJane Sample`)).toBe(true);
  });

  it('does not sign again after a thank you under the signature', async () => {
    provider('Re: Dispute\n\nTo Whom It May Concern:\n\nThe balance on this account is wrong.\n\nSincerely,\nJane Sample\nThank you');
    const { letter } = await generateUniqueDisputeLetter(single('collector'));

    expect(letter.endsWith('The balance on this account is wrong.\n\nSincerely,\nJane Sample')).toBe(true);
    expect(letter.match(/Jane Sample/g)).toHaveLength(2); // the header and one signature
  });
});

describe('company voice: what a client writes about their own life', () => {
  it.each([
    'I lost my clients when my shop closed in May.',
    'You collect on behalf of Consumer Portfolio Services.',
    'This was reported on behalf of the consumer reporting agency.',
    'We represent a household of four.',
    'I am the authorized representative of my late mother.',
  ])('is allowed: %s', (sentence) => {
    expect(lintLetterText(sentence, { consumerName: 'Jane Sample' })).toEqual([]);
  });

  it.each([
    'I am the authorized representative of Jane Sample.',
    'I write on behalf of Ms. Sample.',
    'TopTier Financial Solutions is helping with this.',
    'Our company disputes this for the consumer.',
    'We submit this on behalf of our clients.',
    'We represent the consumer in this matter.',
  ])('is refused: %s', (sentence) => {
    expect(lintLetterText(sentence, { consumerName: 'Jane Sample' }).map(finding => finding.code)).toEqual(['company_voice']);
  });
});
