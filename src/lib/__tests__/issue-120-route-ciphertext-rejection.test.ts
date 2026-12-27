// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clients,
  consultationRequests,
  disputes,
  invoiceLineItems,
  invoicePayments,
  invoices,
  messageThreads,
  messages,
  serviceEngagements,
  servicesRenderedEvents,
} from '@/db/schema';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';
import { DECRYPTION_FAILED } from '@/lib/db-encryption';
import { createTableDb } from '@/__tests__/fixtures/table-db';

const KEY_1 = '11'.repeat(32);

const originalEnv = {
  keyring: process.env.ENCRYPTION_KEYRING,
  activeKeyId: process.env.ENCRYPTION_ACTIVE_KEY_ID,
  legacyKey: process.env.ENCRYPTION_KEY,
};

const holder = vi.hoisted(() => ({
  db: null as unknown,
  portalUser: { id: 'portal-user-1' } as { id: string } | null,
  loggedEvents: [] as Array<Record<string, unknown>>,
  uploadToR2Calls: 0,
  saveDisputeLetterCalls: 0,
}));

vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com', role: 'admin' }) }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: async () => holder.portalUser }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: async () => 'client-1' }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: async () => undefined }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: async () => undefined }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: async () => 1 }));
vi.mock('@/lib/r2-storage', () => ({
  uploadToR2: async () => {
    holder.uploadToR2Calls += 1;
    return { key: 'r2/key', size: 10 };
  },
  deleteFromR2: async () => undefined,
}));
vi.mock('@/lib/dispute-letter-workflow', () => ({
  saveDisputeLetter: async () => {
    holder.saveDisputeLetterCalls += 1;
    return { kind: 'saved', revision: 1, updatedAt: new Date().toISOString(), findings: [] };
  },
}));
vi.mock('@/lib/client-requests/hooks', () => ({
  onDocumentUploaded: async () => undefined,
  onDocumentAccepted: async () => undefined,
  onDocumentRejected: async () => undefined,
  onAgreementCancelled: async () => undefined,
  onAgreementExpired: async () => undefined,
  onCreditReportImported: async () => undefined,
}));
vi.mock('@/lib/billing-facts', () => ({
  loadPayableFacts: async () => ({
    clientId: 'client-1',
    gateRecords: [],
    facts: {
      engagementId: 'eng-1',
      serviceType: 'credit_audit',
      blockingGateChecks: [],
      hasServicesRenderedEvent: true,
      invoiceLines: null,
      engagement: { status: 'active', closureReason: null, salesChannel: null, servicePeriodEndsAt: null, resultsAchievedAt: null, resultsVerificationReportDate: null, resultsVerifiedAt: null },
      now: new Date('2026-12-26T00:00:00Z'),
    },
  }),
  lockEngagementBillingFacts: async () => ({
    status: 'active',
    closureReason: null,
    salesChannel: null,
    servicePeriodEndsAt: null,
    resultsAchievedAt: null,
    resultsVerificationReportDate: null,
    resultsVerifiedAt: null,
  }),
  qualifyingEventFor: () => 'credit_audit_delivered',
}));
vi.mock('@/lib/billing-readiness', () => ({
  decideInvoicePayable: () => ({ payable: true, blockers: [] }),
  describeBlocker: () => 'blocked',
}));
vi.mock('@/lib/client-fee-terms-store', () => ({
  loadLockedPrices: async () => ({ credit_audit: 9900 }),
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '127.0.0.1' }) }));
vi.mock('@/lib/server-logger', () => ({
  logServerEvent: (event: Record<string, unknown>) => { holder.loggedEvents.push(event); },
}));

beforeAll(() => {
  process.env.ENCRYPTION_KEYRING = JSON.stringify({ k1: KEY_1 });
  process.env.ENCRYPTION_ACTIVE_KEY_ID = 'k1';
  delete process.env.ENCRYPTION_KEY;
});

