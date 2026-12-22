vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  delete: vi.fn(),
  transaction: vi.fn(),
}));
const requireCapabilityMock = vi.hoisted(() => vi.fn());
const saveDisputeLetterMock = vi.hoisted(() => vi.fn());
const rewriteLetterMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/dispute-letter-workflow', () => ({ saveDisputeLetter: saveDisputeLetterMock }));
vi.mock('@/lib/letter-rewriter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/letter-rewriter')>()),
  rewriteLetter: rewriteLetterMock,
}));
vi.mock('@/lib/report-view/effective-items', () => ({ loadEffectiveNegativeItems: vi.fn(async () => []) }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

const sentDispute = {
  id: 'dispute-1',
  clientId: 'client-1',
  negativeItemId: null,
  letterContent: 'Letter that was already mailed to the bureau.',
  status: 'sent',
  sentAt: new Date('2026-07-01T00:00:00Z'),
  reasonCodes: JSON.stringify(['verification_required']),
  creditorName: 'Acme Bank',
  accountNumber: '****1234',
  bureau: 'experian',
  letterContextSnapshot: null,
};

function selectReturning(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  };
}

function expectNoLetterWrites() {
  expect(dbMock.update).not.toHaveBeenCalled();
  expect(dbMock.insert).not.toHaveBeenCalled();
  expect(dbMock.delete).not.toHaveBeenCalled();
  expect(dbMock.transaction).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  requireCapabilityMock.mockResolvedValue({ id: 'operator-1', email: 'operator@example.com', role: 'staff' });
});

describe('already-sent disputes reject Letter Studio writes with 409 and leave letter_content unchanged', () => {
  it('PUT /letter uses the same revision and immutability checks', async () => {
    dbMock.select.mockReturnValueOnce(selectReturning([sentDispute]));
    saveDisputeLetterMock.mockResolvedValue({ kind: 'immutable' });
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/letter/route');
    const response = await PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter', {
      method: 'PUT', body: JSON.stringify({ letterContent: 'My edit', expectedRevision: 3 }),
    }), { params: Promise.resolve({ id: 'dispute-1' }) });
    expect(response.status).toBe(409);
    expect(saveDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      disputeId: 'dispute-1', content: 'My edit', source: 'manual', expectedRevision: 3,
    }));
    expectNoLetterWrites();
  });

  it('PUT /api/workspace/disputes/[id] maps the workflow immutable result to 409', async () => {
    dbMock.select.mockReturnValueOnce(selectReturning([sentDispute]));
    saveDisputeLetterMock.mockResolvedValue({ kind: 'immutable' });
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');

    const response = await PUT(new NextRequest('http://localhost/api/workspace/disputes/dispute-1', {
      method: 'PUT',
      body: JSON.stringify({ letterContent: 'Edited after sending.' }),
    }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This letter is immutable' });
    expect(saveDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      disputeId: 'dispute-1', content: 'Edited after sending.', source: 'manual',
    }));
    expectNoLetterWrites();
  });

  it('POST letter/rewrite returns 409 early for a sent dispute without calling the rewriter or saving', async () => {
    dbMock.select.mockReturnValueOnce(selectReturning([sentDispute]));
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter/rewrite', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rewrite' }),
    }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/already been sent/);
    expect(rewriteLetterMock).not.toHaveBeenCalled();
    expect(saveDisputeLetterMock).not.toHaveBeenCalled();
    expectNoLetterWrites();
  });

  it('POST letter/rewrite maps a race (sent between read and save) to 409', async () => {
    dbMock.select.mockReturnValueOnce(selectReturning([{ ...sentDispute, status: 'draft', sentAt: null, negativeItemId: 'item-1' }]));
    rewriteLetterMock.mockResolvedValue({ blocked: false, letter: 'Rewritten body.', findings: [], attempts: 1 });
    saveDisputeLetterMock.mockResolvedValue({ kind: 'immutable' });
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/rewrite/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter/rewrite', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rewrite' }),
    }), { params: Promise.resolve({ id: 'dispute-1' }) });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This letter is immutable' });
    expect(saveDisputeLetterMock).toHaveBeenCalledTimes(1);
    expectNoLetterWrites();
  });

  it('POST letter/revisions/[revisionId]/revert maps the workflow immutable result to 409', async () => {
    dbMock.select.mockReturnValueOnce(selectReturning([
      { id: 'revision-1', disputeId: 'dispute-1', content: 'Earlier letter.' },
    ]));
    saveDisputeLetterMock.mockResolvedValue({ kind: 'immutable' });
    const { POST } = await import('@/app/api/workspace/disputes/[id]/letter/revisions/[revisionId]/revert/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/disputes/dispute-1/letter/revisions/revision-1/revert', {
      method: 'POST',
      body: JSON.stringify({ expectedRevision: 2 }),
    }), { params: Promise.resolve({ id: 'dispute-1', revisionId: 'revision-1' }) });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This letter is immutable' });
    expect(saveDisputeLetterMock).toHaveBeenCalledWith(expect.objectContaining({
      disputeId: 'dispute-1', content: 'Earlier letter.', source: 'revert',
    }));
    expectNoLetterWrites();
  });
});
