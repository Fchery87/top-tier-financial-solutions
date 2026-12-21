import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
}));

const requireCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/client', () => ({
  db: dbMock,
}));

vi.mock('@/lib/admin-session', () => ({
  requireCapability: requireCapabilityMock,
}));

describe('POST /api/workspace/evidence-packets', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue({ id: 'staff-1', email: 'staff@example.com', role: 'staff' });
  });

  it('creates an evidence packet for a client dispute claim from owned documents and confirmations', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const created = [{
      id: 'packet-1',
      clientId: 'client-1',
      disputeId: 'dispute-1',
      claimType: 'verification_required',
      documentIds: JSON.stringify(['doc-1']),
      confirmations: JSON.stringify([{ key: 'client_authorized_review', confirmed: true }]),
      createdById: 'staff-1',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }];

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', userId: 'user-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1' }]) }) }) })
      // client_identity_documents (the one documents table since the legacy table was retired).
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'doc-1', clientId: 'client-1', documentType: 'other', evidenceType: 'correspondence', fileName: 'doc-1.pdf', fileUrl: 'client-documents/client-1/other/doc-1.pdf', fileSize: 1, uploadedByKind: 'client', reviewStatus: 'accepted', notes: null, createdAt: new Date('2026-01-01T00:00:00.000Z') }]) }) });
    dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(created) }) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        dispute_id: 'dispute-1',
        claim_type: 'verification_required',
        document_ids: ['doc-1'],
        confirmations: [{ key: 'client_authorized_review', confirmed: true }],
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:write');
    expect(body).toMatchObject({
      id: 'packet-1',
      client_id: 'client-1',
      dispute_id: 'dispute-1',
      claim_type: 'verification_required',
      state: 'complete',
      created_by_id: 'staff-1',
      document_ids: ['doc-1'],
      confirmations: [{ key: 'client_authorized_review', confirmed: true }],
    });
  }, 30000);

  it('creates a high-risk evidence packet that waits for client confirmation', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const created = [{
      id: 'packet-high',
      clientId: 'client-1',
      disputeId: 'dispute-1',
      claimType: 'identity_theft',
      documentIds: JSON.stringify(['doc-1']),
      confirmations: JSON.stringify([{ key: 'client_authorized_review', confirmed: true }]),
      createdById: 'staff-1',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }];

    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', userId: 'user-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1' }]) }) }) })
      // client_identity_documents (the one documents table since the legacy table was retired).
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'doc-1', clientId: 'client-1', documentType: 'other', evidenceType: 'correspondence', fileName: 'doc-1.pdf', fileUrl: 'client-documents/client-1/other/doc-1.pdf', fileSize: 1, uploadedByKind: 'client', reviewStatus: 'accepted', notes: null, createdAt: new Date('2026-01-01T00:00:00.000Z') }]) }) });
    dbMock.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(created) }) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        dispute_id: 'dispute-1',
        claim_type: 'identity_theft',
        document_ids: ['doc-1'],
        confirmations: [{ key: 'client_authorized_review', confirmed: true }],
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body).toMatchObject({
      id: 'packet-high',
      state: 'awaiting_client_confirmation',
      confirmations: [{ key: 'client_authorized_review', confirmed: true }],
    });
  }, 30000);

  it('rejects a high-risk evidence packet when staff supplies the factual confirmation', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        dispute_id: 'dispute-1',
        claim_type: 'identity_theft',
        document_ids: ['doc-1'],
        confirmations: [
          { key: 'client_authorized_review', confirmed: true },
          { key: 'client_factual_claim_confirmed', confirmed: true },
        ],
      }),
    }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({ error: 'Staff cannot record the client factual confirmation' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  }, 30000);

  it('rejects evidence documents owned by another client', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', userId: 'user-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1' }]) }) }) })
      // A document of another client is never evidence for this one.
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'doc-2', clientId: 'client-2', documentType: 'other', evidenceType: 'correspondence', fileName: 'doc-2.pdf', fileUrl: 'client-documents/client-2/other/doc-2.pdf', fileSize: 1, uploadedByKind: 'client', reviewStatus: 'accepted', notes: null, createdAt: new Date('2026-01-01T00:00:00.000Z') }]) }) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        dispute_id: 'dispute-1',
        claim_type: 'verification_required',
        document_ids: ['doc-2'],
        confirmations: [{ key: 'client_authorized_review', confirmed: true }],
      }),
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Evidence packet documents must belong to the client',
    });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['pending_review', 201],
    ['accepted', 201],
    ['rejected', 400],
  ] as const)('takes a new upload from the one documents table when it is %s', async (reviewStatus, status) => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    dbMock.select
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'client-1', userId: 'user-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{
        id: 'new-doc', clientId: 'client-1', documentType: 'correspondence', evidenceType: null, fileName: 'letter.pdf',
        fileUrl: 'client-documents/client-1/correspondence/letter.pdf', fileSize: 1, uploadedByKind: 'client',
        reviewStatus, notes: null, createdAt: new Date('2026-11-01T00:00:00.000Z'),
      }]) }) });
    dbMock.insert.mockReturnValue({ values: vi.fn().mockImplementation((row: Record<string, unknown>) => ({ returning: vi.fn().mockResolvedValue([row]) })) });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        dispute_id: 'dispute-1',
        claim_type: 'verification_required',
        document_ids: ['new-doc'],
        confirmations: [{ key: 'client_authorized_review', confirmed: true }],
      }),
    }));

    expect(response.status).toBe(status);
  });

  it('lists packets scoped to the requested client and dispute', async () => {
    const { GET } = await import('@/app/api/workspace/evidence-packets/route');
    dbMock.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue([{
            id: 'packet-1',
            clientId: 'client-1',
            disputeId: 'dispute-1',
            claimType: 'verification_required',
            documentIds: JSON.stringify(['doc-1']),
            confirmations: JSON.stringify([{ key: 'client_authorized_review', confirmed: true }]),
            createdById: 'staff-1',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          }]),
        }),
      }),
    });

    const response = await GET(new NextRequest(
      'http://localhost/api/workspace/evidence-packets?client_id=client-1&dispute_id=dispute-1',
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      packets: [expect.objectContaining({
        id: 'packet-1',
        client_id: 'client-1',
        dispute_id: 'dispute-1',
        state: 'complete',
        created_by_id: 'staff-1',
      })],
    });
    expect(requireCapabilityMock).toHaveBeenCalledWith('disputes:read');
  });

  function limitRows(rows: unknown[]) {
    return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }) };
  }

  it('links a high-risk packet to the disputed item after checking the item belongs to the client', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const values = vi.fn().mockImplementation((row: Record<string, unknown>) => ({ returning: vi.fn().mockResolvedValue([row]) }));
    dbMock.select
      .mockReturnValueOnce(limitRows([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce(limitRows([{ id: 'inq-1', clientId: 'client-1' }]))
      // client_identity_documents (the one documents table since the legacy table was retired).
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'doc-1', clientId: 'client-1', documentType: 'other', evidenceType: 'correspondence', fileName: 'doc-1.pdf', fileUrl: 'client-documents/client-1/other/doc-1.pdf', fileSize: 1, uploadedByKind: 'client', reviewStatus: 'accepted', notes: null, createdAt: new Date('2026-01-01T00:00:00.000Z') }]) }) });
    dbMock.insert.mockReturnValue({ values });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        item_kind: 'inquiry',
        item_id: 'inq-1',
        claim_type: 'unauthorized_inquiry',
        document_ids: ['doc-1'],
      }),
    }));

    expect(response.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ itemKind: 'inquiry', itemId: 'inq-1', disputeId: null }));
    await expect(response.json()).resolves.toMatchObject({ item_kind: 'inquiry', item_id: 'inq-1', state: 'awaiting_client_confirmation' });
  });

  const DOC_ROW = { id: 'doc-1', clientId: 'client-1', documentType: 'other', evidenceType: 'correspondence', fileName: 'doc-1.pdf', fileUrl: 'client-documents/client-1/other/doc-1.pdf', fileSize: 1, uploadedByKind: 'client', reviewStatus: 'accepted', notes: null, createdAt: new Date('2026-01-01T00:00:00.000Z') };

  it.each(['personal_info', 'personal'])('links a packet to a round-0 personal-information dispute item given as %s', async (itemKind) => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const values = vi.fn().mockImplementation((row: Record<string, unknown>) => ({ returning: vi.fn().mockResolvedValue([row]) }));
    dbMock.select
      .mockReturnValueOnce(limitRows([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1' }]) }) }) })
      .mockReturnValueOnce(limitRows([{ id: 'pi-1', clientId: 'client-1' }]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([DOC_ROW]) }) });
    dbMock.insert.mockReturnValue({ values });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1', dispute_id: 'dispute-1', item_kind: itemKind, item_id: 'pi-1',
        claim_type: 'not_mine', document_ids: ['doc-1'],
      }),
    }));

    expect(response.status).toBe(201);
    // The stored enum value is still `personal`; the response speaks the canonical vocabulary.
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ itemKind: 'personal', itemId: 'pi-1', disputeId: 'dispute-1' }));
    await expect(response.json()).resolves.toMatchObject({ item_kind: 'personal_info', item_id: 'pi-1' });
  });

  it('links a secondary-bureau dispute packet to the dispute only', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const values = vi.fn().mockImplementation((row: Record<string, unknown>) => ({ returning: vi.fn().mockResolvedValue([row]) }));
    dbMock.select
      .mockReturnValueOnce(limitRows([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'dispute-1' }]) }) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([DOC_ROW]) }) });
    dbMock.insert.mockReturnValue({ values });

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1', dispute_id: 'dispute-1', item_kind: 'secondary_bureau', item_id: 'lexisnexis',
        claim_type: 'verification_required', document_ids: ['doc-1'], confirmations: [{ key: 'client_authorized_review', confirmed: true }],
      }),
    }));

    expect(response.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ itemKind: null, itemId: null, disputeId: 'dispute-1' }));
  });

  it('refuses a secondary-bureau link with no dispute_id, instead of silently dropping the association', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1', item_kind: 'secondary_bureau', item_id: 'lexisnexis',
        claim_type: 'verification_required', document_ids: ['doc-1'], confirmations: [{ key: 'client_authorized_review', confirmed: true }],
      }),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('dispute_id') });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses a secondary-bureau link naming an unknown bureau', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client-1', item_kind: 'secondary_bureau', item_id: 'nobody', claim_type: 'verification_required' }),
    }));
    expect(response.status).toBe(400);
  });

  it('answers 404 when dispute_id is not one of this client\'s disputes', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    dbMock.select
      .mockReturnValueOnce(limitRows([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce(limitRows([]));

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client-1', dispute_id: 'someone-elses', claim_type: 'verification_required', document_ids: [] }),
    }));

    expect(response.status).toBe(404);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses an item that belongs to another client', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');
    dbMock.select
      .mockReturnValueOnce(limitRows([{ id: 'client-1', userId: 'user-1' }]))
      .mockReturnValueOnce(limitRows([]));

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({
        client_id: 'client-1',
        item_kind: 'tradeline',
        item_id: 'neg-of-client-2',
        claim_type: 'not_mine',
        document_ids: ['doc-1'],
      }),
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'The disputed item does not belong to the client' });
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('refuses an item kind without an item id', async () => {
    const { POST } = await import('@/app/api/workspace/evidence-packets/route');

    const response = await POST(new NextRequest('http://localhost/api/workspace/evidence-packets', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client-1', item_kind: 'tradeline', claim_type: 'not_mine', document_ids: ['doc-1'] }),
    }));

    expect(response.status).toBe(400);
    expect(dbMock.insert).not.toHaveBeenCalled();
  });

  it('lists an item\'s packets with each claim\'s confirmation state', async () => {
    const { GET } = await import('@/app/api/workspace/evidence-packets/route');
    const row = {
      clientId: 'client-1',
      disputeId: null,
      itemKind: 'tradeline',
      itemId: 'neg-1',
      documentIds: JSON.stringify(['doc-1']),
      createdById: 'staff-1',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    dbMock.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue([
            { ...row, id: 'packet-1', claimType: 'not_mine', confirmations: JSON.stringify([]) },
            { ...row, id: 'packet-2', claimType: 'never_late', confirmations: JSON.stringify([{ key: 'client_factual_claim_confirmed', confirmed: true }]) },
            { ...row, id: 'packet-other-item', itemId: 'neg-2', claimType: 'fraud', confirmations: JSON.stringify([]) },
          ]),
        }),
      }),
    });

    const response = await GET(new NextRequest(
      'http://localhost/api/workspace/evidence-packets?client_id=client-1&item_kind=tradeline&item_id=neg-1',
    ));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.packets.map((packet: { id: string }) => packet.id)).toEqual(['packet-1', 'packet-2']);
    expect(body.claims).toEqual({
      not_mine: { state: 'awaiting_client_confirmation', packetId: 'packet-1' },
      never_late: { state: 'confirmed', packetId: 'packet-2' },
    });
  });
});