afterAll(() => {
  if (originalEnv.keyring === undefined) delete process.env.ENCRYPTION_KEYRING;
  else process.env.ENCRYPTION_KEYRING = originalEnv.keyring;
  if (originalEnv.activeKeyId === undefined) delete process.env.ENCRYPTION_ACTIVE_KEY_ID;
  else process.env.ENCRYPTION_ACTIVE_KEY_ID = originalEnv.activeKeyId;
  if (originalEnv.legacyKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEnv.legacyKey;
});

function makeTrackingStore() {
  const writes: Array<{ op: 'insert' | 'update'; table: unknown; values: Record<string, unknown> }> = [];
  const store = createTableDb((_table, rows) => rows);
  let failNextMessageInsert = false;

  const attachWriteMocks = (target: typeof store.db, committedWrites: typeof writes) => {
    target.insert = ((table: unknown) => ({
      values: (raw: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const batch = Array.isArray(raw) ? raw : [raw];
        if (failNextMessageInsert && table === messages) {
          const err = new Error('Simulated message insert failure');
          const failing = {
            returning: async () => { throw err; },
            onConflictDoNothing: () => ({ returning: async () => { throw err; } }),
            onConflictDoUpdate: () => ({ returning: async () => { throw err; } }),
            then: (_resolve: unknown, reject?: (e: unknown) => void) => (reject ? reject(err) : Promise.reject(err)),
          };
          return failing;
        }
        for (const row of batch) committedWrites.push({ op: 'insert', table, values: row });
        store.tables.set(table, [...(store.tables.get(table) ?? []), ...batch]);
        return {
          returning: async () => batch,
          onConflictDoNothing: () => ({ returning: async () => batch }),
          onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
            committedWrites.push({ op: 'update', table, values: set });
            return { returning: async () => [{ ...batch[0], ...set }] };
          },
          then: (resolve: (v: unknown) => void) => resolve(batch),
        };
      },
    })) as unknown as typeof store.db.insert;

    target.update = ((table: unknown) => ({
      set: (vals: Record<string, unknown>) => {
        committedWrites.push({ op: 'update', table, values: vals });
        const rows = (store.tables.get(table) ?? []).map((r) => ({ ...r, ...vals }));
        store.tables.set(table, rows);
        const result = {
          where: () => ({
            returning: async () => rows,
            then: (resolve: (v: unknown) => void) => resolve(rows),
          }),
          returning: async () => rows,
          then: (resolve: (v: unknown) => void) => resolve(rows),
        };
        return result;
      },
    })) as unknown as typeof store.db.update;
  };

  attachWriteMocks(store.db, writes);
  store.db.transaction = (async (callback: (tx: typeof store.db) => Promise<unknown>) => {
    // Snapshot tables & writes so a rollback restores state cleanly.
    const tableSnapshot = new Map<unknown, Array<Record<string, unknown>>>();
    for (const [k, v] of store.tables.entries()) tableSnapshot.set(k, [...v]);
    const writeCountBefore = writes.length;
    try {
      return await callback(store.db);
    } catch (error) {
      store.tables.clear();
      for (const [k, v] of tableSnapshot.entries()) store.tables.set(k, v);
      writes.length = writeCountBefore;
      throw error;
    }
  }) as unknown as typeof store.db.transaction;

  return {
    store,
    writes,
    setFailNextMessageInsert: (v: boolean) => { failNextMessageInsert = v; },
  };
}

function pngFile(name = 'id.png'): File {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  return new File([bytes], name, { type: 'image/png' });
}

function uploadRequest(url: string, fields: Record<string, string | File>): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return { formData: async () => form, headers: new Headers(), nextUrl: new URL(url) } as unknown as NextRequest;
}

