import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  transaction: vi.fn(),
  execute: vi.fn(),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const rewriteLetterMock = vi.hoisted(() => vi.fn());
const recordLetterRevisionMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/letter-rewriter', () => ({
  rewriteLetter: rewriteLetterMock,
  buildRewritePrompt: vi.fn(() => 'rewrite prompt'),
}));
vi.mock('@/lib/dispute-letter-revisions', () => ({ recordLetterRevision: recordLetterRevisionMock }));

const dispute = {
  id: 'dispute-1',
  clientId: 'client-1',
  negativeItemId: 'item-1',
  bureau: 'experian',
  round: 1,
  status: 'draft',
  sentAt: null,
  letterContent: 'Original letter for Example Creditor.',
  reasonCodes: JSON.stringify(['verification_required']),
  creditorName: 'Example Creditor',
  accountNumber: '****4321',
};

const negativeItem = {
  id: 'item-1',
  creditorName: 'Example Creditor',
  originalCreditor: null,
  itemType: 'collection',
  bureau: 'experian',
};

function mockDisputeQueries(disputeRow: typeof dispute = dispute) {
  dbMock.select
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([disputeRow]),
        }),
      }),
    })
    // The item comes through loadEffectiveNegativeItems: the item row, then its live corrections (none).
    .mockReturnValueOnce(queryChain([negativeItem]))
    .mockReturnValueOnce(queryChain([]))
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ revision: 1 }]),
          }),
        }),
      }),
    });
}

function request(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter/rewrite', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'admin-1', email: 'admin@example.com', role: 'admin' });
  dbMock.update.mockReturnValue({
    set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
  });
  dbMock.transaction.mockImplementation(async (operation: (executor: typeof dbMock) => Promise<unknown>) => operation(dbMock));
  dbMock.execute.mockResolvedValue({ rows: [{ ...dispute, sent_at: null, letter_content: dispute.letterContent, reason_codes: dispute.reasonCodes, creditor_name: dispute.creditorName, original_creditor: null, account_number: dispute.accountNumber, letter_context_snapshot: null }] });
  dbMock.insert.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
  recordLetterRevisionMock.mockResolvedValue(undefined);
});

