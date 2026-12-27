import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({ listCharges: vi.fn(), reviewCharge: vi.fn(), recordLetterProof: vi.fn() }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/deletion-charge-store', () => storeMock);
const roundStoreMock = vi.hoisted(() => ({ createRoundDraft: vi.fn() }));
vi.mock('@/lib/round-invoice-store', () => roundStoreMock);
const sensitiveReadMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: sensitiveReadMock }));

const clientContext = { params: Promise.resolve({ id: 'client-1' }) };
const chargeContext = { params: Promise.resolve({ id: 'dc1' }) };
const json = (method: string, body: unknown) =>
  new NextRequest('http://localhost/x', { method, body: JSON.stringify(body), headers: { 'x-forwarded-for': '9.9.9.9' } });
// Real PDF magic bytes: the route checks the content against the declared type.
const pdf = () => new File([new TextEncoder().encode('%PDF-1.7 letter')], 'letter.pdf', { type: 'application/pdf' });
function letterRequest(fields: { file?: File | null; engagementId?: string; items?: string }) {
  const form = new FormData();
  if (fields.file !== null) form.set('file', fields.file ?? pdf());
  form.set('engagementId', fields.engagementId ?? 'e1');
  if (fields.items !== undefined) form.set('items', fields.items);
  return new NextRequest('http://localhost/x', { method: 'POST', body: form });
}