describe('Item 2: every request entry point refuses pasted valid ciphertext, damaged envelopes, and [decryption-failed] with 400 before any write and without logging an error', () => {
  let validCiphertext: string;
  let damagedCiphertext: string;
  let tracker: ReturnType<typeof makeTrackingStore>;

  beforeEach(() => {
    validCiphertext = encrypt('another client secret')!;
    damagedCiphertext = validCiphertext.slice(0, -1);
    tracker = makeTrackingStore();
    holder.db = tracker.store.db;
    holder.portalUser = { id: 'portal-user-1' };
    holder.loggedEvents = [];
    holder.uploadToR2Calls = 0;
    holder.saveDisputeLetterCalls = 0;
  });

  function expectClean400(status: number, body: Record<string, unknown>) {
    expect(status).toBe(400);
    expect(typeof body.error).toBe('string');
    expect(String(body.error).length).toBeGreaterThan(0);
    expect(tracker.writes).toEqual([]);
    expect(holder.uploadToR2Calls).toBe(0);
    expect(holder.saveDisputeLetterCalls).toBe(0);
    expect(holder.loggedEvents.filter((e) => e.level === 'error')).toEqual([]);
  }

  it('POST /api/workspace/clients refuses pasted ciphertext in notes and client PII fields', async () => {
    const { POST } = await import('@/app/api/workspace/clients/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      for (const override of [{ notes: bad }, { first_name: bad }, { street_address: bad }]) {
        const res = await POST(new NextRequest('http://localhost/api/workspace/clients', {
          method: 'POST',
          body: JSON.stringify({ first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com', ...override }),
        }));
        expectClean400(res.status, await res.json());
      }
    }
  });

  it('PUT /api/workspace/clients/[id] refuses pasted ciphertext in notes and client PII fields', async () => {
    const { PUT } = await import('@/app/api/workspace/clients/[id]/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      for (const payload of [{ notes: bad }, { last_name: bad }, { city: bad }]) {
        const res = await PUT(new NextRequest('http://localhost/api/workspace/clients/client-1', {
          method: 'PUT',
          body: JSON.stringify(payload),
        }), { params: Promise.resolve({ id: 'client-1' }) });
        expectClean400(res.status, await res.json());
      }
    }
  });

  it('POST /api/workspace/leads/[id]/convert refuses a lead containing pasted ciphertext without writing a client', async () => {
    const leadId = '11111111-1111-4111-8111-111111111111';
    const { POST } = await import('@/app/api/workspace/leads/[id]/convert/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      tracker.store.tables.set(consultationRequests, [{
        id: leadId,
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        phoneNumber: null,
        message: bad,
        status: 'new',
      }]);
      tracker.store.tables.set(clients, []);
      const res = await POST(new NextRequest(`http://localhost/api/workspace/leads/${leadId}/convert`, {
        method: 'POST',
        body: JSON.stringify({ service_type: 'credit_restoration' }),
      }), { params: Promise.resolve({ id: leadId }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/clients/[id]/corrections refuses pasted ciphertext in reason and value', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/corrections/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      for (const override of [{ reason: bad }, { value: bad }]) {
        const res = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/corrections', {
          method: 'POST',
          body: JSON.stringify({
            creditReportId: 'rep-1',
            targetKind: 'negative_item',
            targetId: 'item-1',
            field: 'creditorName',
            value: 'Acme Bank',
            reason: 'OCR fix',
            ...override,
          }),
        }), { params: Promise.resolve({ id: 'client-1' }) });
        expectClean400(res.status, await res.json());
      }
    }
  });

  it('POST /api/workspace/clients/[id]/negative-items refuses pasted ciphertext in reason, creditorName, and originalCreditor', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/negative-items/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      for (const override of [{ reason: bad }, { creditorName: bad }, { originalCreditor: bad }]) {
        const res = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/negative-items', {
          method: 'POST',
          body: JSON.stringify({
            creditReportId: 'rep-1',
            creditorName: 'Acme Collections',
            itemType: 'collection',
            onTransunion: true,
            onExperian: false,
            onEquifax: false,
            reason: 'Missed by parser',
            ...override,
          }),
        }), { params: Promise.resolve({ id: 'client-1' }) });
        expectClean400(res.status, await res.json());
      }
    }
  });

  it('POST /api/workspace/clients/[id]/negative-items/[itemId]/disposition refuses pasted ciphertext in reason', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/negative-items/[itemId]/disposition/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/negative-items/item-1/disposition', {
        method: 'POST',
        body: JSON.stringify({ disposition: 'not_disputing', reason: bad }),
      }), { params: Promise.resolve({ id: 'client-1', itemId: 'item-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('PATCH /api/workspace/deletion-charges/[id] refuses pasted ciphertext in reason', async () => {
    const { PATCH } = await import('@/app/api/workspace/deletion-charges/[id]/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await PATCH(new NextRequest('http://localhost/api/workspace/deletion-charges/chg-1', {
        method: 'PATCH',
        body: JSON.stringify({ clientId: 'client-1', action: 'reject', reason: bad }),
      }), { params: Promise.resolve({ id: 'chg-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/deletion-charges/[id]/reinsertion refuses pasted ciphertext in reason', async () => {
    const { POST } = await import('@/app/api/workspace/deletion-charges/[id]/reinsertion/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/deletion-charges/chg-1/reinsertion', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'client-1', action: 'confirm', reason: bad }),
      }), { params: Promise.resolve({ id: 'chg-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/clients/[id]/documents refuses pasted ciphertext in notes before R2 upload', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/documents/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(
        uploadRequest('http://localhost/api/workspace/clients/client-1/documents', {
          file: pngFile(),
          document_type: 'government_id',
          notes: bad,
        }),
        { params: Promise.resolve({ id: 'client-1' }) },
      );
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/portal/documents/upload refuses pasted ciphertext in notes before R2 upload', async () => {
    const { POST } = await import('@/app/api/portal/documents/upload/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(
        uploadRequest('http://localhost/api/portal/documents/upload', {
          file: pngFile(),
          file_type: 'id_document',
          notes: bad,
        }),
      );
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/portal/documents refuses pasted ciphertext in notes', async () => {
    const { POST } = await import('@/app/api/portal/documents/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/portal/documents', {
        method: 'POST',
        body: JSON.stringify({
          file_name: 'id.png',
          file_type: 'id_document',
          storage_key: 'portal-documents/portal-user-1/id.png',
          file_size: 100,
          notes: bad,
        }),
      }));
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/disputes/evidence/upload refuses pasted ciphertext in notes before R2 upload', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/evidence/upload/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(
        uploadRequest('http://localhost/api/workspace/disputes/evidence/upload', {
          client_id: 'client-1',
          file_type: 'correspondence',
          file: pngFile(),
          notes: bad,
        }),
      );
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/clients/[id]/documents/[documentId]/review refuses pasted ciphertext in reason', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/documents/[documentId]/review/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/documents/doc-1/review', {
        method: 'POST',
        body: JSON.stringify({ decision: 'reject', reason: bad }),
      }), { params: Promise.resolve({ id: 'client-1', documentId: 'doc-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('PUT /api/workspace/disputes/[id] refuses pasted ciphertext in responseNotes and escalationReason before any letter or DB write', async () => {
    tracker.store.tables.set(disputes, [{ id: 'disp-1', clientId: 'client-1', status: 'draft', sentAt: null, bureau: 'equifax' }]);
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      for (const payload of [{ responseNotes: bad, letterContent: 'Updated letter' }, { escalationReason: bad }]) {
        const res = await PUT(new NextRequest('http://localhost/api/workspace/disputes/disp-1', {
          method: 'PUT',
          body: JSON.stringify(payload),
        }), { params: Promise.resolve({ id: 'disp-1' }) });
        expectClean400(res.status, await res.json());
      }
    }
  });

  it('PUT /api/workspace/disputes/[id] refuses text fields that are not text, and an encrypted letter, before saving the letter', async () => {
    tracker.store.tables.set(disputes, [{ id: 'disp-1', clientId: 'client-1', status: 'draft', sentAt: null, bureau: 'equifax' }]);
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/route');
    for (const payload of [
      { responseNotes: {}, letterContent: 'Updated letter' },
      { escalationReason: 7, letterContent: 'Updated letter' },
      { responseNotes: ['a'], letterContent: 'Updated letter' },
      { letterContent: validCiphertext },
    ]) {
      const res = await PUT(new NextRequest('http://localhost/api/workspace/disputes/disp-1', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }), { params: Promise.resolve({ id: 'disp-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('PUT /api/workspace/disputes/[id]/letter refuses an encrypted letter', async () => {
    const { PUT } = await import('@/app/api/workspace/disputes/[id]/letter/route');
    const res = await PUT(new NextRequest('http://localhost/api/workspace/disputes/disp-1/letter', {
      method: 'PUT',
      body: JSON.stringify({ letterContent: validCiphertext }),
    }), { params: Promise.resolve({ id: 'disp-1' }) });
    expectClean400(res.status, await res.json());
  });

  it('refuses a feedback comment, note or message that is not text', async () => {
    const feedback = await import('@/app/api/portal/feedback/route');
    const notes = await import('@/app/api/workspace/notes/route');
    const staffMessages = await import('@/app/api/workspace/messages/route');
    const post = (body: object) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
    for (const bad of [{ a: 1 }, 7, ['x']]) {
      for (const response of [
        await feedback.POST(post({ rating: 5, comment: bad })),
        await notes.POST(post({ client_id: 'client-1', content: bad })),
        await staffMessages.POST(post({ clientId: 'client-1', subject: 'Hi', content: bad })),
      ]) expectClean400(response.status, await response.json());
    }
  });

  it('POST /api/workspace/disputes/discrepancies refuses pasted ciphertext in resolution', async () => {
    const { POST } = await import('@/app/api/workspace/disputes/discrepancies/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/disputes/discrepancies', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'client-1', discrepancyId: 'disc-1', resolution: bad }),
      }));
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/billing refuses pasted ciphertext in description', async () => {
    const { POST } = await import('@/app/api/workspace/billing/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/billing', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'client-1', serviceEngagementId: 'eng-1', description: bad }),
      }));
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/billing/invoices/[id]/payments refuses pasted ciphertext in notes (payment and refund)', async () => {
    const { POST } = await import('@/app/api/workspace/billing/invoices/[id]/payments/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      for (const kind of ['payment', 'refund'] as const) {
        const res = await POST(new NextRequest('http://localhost/api/workspace/billing/invoices/inv-1/payments', {
          method: 'POST',
          body: JSON.stringify({
            kind,
            method: 'check',
            amountCents: 5000,
            receivedAt: '2026-12-26T00:00:00Z',
            notes: bad,
          }),
        }), { params: Promise.resolve({ id: 'inv-1' }) });
        expectClean400(res.status, await res.json());
      }
    }
  });

  it('POST /api/workspace/clients/[id]/secondary-bureau-freezes refuses pasted ciphertext in notes', async () => {
    const { POST } = await import('@/app/api/workspace/clients/[id]/secondary-bureau-freezes/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/secondary-bureau-freezes', {
        method: 'POST',
        body: JSON.stringify({ bureau: 'lexisnexis', freeze_status: 'requested', notes: bad }),
      }), { params: Promise.resolve({ id: 'client-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('PUT /api/workspace/agreements/[id] refuses pasted ciphertext in cancellationReason', async () => {
    const { PUT } = await import('@/app/api/workspace/agreements/[id]/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await PUT(new NextRequest('http://localhost/api/workspace/agreements/agr-1', {
        method: 'PUT',
        body: JSON.stringify({ type: 'agreement', status: 'cancelled', cancellationReason: bad }),
      }), { params: Promise.resolve({ id: 'agr-1' }) });
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/portal/feedback refuses pasted ciphertext in comment', async () => {
    const { POST } = await import('@/app/api/portal/feedback/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/portal/feedback', {
        method: 'POST',
        body: JSON.stringify({ rating: 5, comment: bad }),
      }));
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/workspace/notes refuses pasted ciphertext in content', async () => {
    const { POST } = await import('@/app/api/workspace/notes/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/notes', {
        method: 'POST',
        body: JSON.stringify({ client_id: 'client-1', content: bad }),
      }));
      expectClean400(res.status, await res.json());
    }
  });

  it('POST /api/portal/messages refuses pasted ciphertext in content and rolls back thread creation on message failure', async () => {
    const { POST } = await import('@/app/api/portal/messages/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/portal/messages', {
        method: 'POST',
        body: JSON.stringify({ subject: 'Need help', content: bad }),
      }));
      expectClean400(res.status, await res.json());
    }

    // Transaction rollback: if message insert fails, no empty thread remains.
    tracker.setFailNextMessageInsert(true);
    const failed = await POST(new NextRequest('http://localhost/api/portal/messages', {
      method: 'POST',
      body: JSON.stringify({ subject: 'Need help', content: 'Hello team' }),
    }));
    expect(failed.status).toBe(500);
    expect(tracker.store.tables.get(messageThreads) ?? []).toEqual([]);
    expect(tracker.store.tables.get(messages) ?? []).toEqual([]);
  });

  it('POST /api/workspace/messages refuses pasted ciphertext in content and rolls back thread creation on message failure', async () => {
    tracker.store.tables.set(clients, [{ id: 'client-1' }]);
    const { POST } = await import('@/app/api/workspace/messages/route');
    for (const bad of [validCiphertext, damagedCiphertext, DECRYPTION_FAILED]) {
      const res = await POST(new NextRequest('http://localhost/api/workspace/messages', {
        method: 'POST',
        body: JSON.stringify({ clientId: 'client-1', subject: 'Update', content: bad }),
      }));
      expectClean400(res.status, await res.json());
    }

    // Transaction rollback: if message insert fails, no empty thread remains.
    tracker.setFailNextMessageInsert(true);
    const failed = await POST(new NextRequest('http://localhost/api/workspace/messages', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'client-1', subject: 'Update', content: 'Hello client' }),
    }));
    expect(failed.status).toBe(500);
    expect(tracker.store.tables.get(messageThreads) ?? []).toEqual([]);
    expect(tracker.store.tables.get(messages) ?? []).toEqual([]);
  });
});