describe('POST /api/workspace/disputes/[id]/letter/rewrite', () => {
  const RENDERED_HEADER = 'Jane Sample\n100 Main St\nAlbany, NY 12207\nSSN (last 4): XXX-XX-1234\n\nOctober 8, 2026\n\nExperian\nP.O. Box 4500\nAllen, TX 75013';
  const RENDERED_BODY = 'Re: Dispute\n\nPlease investigate Example Creditor.\n\nSincerely,\n\nJane Sample';

  it('sends only the letter body to the provider, never the code-rendered consumer header', async () => {
    mockDisputeQueries({ ...dispute, letterContent: `${RENDERED_HEADER}\n\n${RENDERED_BODY}` });
    rewriteLetterMock.mockResolvedValue({ letter: 'x', blocked: true, findings: [], attempts: 1 });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(rewriteLetterMock).toHaveBeenCalledWith(expect.objectContaining({ currentLetter: RENDERED_BODY }));
  });

  it('refuses a selection that reaches into the consumer header', async () => {
    const letterContent = `${RENDERED_HEADER}\n\n${RENDERED_BODY}`;
    mockDisputeQueries({ ...dispute, letterContent });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite', selectedText: '100 Main St' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('letter header is rendered from the client profile');
    expect(rewriteLetterMock).not.toHaveBeenCalled();
  });

  it("makes no AI call when the dispute has no number and the linked account's cannot be read", async () => {
    dbMock.select
      .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ ...dispute, accountNumber: null }] }) }) })
      .mockReturnValueOnce(queryChain([negativeItem]))
      .mockReturnValueOnce(queryChain([]))
      // loadEffectiveAccountNumber: the item, its account, no live corrections.
      .mockReturnValueOnce(queryChain([{ ...negativeItem, creditAccountId: 'acct-1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'acct-1', creditorName: 'Example Creditor', accountNumber: `v3:lost-key:${'0'.repeat(32)}:${'0'.repeat(32)}:${'ab'.repeat(8)}` }]))
      .mockReturnValue(queryChain([]));

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: 'ACCOUNT_NUMBER_UNREADABLE' });
    expect(rewriteLetterMock).not.toHaveBeenCalled();
  });

  it("answers with the same code when the dispute's own number cannot be read", async () => {
    mockDisputeQueries({ ...dispute, accountNumber: `v3:lost-key:${'0'.repeat(32)}:${'0'.repeat(32)}:${'ab'.repeat(8)}` });
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: 'ACCOUNT_NUMBER_UNREADABLE' });
    expect(rewriteLetterMock).not.toHaveBeenCalled();
  });

  it('does not persist a rewrite that fabricates source data', async () => {
    mockDisputeQueries();
    rewriteLetterMock.mockResolvedValue({
      letter: 'Creditor Name: Fabricated Corp',
      blocked: true,
      findings: [{ code: 'unknown_creditor', severity: 'block', message: 'Unknown creditor.' }],
      attempts: 2,
    });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.findings[0].code).toBe('unknown_creditor');
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(recordLetterRevisionMock).not.toHaveBeenCalled();
  });

  it('requires acknowledgement before persisting warning findings', async () => {
    mockDisputeQueries();
    rewriteLetterMock.mockResolvedValue({
      letter: 'I will pursue legal action.',
      blocked: false,
      findings: [{ code: 'threat_language', severity: 'warn', message: 'Threat language.' }],
      attempts: 1,
    });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'tone', tone: 'demanding' }), { params: Promise.resolve({ id: 'dispute-1' }) });
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toBe('needs_acknowledgement');
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('persists an acknowledged rewrite and records its revision', async () => {
    mockDisputeQueries();
    rewriteLetterMock.mockResolvedValue({
      letter: 'Please investigate Example Creditor and provide the verification results.',
      blocked: false,
      findings: [{ code: 'statute_not_allowlisted', severity: 'warn', message: 'Review authority.' }],
      attempts: 1,
    });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'custom', instruction: 'Make the request clearer.', acknowledgeWarnings: true }), { params: Promise.resolve({ id: 'dispute-1' }) });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.letter).toContain('Example Creditor');
    expect(dbMock.update).toHaveBeenCalledOnce();
    expect(dbMock.insert).toHaveBeenCalledOnce();
    expect(recordLetterRevisionMock).not.toHaveBeenCalled();
  });

  it('returns 503 without saving when no LLM API key is configured', async () => {
    mockDisputeQueries();
    rewriteLetterMock.mockResolvedValue({ letter: dispute.letterContent, blocked: false, findings: [], attempts: 0, unavailable: true });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(503);
    expect((await response.json()).error).toContain('LLM');
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('returns before any AI call when the creditor cannot be verified', async () => {
    const letterContextSnapshot = JSON.stringify({ version: 1, reasonCodes: ['verification_required'], items: [{ id: 'item-1', kind: 'tradeline' }] });
    dbMock.select.mockReturnValue(queryChain([{ ...dispute, itemKind: 'tradeline', negativeItemId: null, creditorName: '[decryption-failed]', letterContextSnapshot }]));
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(
      new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter/rewrite', { method: 'POST', body: JSON.stringify({ mode: 'rewrite' }) }),
      { params: Promise.resolve({ id: 'dispute-1' }) },
    );
    expect(response.status).toBe(422);
    expect((await response.json()).error).toContain('The creditor on this letter cannot be read');
    expect(rewriteLetterMock).not.toHaveBeenCalled();
  });
});