describe('deletion charge routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses every route without billing:client', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const list = await import('@/app/api/workspace/clients/[id]/deletion-charges/route');
    const letter = await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route');
    const review = await import('@/app/api/workspace/deletion-charges/[id]/route');
    expect((await list.GET(new Request('http://localhost/x'), clientContext)).status).toBe(403);
    expect((await letter.POST(letterRequest({ items: '[{"disputeId":"d1"}]' }), clientContext)).status).toBe(403);
    expect((await review.PATCH(json('PATCH', { clientId: 'client-1', action: 'verify' }), chargeContext)).status).toBe(403);
    expect(requireCapabilityMock).toHaveBeenCalledTimes(3);
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:client');
    expect(storeMock.listCharges).not.toHaveBeenCalled();
    expect(storeMock.reviewCharge).not.toHaveBeenCalled();
    expect(storeMock.recordLetterProof).not.toHaveBeenCalled();
  });

  it('lists charges for the client', async () => {
    storeMock.listCharges.mockResolvedValue([{ id: 'dc1' }]);
    const { GET } = await import('@/app/api/workspace/clients/[id]/deletion-charges/route');
    const response = await GET(new Request('http://localhost/x'), clientContext);
    expect(storeMock.listCharges).toHaveBeenCalledWith('client-1');
    await expect(response.json()).resolves.toEqual({ charges: [{ id: 'dc1' }] });
  });

  it('PATCH passes the actor and ip and returns the new status', async () => {
    storeMock.reviewCharge.mockResolvedValue({ result: 'updated', status: 'verified', roundReady: true, engagementId: 'e1', round: 1 });
    roundStoreMock.createRoundDraft.mockResolvedValue({ result: 'created', invoiceId: 'inv-1', totalCents: 100 });
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    const response = await PATCH(json('PATCH', { clientId: 'client-1', action: 'verify', acknowledgedFlag: true, confirmedDifferentFrom: ['dc-prev'] }), chargeContext);
    expect(storeMock.reviewCharge).toHaveBeenCalledWith(expect.objectContaining({
      chargeId: 'dc1', clientId: 'client-1', action: 'verify', acknowledgedFlag: true, confirmedDifferentFrom: ['dc-prev'], actorUserId: adminUser.id, ipAddress: '9.9.9.9',
    }));
    await expect(response.json()).resolves.toEqual({ status: 'verified', draft_invoice_id: 'inv-1' });
  });

  it('PATCH returns 409 POSSIBLE_DUPLICATE_CHARGE with the other charge details in snake_case', async () => {
    const detectedAt = new Date('2026-03-01T12:00:00.000Z');
    storeMock.reviewCharge.mockResolvedValue({
      result: 'rejected',
      status: 409,
      code: 'POSSIBLE_DUPLICATE_CHARGE',
      error: 'This client already has a deletion charge for this account at this bureau.',
      possibleDuplicates: [{
        id: 'dc-prev',
        round: 1,
        status: 'invoiced',
        creditorName: 'Midland Credit',
        accountNumberMasked: '****1234',
        detectedAt,
      }],
    });
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    const response = await PATCH(json('PATCH', { clientId: 'client-1', action: 'verify', acknowledgedFlag: true }), chargeContext);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      code: 'POSSIBLE_DUPLICATE_CHARGE',
      error: 'This client already has a deletion charge for this account at this bureau.',
      possible_duplicates: [{
        id: 'dc-prev',
        round: 1,
        status: 'invoiced',
        creditor_name: 'Midland Credit',
        account_number_masked: '****1234',
        detected_at: detectedAt.toISOString(),
      }],
    });
    expect(sensitiveReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'client_record', clientId: 'client-1', actorUserId: adminUser.id }));

    // No audit entry, no details.
    sensitiveReadMock.mockRejectedValueOnce(new Error('audit down'));
    const failed = await PATCH(json('PATCH', { clientId: 'client-1', action: 'verify', acknowledgedFlag: true }), chargeContext);
    expect(failed.status).toBe(500);
    expect(JSON.stringify(await failed.json())).not.toMatch(/Midland|1234|audit down/);
  });

  it('PATCH passes chosenItemType through and ignores any amount sent in the request body', async () => {
    storeMock.reviewCharge.mockResolvedValue({ result: 'updated', status: 'verified', roundReady: false, engagementId: 'e1', round: 1 });
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    const response = await PATCH(json('PATCH', {
      clientId: 'client-1',
      action: 'verify',
      acknowledgedFlag: true,
      chosenItemType: 'charge_off',
      amountCents: 1,
      amount: 1,
    }), chargeContext);
    expect(response.status).toBe(200);
    expect(storeMock.reviewCharge).toHaveBeenCalledWith(expect.objectContaining({
      chargeId: 'dc1',
      clientId: 'client-1',
      action: 'verify',
      acknowledgedFlag: true,
      chosenItemType: 'charge_off',
    }));
    const passed = storeMock.reviewCharge.mock.calls[0][0];
    expect(passed).not.toHaveProperty('amountCents');
    expect(passed).not.toHaveProperty('amount');
  });

  it('PATCH rejects an invalid chosenItemType before calling the store', async () => {
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    expect((await PATCH(json('PATCH', { clientId: 'client-1', action: 'verify', chosenItemType: 'not_a_type' }), chargeContext)).status).toBe(400);
    expect(storeMock.reviewCharge).not.toHaveBeenCalled();
  });

  it.each([
    ['INVALID_TRANSITION', 409],
    ['REASON_REQUIRED', 400],
    ['ACKNOWLEDGEMENT_REQUIRED', 400],
    ['ITEM_TYPE_REQUIRED', 400],
    ['ITEM_TYPE_NOT_ALLOWED', 400],
    ['PROOF_REPORT_NOT_APPROVED', 409],
    ['CHARGE_NOT_FOUND', 404],
  ])('PATCH maps %s to %i', async (code, status) => {
    storeMock.reviewCharge.mockResolvedValue({ result: 'rejected', status, code, error: 'nope' });
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    const response = await PATCH(json('PATCH', { clientId: 'client-1', action: 'reject' }), chargeContext);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ code });
  });

  it('PATCH rejects an invalid body before the store', async () => {
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    expect((await PATCH(json('PATCH', { clientId: 'client-1', action: 'waive' }), chargeContext)).status).toBe(400);
    expect(storeMock.reviewCharge).not.toHaveBeenCalled();
  });

  it('letter POST rejects a missing file and an empty items list before the store', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route');
    expect((await POST(letterRequest({ file: null, items: '[{"disputeId":"d1"}]' }), clientContext)).status).toBe(400);
    expect((await POST(letterRequest({ items: '[]' }), clientContext)).status).toBe(400);
    expect((await POST(letterRequest({ items: 'not json' }), clientContext)).status).toBe(400);
    expect((await POST(letterRequest({}), clientContext)).status).toBe(400);
    expect(storeMock.recordLetterProof).not.toHaveBeenCalled();
  });

  it('letter POST rejects an unsupported file type before the store', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route');
    const gif = new File([new Uint8Array([1])], 'x.gif', { type: 'image/gif' });
    expect((await POST(letterRequest({ file: gif, items: '[{"disputeId":"d1"}]' }), clientContext)).status).toBe(400);
    expect(storeMock.recordLetterProof).not.toHaveBeenCalled();
  });

  it('letter POST records proof and maps store refusals', async () => {
    storeMock.recordLetterProof.mockResolvedValue({ result: 'created', created: 2, needsReview: 1, skipped: [] });
    const { POST } = await import('@/app/api/workspace/clients/[id]/deletion-charges/letter/route');
    const response = await POST(letterRequest({ items: '[{"disputeId":"d1"},{"disputeId":"d2"}]' }), clientContext);
    expect(response.status).toBe(201);
    expect(storeMock.recordLetterProof).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'client-1', engagementId: 'e1', items: [{ disputeId: 'd1' }, { disputeId: 'd2' }], actorUserId: adminUser.id,
    }));
    storeMock.recordLetterProof.mockResolvedValue({ result: 'rejected', status: 404, code: 'DISPUTE_NOT_FOUND', error: 'x' });
    expect((await POST(letterRequest({ items: '[{"disputeId":"d1"}]' }), clientContext)).status).toBe(404);
    storeMock.recordLetterProof.mockResolvedValue({ result: 'rejected', status: 409, code: 'BASELINE_REPORT_UNDER_REVIEW', error: 'awaiting review' });
    const held = await POST(letterRequest({ items: '[{"disputeId":"d1"}]' }), clientContext);
    expect(held.status).toBe(409);
    expect(await held.json()).toEqual({ code: 'BASELINE_REPORT_UNDER_REVIEW', error: 'awaiting review' });
  });
});