describe('Item 3: invoices.description and invoices.refund_reason encrypt on write, preserve locked.refundReason on non-refund updates, and decrypt in readers', () => {
  let tracker: ReturnType<typeof makeTrackingStore>;

  beforeEach(() => {
    tracker = makeTrackingStore();
    holder.db = tracker.store.db;
    holder.loggedEvents = [];
  });

  it('encrypts invoices.description on createInvoice and decrypts it in GET /api/workspace/billing and loadClientBilling (unreadable -> a plain notice)', async () => {
    tracker.store.tables.set(clients, [{ id: 'client-1', firstName: encrypt('Ada'), lastName: encrypt('Lovelace'), email: 'ada@example.com', archivedAt: null }]);
    tracker.store.tables.set(serviceEngagements, [{ id: 'eng-1', clientId: 'client-1', serviceType: 'credit_audit', status: 'active', openedAt: new Date() }]);
    tracker.store.tables.set(servicesRenderedEvents, [{ id: 'ev-1', clientId: 'client-1', serviceEngagementId: 'eng-1', eventType: 'credit_audit_delivered', occurredAt: new Date() }]);
    tracker.store.tables.set(invoices, []);
    tracker.store.tables.set(invoiceLineItems, []);

    const { createInvoice } = await import('@/lib/billing-store');
    const created = await createInvoice({
      clientId: 'client-1',
      serviceEngagementId: 'eng-1',
      servicesRenderedEventId: 'ev-1',
      invoiceServiceType: 'credit_audit',
      amountCents: 9900,
      description: 'Credit audit — John Doe report',
      dueDate: null,
      actorUserId: 'staff-1',
      ipAddress: '127.0.0.1',
      now: new Date('2026-12-26T00:00:00Z'),
    });
    expect(created.result).toBe('created');
    const storedInv = (tracker.store.tables.get(invoices) ?? [])[0];
    expect(isCiphertextValue(storedInv.description)).toBe(true);
    expect(String(storedInv.description)).not.toContain('John Doe');
    expect(decrypt(String(storedInv.description))).toBe('Credit audit — John Doe report');

    // Add a second invoice with unreadable ciphertext description to verify list readers yield a plain notice.
    const unreadable = `v3:missing:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}`;
    tracker.store.tables.set(invoices, [
      { ...storedInv, id: 'inv-good', invoiceNumber: 'INV-GOOD', status: 'pending', amount: 9900, createdAt: new Date('2026-12-26T00:00:00Z'), client_first_name: encrypt('Ada'), client_last_name: encrypt('Lovelace'), client_email: 'ada@example.com' },
      { ...storedInv, id: 'inv-bad', invoiceNumber: 'INV-BAD', status: 'pending', amount: 9900, description: unreadable, createdAt: new Date('2026-12-25T00:00:00Z'), client_first_name: encrypt('Ada'), client_last_name: encrypt('Lovelace'), client_email: 'ada@example.com' },
    ]);

    const { loadClientBilling } = await import('@/lib/client-billing');
    const billingView = await loadClientBilling('client-1', new Date('2026-12-26T00:00:00Z'));
    const byId = Object.fromEntries(billingView!.invoices.map((i) => [i.id, i]));
    expect(byId['inv-good'].description).toBe('Credit audit — John Doe report');
    expect(byId['inv-bad'].description).toBe('This text could not be read.');

    const { GET } = await import('@/app/api/workspace/billing/route');
    const res = await GET(new NextRequest('http://localhost/api/workspace/billing'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const listById = Object.fromEntries((body.items as Array<{ id: string; description: string | null }>).map((i) => [i.id, i]));
    expect(listById['inv-good'].description).toBe('Credit audit — John Doe report');
    expect(listById['inv-bad'].description).toBe('This text could not be read.');
  });

  it('encrypts invoices.refund_reason on refund and preserves locked.refundReason as stored on subsequent non-refund updates', async () => {
    const now = new Date('2026-12-26T00:00:00Z');
    tracker.store.tables.set(invoices, [{
      id: 'inv-1',
      clientId: 'client-1',
      serviceEngagementId: 'eng-1',
      amount: 10000,
      status: 'paid',
      paidAt: now,
      paymentMethod: 'check',
      refundedAt: null,
      refundAmount: null,
      refundReason: null,
    }]);
    tracker.store.tables.set(invoicePayments, [{
      id: 'pay-1',
      invoiceId: 'inv-1',
      clientId: 'client-1',
      kind: 'payment',
      method: 'check',
      amountCents: 10000,
      receivedAt: now,
    }]);

    const { applyLedgerCommand } = await import('@/lib/billing-store');
    const refunded = await applyLedgerCommand({
      invoiceId: 'inv-1',
      command: {
        type: 'record_refund',
        method: 'check',
        amountCents: 4000,
        receivedAt: now,
        reference: 'REF-1',
        notes: 'Partial refund for duplicate charge',
      },
      actorUserId: 'staff-1',
      ipAddress: '127.0.0.1',
      now,
    });
    expect(refunded.result).toBe('applied');
    const afterRefund = (tracker.store.tables.get(invoices) ?? [])[0];
    const storedRefundReason = String(afterRefund.refundReason);
    expect(isCiphertextValue(storedRefundReason)).toBe(true);
    expect(storedRefundReason).not.toContain('Partial refund');
    expect(decrypt(storedRefundReason)).toBe('Partial refund for duplicate charge');

    // A subsequent payment must copy locked.refundReason back as stored, not double-encrypt it.
    const secondPayment = await applyLedgerCommand({
      invoiceId: 'inv-1',
      command: {
        type: 'record_payment',
        method: 'check',
        amountCents: 4000,
        receivedAt: now,
        reference: 'PAY-2',
        notes: 'Replacement check',
      },
      actorUserId: 'staff-1',
      ipAddress: '127.0.0.1',
      now,
    });
    expect(secondPayment.result).toBe('applied');
    const afterSecondPayment = (tracker.store.tables.get(invoices) ?? [])[0];
    expect(afterSecondPayment.refundReason).toBe(storedRefundReason);
    expect(decrypt(String(afterSecondPayment.refundReason))).toBe('Partial refund for duplicate charge');
  });
});
