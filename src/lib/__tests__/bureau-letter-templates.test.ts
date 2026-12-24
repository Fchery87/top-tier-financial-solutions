import { describe, expect, it } from 'vitest';
import {
  buildBureauLetterBody,
  chooseBureauLetterTemplate,
  maskLongNumbers,
  type BureauLetterFacts,
  type BureauLetterItem,
  type EarlierBureauDispute,
} from '@/lib/bureau-letter-templates';

const facts = (extra: Partial<BureauLetterFacts> = {}): BureauLetterFacts => ({
  today: '2026-12-23', earlier: [], newFacts: [], staff: {}, findings: [], ...extra,
});
const earlier = (extra: Partial<EarlierBureauDispute> = {}): EarlierBureauDispute => ({
  date: '2026-10-01', outcome: 'verified', deadline: '2026-10-31', trackingNumber: null, methodOfVerification: false, ...extra,
});
const ITEM: BureauLetterItem = { kind: 'tradeline', creditorName: 'Alpha Lending', accountNumber: '12345678', itemType: 'collection' };
const body = (itemFacts: BureauLetterFacts, item: BureauLetterItem = ITEM) =>
  buildBureauLetterBody({ clientName: 'Jane Sample', bureau: 'transunion', reasonCodes: [], items: [{ ...item, facts: itemFacts }] });

describe('chooseBureauLetterTemplate', () => {
  it('first dispute: no earlier bureau dispute, never refused, warns without a specific error', () => {
    expect(chooseBureauLetterTemplate(facts())).toMatchObject({ template: 'first_dispute', warning: expect.any(String) });
    expect(chooseBureauLetterTemplate(facts({ findings: ['The balance is wrong.'] }))).toEqual({ template: 'first_dispute' });
    expect(chooseBureauLetterTemplate(facts({ staff: { wrongField: { field: 'balance', reported: '$5', accurate: '$0' } } }))).toEqual({ template: 'first_dispute' });
  });

  it('refuses while the earlier dispute is unanswered and its deadline has not passed, naming the date', () => {
    for (const deadline of ['2026-12-23', '2027-01-05']) {
      expect(chooseBureauLetterTemplate(facts({ earlier: [earlier({ outcome: 'unanswered', deadline })] })))
        .toMatchObject({ missingFact: 'passed deadline', message: expect.stringContaining(deadline === '2026-12-23' ? '12/23/2026' : '1/5/2027') });
    }
    expect(chooseBureauLetterTemplate(facts({ earlier: [earlier({ outcome: 'no_response', deadline: '2026-12-30' })] })))
      .toMatchObject({ missingFact: 'passed deadline' });
  });

  it('refuses an unanswered dispute with no recorded deadline, and a response with no recorded result', () => {
    expect(chooseBureauLetterTemplate(facts({ earlier: [earlier({ outcome: 'unanswered', deadline: null })] }))).toMatchObject({ missingFact: 'response deadline' });
    expect(chooseBureauLetterTemplate(facts({ earlier: [earlier({ outcome: 'result_not_recorded' })] }))).toMatchObject({ missingFact: 'response result' });
  });

  it.each(['unanswered', 'no_response'] as const)('missed deadline: %s after the recorded deadline', (outcome) => {
    expect(chooseBureauLetterTemplate(facts({ earlier: [earlier({ outcome, deadline: '2026-12-22' })] }))).toMatchObject({ template: 'missed_deadline' });
  });

  it('verified: the requested method of verification, else new evidence, else method of verification', () => {
    const history = [earlier()];
    expect(chooseBureauLetterTemplate(facts({ earlier: history, requestedType: 'method_of_verification', newFacts: ['x'] }))).toMatchObject({ template: 'method_of_verification' });
    expect(chooseBureauLetterTemplate(facts({ earlier: history, newFacts: ['x'] }))).toMatchObject({ template: 'new_evidence' });
    expect(chooseBureauLetterTemplate(facts({ earlier: history }))).toMatchObject({ template: 'method_of_verification' });
  });

  it('refuses a second method-of-verification request without new facts', () => {
    const history = [earlier({ methodOfVerification: true })];
    expect(chooseBureauLetterTemplate(facts({ earlier: history }))).toMatchObject({ missingFact: 'new facts' });
    expect(chooseBureauLetterTemplate(facts({ earlier: history, requestedType: 'method_of_verification' }))).toMatchObject({ missingFact: 'new facts' });
    expect(chooseBureauLetterTemplate(facts({ earlier: history, newFacts: ['x'] }))).toMatchObject({ template: 'new_evidence' });
  });

  it.each(['updated', 'deleted'] as const)('%s result: first-dispute wording that cites the earlier date', (outcome) => {
    const itemFacts = facts({ earlier: [earlier({ outcome })] });
    expect(chooseBureauLetterTemplate(itemFacts)).toMatchObject({ template: 'first_dispute' });
    expect(body(itemFacts)).toContain('10/1/2026');
  });

  it('frivolous: needs the stated reason', () => {
    const history = [earlier({ outcome: 'frivolous' })];
    expect(chooseBureauLetterTemplate(facts({ earlier: history }))).toMatchObject({ missingFact: 'frivolous-notice reason' });
    expect(chooseBureauLetterTemplate(facts({ earlier: history, staff: { frivolousReason: 'Too vague' } }))).toMatchObject({ template: 'frivolous_reply' });
  });

  it('obsolete: only an ended period; a chosen obsolete reason is refused without one', () => {
    expect(chooseBureauLetterTemplate(facts({ reportingPeriod: { state: 'ended', endedOn: '2025-01-01' } }))).toMatchObject({ template: 'obsolete_item' });
    expect(chooseBureauLetterTemplate(facts({ reportingPeriod: { state: 'report_date_only' }, obsoleteChosen: true }))).toMatchObject({ missingFact: 'reporting-period end' });
    expect(chooseBureauLetterTemplate(facts({ reportingPeriod: { state: 'not_ended' }, obsoleteChosen: true }))).toMatchObject({ missingFact: 'reporting-period end' });
    expect(chooseBureauLetterTemplate(facts({ reportingPeriod: { state: 'report_date_only' } }))).toMatchObject({ template: 'first_dispute' });
  });

  it('refuses an open dispute even for an obsolete item', () => {
    expect(chooseBureauLetterTemplate(facts({ earlier: [earlier({ outcome: 'unanswered', deadline: '2027-01-05' })], reportingPeriod: { state: 'ended', endedOn: '2025-01-01' } })))
      .toMatchObject({ missingFact: 'passed deadline' });
  });

  it('lets the latest earlier dispute decide both the template and the printed date', () => {
    const itemFacts = facts({ earlier: [earlier({ date: '2026-03-01', outcome: 'frivolous' }), earlier({ date: '2026-09-02' })] });
    expect(chooseBureauLetterTemplate(itemFacts)).toMatchObject({ template: 'method_of_verification', earlier: { date: '2026-09-02' } });
    expect(body(itemFacts)).toContain('9/2/2026');
    expect(body(itemFacts)).not.toContain('3/1/2026');
  });
});

