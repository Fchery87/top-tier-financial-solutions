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
  });

  it('replaces an AI draft in the company’s voice with the template', async () => {
    provider('Re: Dispute\n\nTo Whom It May Concern:\n\nOur firm writes on behalf of our client.\n\nSincerely,\n\nJane Sample');
    const result = await generateUniqueDisputeLetter(single('bureau'));

    expect(result.source).toBe('template_fallback');
    expect(result.letter).not.toMatch(/our firm|our client/i);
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