describe('POST letter/rewrite never gives the provider a reported personal-info value', () => {
  const snapshot = (items: { id: string; kind: string }[]) => JSON.stringify({ version: 1, reasonCodes: ['verification_required'], items });
  const personal = { id: 'personal-1', kind: 'personal_info' };
  const tradeline = { id: 'item-1', kind: 'tradeline' };

  it('refuses to rewrite a saved letter that cannot be read, without calling the provider', async () => {
    mockDisputeQueries({ ...dispute, letterContent: `v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}` });
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });
    expect(response.status).toBe(422);
    expect((await response.json()).error).toContain('cannot be read');
    expect(rewriteLetterMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a single personal-info letter', { itemKind: 'personal_info', negativeItemId: null, letterContextSnapshot: snapshot([personal]), letterContent: 'Reported information: 42 Former Street' }],
    ['a legacy personal item kind', { itemKind: 'personal', negativeItemId: null, letterContextSnapshot: null, letterContent: 'Reported information: 42 Former Street' }],
    ['a combined letter that includes a personal-info item', { itemKind: 'tradeline', negativeItemId: null, letterContextSnapshot: snapshot([tradeline, personal]), letterContent: 'Example Creditor. Reported information: 42 Former Street' }],
    ['a value staff edited so it no longer matches', { itemKind: 'personal_info', negativeItemId: null, letterContextSnapshot: snapshot([personal]), letterContent: 'I never lived at 42 Former St.' }],
    ['a value that cannot be read', { itemKind: 'personal_info', negativeItemId: null, letterContextSnapshot: snapshot([personal]), letterContent: 'Reported information: [decryption-failed]' }],
    ['a letter with no snapshot and no tradeline, whose coverage is unknown', { itemKind: 'tradeline', negativeItemId: null, letterContextSnapshot: null, letterContent: 'Reported information: 42 Former Street' }],
    ['a letter with an unreadable snapshot and no tradeline', { itemKind: 'tradeline', negativeItemId: null, letterContextSnapshot: '{not json', letterContent: 'Reported information: 42 Former Street' }],
  ])('refuses %s before any AI call', async (_name, over) => {
    mockDisputeQueries({ ...dispute, ...over } as unknown as typeof dispute);

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'custom', instruction: 'Say I never lived at 42 Former Street' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(422);
    expect((await response.json()).error).toContain('Edit it by hand');
    expect(rewriteLetterMock.mock.calls).toEqual([]);
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  it('still rewrites a combined letter of tradelines only, sending exactly the saved text', async () => {
    const letterContent = 'Please investigate Example Creditor.';
    mockDisputeQueries({ ...dispute, itemKind: 'tradeline', negativeItemId: null, letterContent, letterContextSnapshot: snapshot([tradeline, { id: 'item-2', kind: 'tradeline' }]) } as unknown as typeof dispute);
    rewriteLetterMock.mockResolvedValue({ letter: 'x', blocked: true, findings: [], attempts: 1 });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(rewriteLetterMock.mock.calls.map(([params]) => params.currentLetter)).toEqual([letterContent]);
  });
});

describe('a rewrite stays the client’s own letter', () => {
  const header = 'Jane Sample\n100 Main St\nAlbany, NY 12207\n\nOctober 8, 2026\n\nExample Creditor\n1 Way\nBuffalo, NY 14201';
  const body = 'Re: Request\n\nPlease review Example Creditor.\n\nSincerely,\n\nJane Sample';

  it('keeps one signature and adds no enclosure list to a company letter', async () => {
    mockDisputeQueries({ ...dispute, letterContent: `${header}\n\n${body}`, escalationPath: 'collector' } as typeof dispute);
    dbMock.execute.mockResolvedValue({ rows: [{ ...dispute, sent_at: null, escalation_path: 'collector', letter_content: `${header}\n\n${body}`, reason_codes: dispute.reasonCodes, creditor_name: dispute.creditorName, account_number: dispute.accountNumber }] });
    rewriteLetterMock.mockResolvedValue({ letter: `${body}\nDispute Specialist\nTop Tier\n\nEnclosures:\n- Copy of ID`, blocked: false, findings: [], attempts: 1 });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect((await response.json()).letter).toBe(`${header}\n\n${body}`);
  });

  it('refuses to save a rewrite or a manual edit in the company’s voice', async () => {
    mockDisputeQueries({ ...dispute, letterContent: `${header}\n\n${body}` });
    const voiced = `${header}\n\nRe: Request\n\nOur firm writes for our client.\n\nSincerely,\n\nJane Sample`;
    rewriteLetterMock.mockResolvedValue({ letter: voiced.slice(header.length + 2), blocked: false, findings: [], attempts: 1 });

    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });
    const { saveDisputeLetter } = await import('@/lib/dispute-letter-workflow');
    dbMock.select.mockReturnValue(queryChain([{ revision: 1 }]));
    const manual = await saveDisputeLetter({ disputeId: 'dispute-1', content: voiced, source: 'manual', actorUserId: 'admin-1' } as Parameters<typeof saveDisputeLetter>[0]);

    expect(response.status).toBe(422);
    for (const result of [await response.json(), manual]) {
      expect(result.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'company_voice' })]));
    }
    expect(recordLetterRevisionMock).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });
});

