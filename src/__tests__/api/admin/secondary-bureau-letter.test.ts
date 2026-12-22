import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const mocks = vi.hoisted(() => ({
  requireCapability: vi.fn(),
  assertSubmissionAllowed: vi.fn(),
  recordSensitiveRead: vi.fn(),
  tryLoadLetterConsumerIdentity: vi.fn(),
  limit: vi.fn(),
  select: vi.fn(),
  write: vi.fn(),
}));
vi.mock('@/db/client', () => ({ db: { select: mocks.select, insert: mocks.write, update: mocks.write, transaction: mocks.write } }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: mocks.requireCapability }));
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ getRateLimitKey: () => 'k', sensitiveLimiter: { limit: mocks.limit } }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: mocks.recordSensitiveRead }));
vi.mock('@/lib/letter-consumer-identity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/letter-consumer-identity')>(),
  tryLoadLetterConsumerIdentity: mocks.tryLoadLetterConsumerIdentity,
}));
vi.mock('@/lib/disputes/create-and-submit', () => ({
  assertSubmissionAllowed: mocks.assertSubmissionAllowed,
  disputeRefusalResponse: (error: unknown) => (error instanceof Error && error.message === 'refused'
    ? NextResponse.json({ error: 'The Cancellation Window is still open', code: 'CANCELLATION_WINDOW_OPEN' }, { status: 409 })
    : (error as { response?: Response } | null)?.response ?? null),
}));

const identity = { fullName: 'Pat Doe', streetAddress: '1 Test St', city: 'Austin', state: 'TX', zip: '78701' };

async function download(query = 'bureau=ars&type=freeze', headers: Record<string, string> = {}) {
  const { GET } = await import('@/app/api/workspace/clients/[id]/secondary-bureau-freezes/letter/route');
  return GET(
    new NextRequest(`http://localhost/api/workspace/clients/c-1/secondary-bureau-freezes/letter?${query}`, { headers }),
    { params: Promise.resolve({ id: 'c-1' }) },
  );
}

describe('GET /api/workspace/clients/[id]/secondary-bureau-freezes/letter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireCapability.mockResolvedValue({ id: 'staff-1' });
    mocks.limit.mockResolvedValue({ success: true });
    mocks.assertSubmissionAllowed.mockResolvedValue({ engagementId: 'e-1' });
    mocks.tryLoadLetterConsumerIdentity.mockResolvedValue({ ok: true, identity });
    mocks.select.mockImplementation(() => ({ from: () => queryChain([{ id: 'c-1' }]) }));
  });

  it('downloads the PDF after auditing the read, and writes nothing', async () => {
    const response = await download();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="ars-freeze-letter.pdf"');
    expect(Buffer.from((await response.arrayBuffer()).slice(0, 5)).toString()).toBe('%PDF-');
    expect(mocks.recordSensitiveRead).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'client_record', clientId: 'c-1', actorUserId: 'staff-1' }));
    expect(mocks.recordSensitiveRead.mock.invocationCallOrder[0]).toBeLessThan(mocks.tryLoadLetterConsumerIdentity.mock.invocationCallOrder[0]);
    expect(mocks.assertSubmissionAllowed).toHaveBeenCalledWith({ clientId: 'c-1', serviceEngagementId: null });
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(['disputes:read', 'clients:read', 'disputes:write'])('requires %s', async (missing) => {
    mocks.requireCapability.mockImplementation(async (capability: string) => (capability === missing ? null : { id: 'staff-1' }));
    expect((await download()).status).toBe(403);
    expect(mocks.tryLoadLetterConsumerIdentity).not.toHaveBeenCalled();
  });

  it('refuses a cross-site request', async () => {
    expect((await download(undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  });

  it.each(['bureau=experian&type=freeze', 'bureau=ars&type=other', 'bureau=ars'])('rejects %s', async (query) => {
    expect((await download(query)).status).toBe(400);
  });

  it('returns the gate refusal and reads no identity', async () => {
    mocks.assertSubmissionAllowed.mockRejectedValue(new Error('refused'));
    const response = await download();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CANCELLATION_WINDOW_OPEN');
    expect(mocks.tryLoadLetterConsumerIdentity).not.toHaveBeenCalled();
  });

  it.each(['assertSubmissionAllowed', 'recordSensitiveRead'] as const)('fails closed when %s errors', async (name) => {
    mocks[name].mockRejectedValue(new Error('down'));
    expect((await download()).status).toBe(500);
    expect(mocks.tryLoadLetterConsumerIdentity).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing or archived client', async () => {
    mocks.select.mockImplementation(() => ({ from: () => queryChain([]) }));
    expect((await download()).status).toBe(404);
  });

  it('says what is missing from an incomplete identity', async () => {
    mocks.tryLoadLetterConsumerIdentity.mockResolvedValue({
      ok: false, error: { message: 'Client address is required before generating a letter', code: 'LETTER_IDENTITY_INCOMPLETE', missing: ['zip'] },
    });
    const response = await download();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Client address is required before generating a letter', code: 'LETTER_IDENTITY_INCOMPLETE', missing: ['zip'] });
  });
});

describe('secondary bureau opt-out letters and several engagements', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireCapability.mockResolvedValue({ id: 'staff-1' });
    mocks.limit.mockResolvedValue({ success: true });
    mocks.tryLoadLetterConsumerIdentity.mockResolvedValue({ ok: true, identity });
    mocks.select.mockImplementation(() => ({ from: () => queryChain([{ id: 'c-1' }]) }));
  });

  it.each(['lexisnexis', 'innovis'])('prints an opt-out letter for %s', async (bureau) => {
    expect((await download(`bureau=${bureau}&type=opt_out`)).status).toBe(200);
  });

  it.each(['chexsystems', 'ews', 'corelogic', 'ars', 'sagestream'])('refuses an opt-out letter for %s', async (bureau) => {
    const response = await download(`bureau=${bureau}&type=opt_out`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'Opt-out wording not confirmed for this agency' });
    expect(mocks.tryLoadLetterConsumerIdentity).not.toHaveBeenCalled();
  });

  it('says why when the client has several active engagements', async () => {
    mocks.assertSubmissionAllowed.mockRejectedValue(Object.assign(new Error('several'), {
      response: NextResponse.json({ error: 'A service engagement is required to record a submission', code: 'ENGAGEMENT_REQUIRED' }, { status: 409 }),
    }));
    const response = await download();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/more than one active credit restoration engagement/);
  });
});