describe('the printed bureau letter', () => {
  const details = {
    findings: ['The balance is reported differently by two bureaus.'],
    staff: { wrongField: { field: 'payment status', reported: 'Late.', accurate: 'Paid on time.' }, frivolousReason: 'Too vague.' },
    newFacts: ['New documents I have enclosed: payment record evidence (1 document).'],
  };
  const cases: Array<[string, Partial<BureauLetterFacts>]> = [
    ['first_dispute', { newFacts: [] }],
    ['method_of_verification', { earlier: [earlier()], requestedType: 'method_of_verification' }],
    ['missed_deadline', { earlier: [earlier({ outcome: 'no_response' })] }],
    ['new_evidence', { earlier: [earlier()] }],
    ['frivolous_reply', { earlier: [earlier({ outcome: 'frivolous' })] }],
    ['obsolete_item', { reportingPeriod: { state: 'ended', endedOn: '2025-01-01' } }],
  ];

  it.each(cases)('%s prints the findings, wrong field and staff note, with nothing internal or blank', (_name, extra) => {
    const letter = body(facts({ ...details, ...extra }), { ...ITEM, instruction: 'I paid this on 5/1/2026' });
    expect(letter).toContain('The balance is reported differently by two bureaus.');
    expect(letter).toContain('Payment status is reported as Late. The accurate information is Paid on time.');
    expect(letter).toContain('I paid this on 5/1/2026.');
    expect(letter).toContain('TransUnion');
    expect(letter).not.toContain('transunion');
    expect(letter).not.toMatch(/Template:|_dispute|undefined|null|\[|\]|\{|\}|(?<!\.)\.\.(?!\.)|\n\n\n/);
    expect(letter).not.toMatch(/submitted directly by me|I (?:have )?sent you (?:copies|proof)/i);
  });

  it('prints the tracking number only when recorded', () => {
    expect(body(facts({ earlier: [earlier({ trackingNumber: 'TRK-1' })] }))).toContain('tracking number TRK-1');
    expect(body(facts({ earlier: [earlier()] }))).not.toMatch(/tracking/i);
  });

  it('states each follow-up once, not again from a history reason code', () => {
    const letter = buildBureauLetterBody({ clientName: 'Jane Sample', bureau: 'experian', reasonCodes: ['no_response', 'demand_deletion', 'previously_disputed'],
      items: [{ ...ITEM, facts: facts({ earlier: [earlier({ outcome: 'no_response' })] }) }] });
    expect(letter).not.toContain('I did not receive a timely response');
    expect(letter).not.toContain('Because no timely response was received');
    expect(letter).toContain('611(a)(5)(A)');
  });

  it.each([
    [{ kind: 'personal_info', creditorName: 'Personal Information', itemType: 'personal_info_address', disputedValue: '1 Old Rd' }, 'Personal information: Address'],
    [{ kind: 'inquiry', creditorName: 'Beta Bank', itemType: 'inquiry' }, 'Inquiry: Beta Bank'],
    [{ kind: 'secondary_bureau', creditorName: 'Innovis', itemType: 'secondary_bureau' }, 'File held by: Innovis'],
  ] as Array<[BureauLetterItem, string]>)('names a %j item with its own noun', (item, heading) => {
    const letter = body(facts(), item);
    expect(letter).toContain(heading);
    expect(letter).not.toMatch(/\baccount\b/i);
  });
});

describe('maskLongNumbers', () => {
  it.each([
    ['4111 1111 1111 1234', 'ending in 1234'],
    ['SSN 123-45-6789', 'SSN ending in 6789'],
    ['acct 000123456789.', 'acct ending in 6789.'],
    ['opened 2026-01-05 and 05/01/2026', 'opened 2026-01-05 and 05/01/2026'],
    ['balance $1,234,567.00 or $1234567', 'balance $1,234,567.00 or $1234567'],
    ['ref 123456', 'ref 123456'],
  ])('%s', (input, expected) => {
    expect(maskLongNumbers(input)).toBe(expected);
  });

  it.each([
    ['account number', '1234 5678', 'ending in 5678'],
    ['Acct #', '1234 567', 'ending in 4567'],
    ['account status', '1234 5678', '1234 5678'],
    ['balance', '1234 5678', '1234 5678'],
  ])('masks a short spaced number only when the field is an account number (%s)', (field, input, expected) => {
    expect(maskLongNumbers(input, field)).toBe(expected);
  });
});