describe('what a rewrite may not change', () => {
  const consumer = 'Jane Sample\n100 Main St\nAlbany, NY 12207';
  const identified = `${consumer}\nDate of Birth: 04/05/1990\nSSN (last 4): XXX-XX-6789`;
  const address = 'October 8, 2026\n\nExample Creditor\n1 Way\nBuffalo, NY 14201';
  const text = 'Re: Request\n\nPlease review Example Creditor.';
  const signature = 'Sincerely,\n\nJane Sample';
  const enclosed = 'Enclosures:\n- Copy of government-issued identification\n- Proof of current address';

  async function rewrite(stored: string, answer: string, escalationPath?: string) {
    mockDisputeQueries({ ...dispute, letterContent: stored, escalationPath } as typeof dispute);
    dbMock.execute.mockResolvedValue({ rows: [{ ...dispute, sent_at: null, escalation_path: escalationPath, letter_content: stored, reason_codes: dispute.reasonCodes, creditor_name: dispute.creditorName, account_number: dispute.accountNumber }] });
    rewriteLetterMock.mockResolvedValue({ letter: answer, blocked: false, findings: [], attempts: 1 });
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');
    const response = await POST(request({ mode: 'rewrite' }), { params: Promise.resolve({ id: 'dispute-1' }) });
    return (await response.json()).letter as string;
  }

  it('keeps the enclosure list of a bureau letter as it was, not the provider’s', async () => {
    const stored = `${identified}\n\n${address}\n\n${text}\n\n${signature}\n\n${enclosed}`;

    const letter = await rewrite(stored, `${text}\n\n${signature}\n\nEnclosures:\n- A bank statement\n- A police report`);

    expect(letter).toBe(stored);
  });

  it('keeps the enclosure list of a letter saved without its header', async () => {
    const stored = `${text}\n\n${signature}\n\n${enclosed}`;
    expect(await rewrite(stored, `${text}\n\n${signature}`)).toBe(stored);
  });

  it('adds no list to a bureau letter that had none', async () => {
    const stored = `${identified}\n\n${address}\n\n${text}\n\n${signature}`;

    expect(await rewrite(stored, `${text}\n\n${signature}\n\nEnclosures:\n- A police report`)).toBe(stored);
  });

  it('signs once after a closing the provider chose', async () => {
    const stored = `${consumer}\n\n${address}\n\n${text}\n\n${signature}`;

    const letter = await rewrite(stored, `${text}\n\nVery truly yours,\nJane Sample\nThank you`, 'collector');

    expect(letter).toBe(`${consumer}\n\n${address}\n\n${text}\n\nVery truly yours,\nJane Sample`);
  });

  it('signs above the list when the provider wrote a list and no closing', async () => {
    const list = 'Enclosures:\n- Copy of government-issued identification\n- Proof of current address';
    const stored = `${consumer}\n\n${address}\n\n${text}\n\n${signature}\n\n${list}`;

    expect(await rewrite(stored, `${text}\n\n${list}`)).toBe(stored);
  });

  it('drops the birth date and SSN lines of an older company letter', async () => {
    const stored = `${identified}\n\n${address}\n\n${text}\n\n${signature}`;

    const letter = await rewrite(stored, `${text}\n\n${signature}`, 'collector');

    expect(letter).toBe(`${consumer}\n\n${address}\n\n${text}\n\n${signature}`);
  });

  it('warns, without blocking, when a manual save or a revert keeps them in a company letter', async () => {
    const content = `${identified}\n\n${address}\n\n${text}\n\n${signature}`;
    dbMock.execute.mockResolvedValue({ rows: [{ ...dispute, sent_at: null, escalation_path: 'collector', letter_content: content, reason_codes: dispute.reasonCodes, creditor_name: dispute.creditorName, account_number: dispute.accountNumber }] });
    dbMock.select.mockReturnValue(queryChain([{ revision: 1 }]));
    const { saveDisputeLetter } = await import('@/lib/dispute-letter-workflow');

    for (const source of ['manual', 'revert']) {
      const result = await saveDisputeLetter({ disputeId: 'dispute-1', content, source, actorUserId: 'admin-1' } as Parameters<typeof saveDisputeLetter>[0]);
      expect(result).toMatchObject({ kind: 'warnings', findings: [expect.objectContaining({ code: 'identifiers_to_company', severity: 'warn' })] });
    }
    expect(dbMock.update).not.toHaveBeenCalled();
  });
});
