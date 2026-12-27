// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  agreementTemplates,
  clientAgreements,
  clientFeeTerms,
  clients,
  disclosureAcknowledgments,
  disputes,
  letterApprovals,
  paymentAuditLog,
  serviceEngagements,
  tasks,
} from '@/db/schema';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';
import { DECRYPTION_FAILED } from '@/lib/db-encryption';
import { describeTermsForAgreement } from '@/lib/client-fee-terms-store';
import { createTableDb } from '@/__tests__/fixtures/table-db';

const KEY_1 = '11'.repeat(32);

const originalEnv = {
  keyring: process.env.ENCRYPTION_KEYRING,
  activeKeyId: process.env.ENCRYPTION_ACTIVE_KEY_ID,
  legacyKey: process.env.ENCRYPTION_KEY,
};

function setKeyring(activeKeyId: string, keys: Record<string, string>) {
  process.env.ENCRYPTION_KEYRING = JSON.stringify(keys);
  process.env.ENCRYPTION_ACTIVE_KEY_ID = activeKeyId;
  delete process.env.ENCRYPTION_KEY;
}

function corruptEnvelope(envelope: string): string {
  const at = envelope.length - 6;
  return envelope.slice(0, at) + (envelope[at] === '0' ? '1' : '0') + envelope.slice(at + 1);
}

const holder = vi.hoisted(() => ({
  db: null as unknown,
  portalUser: { id: 'portal-user-1' } as { id: string } | null,
  loggedEvents: [] as Array<Record<string, unknown>>,
  activity: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: async () => holder.portalUser }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: async () => 'client-1' }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: async (_executor: unknown, entry: Record<string, unknown>) => { holder.activity.push(entry); } }));
vi.mock('@/lib/client-requests/hooks', () => ({
  onAgreementSent: async () => undefined,
  onAgreementSigned: async () => undefined,
  onAgreementCancelled: async () => undefined,
  onAgreementExpired: async () => undefined,
}));
vi.mock('@/lib/client-documents/store', () => ({
  listChecklistDocuments: async () => [],
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '127.0.0.1', 'user-agent': 'vitest' }) }));
vi.mock('@/lib/server-logger', () => ({
  logServerEvent: (event: Record<string, unknown>) => { holder.loggedEvents.push(event); },
}));

beforeAll(() => { setKeyring('k1', { k1: KEY_1 }); });
afterAll(() => {
  if (originalEnv.keyring === undefined) delete process.env.ENCRYPTION_KEYRING;
  else process.env.ENCRYPTION_KEYRING = originalEnv.keyring;
  if (originalEnv.activeKeyId === undefined) delete process.env.ENCRYPTION_ACTIVE_KEY_ID;
  else process.env.ENCRYPTION_ACTIVE_KEY_ID = originalEnv.activeKeyId;
  if (originalEnv.legacyKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEnv.legacyKey;
});

function makeCapturingStore() {
  const inserted = new Map<unknown, Array<Record<string, unknown>>>();
  const updated = new Map<unknown, Array<Record<string, unknown>>>();
  const store = createTableDb((_table, rows) => rows);

  store.db.insert = ((table: unknown) => ({
    values: (raw: Record<string, unknown> | Array<Record<string, unknown>>) => {
      const batch = Array.isArray(raw) ? raw : [raw];
      inserted.set(table, [...(inserted.get(table) ?? []), ...batch]);
      store.tables.set(table, [...(store.tables.get(table) ?? []), ...batch]);
      return {
        returning: async () => batch,
        onConflictDoNothing: () => ({ returning: async () => batch }),
        onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
          updated.set(table, [...(updated.get(table) ?? []), set]);
          return { returning: async () => [{ ...batch[0], ...set }] };
        },
        then: (resolve: (v: unknown) => void) => resolve(batch),
      };
    },
  })) as unknown as typeof store.db.insert;

  store.db.update = ((table: unknown) => ({
    set: (vals: Record<string, unknown>) => {
      updated.set(table, [...(updated.get(table) ?? []), vals]);
      const rows = (store.tables.get(table) ?? []).map((r) => ({ ...r, ...vals }));
      store.tables.set(table, rows);
      return {
        where: () => ({
          returning: async () => rows,
          then: (resolve: (v: unknown) => void) => resolve(rows),
        }),
        then: (resolve: (v: unknown) => void) => resolve(rows),
      };
    },
  })) as unknown as typeof store.db.update;

  return { store, inserted, updated };
}

describe('Issue #120 Part 2: client_agreements and letter_approvals encryption', () => {
  beforeEach(() => {
    setKeyring('k1', { k1: KEY_1 });
    holder.loggedEvents = [];
    holder.activity = [];
  });

  describe('byte-for-byte round trip for agreements', () => {
    it('preserves unicode, CRLF, trailing spaces, empty strings, and drawn-signature data URLs byte for byte', async () => {
      const {
        encryptAgreementContent,
        encryptAgreementFeeTermsSnapshot,
        encryptUserText,
        readAgreementContent,
        readAgreementField,
      } = await import('@/lib/db-encryption');

      const exactHtml = '<p>Client: José García — €500 日本語 ✍️</p>\r\n<p>Line 2</p>   \r\n';
      const exactDrawn = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const exactFeeTerms = 'Pay-per-deletion fees, charged only after each deletion is verified:\r\n- Collection: $150.00   ';

      const encHtml = encryptAgreementContent(exactHtml);
      const encDrawn = encryptUserText(exactDrawn)!;
      const encFeeTerms = encryptAgreementFeeTermsSnapshot(exactFeeTerms)!;

      expect(isCiphertextValue(encHtml)).toBe(true);
      expect(isCiphertextValue(encDrawn)).toBe(true);
      expect(isCiphertextValue(encFeeTerms)).toBe(true);

      expect(readAgreementContent(encHtml)).toEqual({ value: exactHtml, unreadable: false });
      expect(readAgreementField(encDrawn)).toEqual({ value: exactDrawn, unreadable: false });
      expect(readAgreementField(encFeeTerms)).toEqual({ value: exactFeeTerms, unreadable: false });

      // Legacy plaintext passes through byte-for-byte
      expect(readAgreementContent(exactHtml)).toEqual({ value: exactHtml, unreadable: false });
      expect(readAgreementField(exactDrawn)).toEqual({ value: exactDrawn, unreadable: false });
      expect(readAgreementField(exactFeeTerms)).toEqual({ value: exactFeeTerms, unreadable: false });

      // Empty strings stay empty strings (initial insert before terms attach)
      expect(encryptAgreementContent('')).toBe('');
      expect(encryptAgreementFeeTermsSnapshot('')).toBe('');
      expect(readAgreementContent('')).toEqual({ value: '', unreadable: false });
      expect(readAgreementField('')).toEqual({ value: '', unreadable: false });

      // Corrupted envelopes report unreadable (never ciphertext or [decryption-failed])
      expect(readAgreementContent(corruptEnvelope(encHtml))).toEqual({ value: null, unreadable: true });
      expect(readAgreementField(corruptEnvelope(encDrawn))).toEqual({ value: null, unreadable: true });
      expect(readAgreementField(corruptEnvelope(encFeeTerms))).toEqual({ value: null, unreadable: true });
    });
  });

  describe('sending, viewing, signing, and locking fee terms for client_agreements', () => {
    const samplePrices = {
      deletion: {
        collection: 15000,
        charge_off: 15000,
        late_payment: 10000,
        inquiry: 5000,
        other: 10000,
      },
    };

    it('POST /api/workspace/agreements writes empty strings on initial insert and ciphertext on update', async () => {
      const { store, inserted, updated } = makeCapturingStore();
      holder.db = store.db;

      store.tables.set(clients, [{
        id: 'client-1',
        firstName: encrypt('Jane')!,
        lastName: encrypt('Doe')!,
        email: 'jane@example.com',
        phone: encrypt('555-0100')!,
        archivedAt: null,
      }]);
      store.tables.set(agreementTemplates, [{
        id: 'tpl-1',
        name: 'Standard CROA',
        version: '1.0',
        content: '<p>Client: {{client_name}}</p>\r\n<div>{{service_package}}</div>\r\n<p>Sign: {{client_signature}} {{signature_date}} {{cancellation_deadline}}</p>  ',
        requiredDisclosures: JSON.stringify(['croa_rights']),
      }]);
      store.tables.set(serviceEngagements, [{
        id: 'eng-1',
        clientId: 'client-1',
        serviceType: 'credit_restoration',
        status: 'active',
      }]);
      store.tables.set(clientFeeTerms, [{
        id: 'terms-1',
        clientId: 'client-1',
        serviceEngagementId: 'eng-1',
        status: 'draft',
        prices: JSON.stringify(samplePrices),
        clientAgreementId: null,
      }]);

      const { POST } = await import('@/app/api/workspace/agreements/route');
      const res = await POST(new NextRequest('http://localhost/api/workspace/agreements', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'agreement', clientId: 'client-1', templateId: 'tpl-1', serviceEngagementId: 'eng-1' }),
      }));
      expect(res.status).toBe(200);

      const initialInsert = inserted.get(clientAgreements)?.[0];
      expect(initialInsert?.content).toBe('');
      expect(initialInsert?.feeTermsSnapshot).toBe('');

      const finalUpdate = updated.get(clientAgreements)?.[0];
      expect(isCiphertextValue(finalUpdate?.content)).toBe(true);
      expect(isCiphertextValue(finalUpdate?.feeTermsSnapshot)).toBe(true);
      const plainContent = decrypt(String(finalUpdate?.content));
      expect(plainContent).toContain('Jane Doe');
      expect(plainContent?.endsWith('  ')).toBe(true);
      expect(decrypt(String(finalUpdate?.feeTermsSnapshot))).toBe(describeTermsForAgreement(samplePrices).text);
    });

    it('GET /api/portal/agreement and GET /api/workspace/agreements/[id] decrypt byte-for-byte and flag unreadable agreements without leaking ciphertext', async () => {
      const exactContent = '<p>Signed — café</p>\r\n  ';
      const exactSignature = 'Jane Q. Doe';
      const exactSnapshot = describeTermsForAgreement(samplePrices).text;

      const { store } = makeCapturingStore();
      holder.db = store.db;
      store.tables.set(disclosureAcknowledgments, []);

      // Encrypted row
      store.tables.set(clientAgreements, [{
        id: 'ag-enc',
        clientId: 'client-1',
        status: 'signed',
        content: encrypt(exactContent)!,
        signatureData: encrypt(exactSignature)!,
        feeTermsSnapshot: encrypt(exactSnapshot)!,
        cancellationReason: null,
        sentAt: new Date('2025-01-01T00:00:00.000Z'),
        signedAt: new Date('2025-01-02T00:00:00.000Z'),
        cancellationDeadline: new Date('2025-01-08T00:00:00.000Z'),
        cancelledAt: null,
        expiresAt: null,
        createdAt: new Date('2025-01-01T00:00:00.000Z'),
      }]);

      const { GET: portalGet } = await import('@/app/api/portal/agreement/route');
      const portalOk = await (await portalGet(new NextRequest('http://localhost/api/portal/agreement'))).json();
      expect(portalOk.agreement.content).toBe(exactContent);
      expect(portalOk.agreement.content_unreadable).toBe(false);

      const { GET: staffGet } = await import('@/app/api/workspace/agreements/[id]/route');
      const staffOk = await (await staffGet(new NextRequest('http://localhost/api/workspace/agreements/ag-enc?type=agreement'), { params: Promise.resolve({ id: 'ag-enc' }) })).json();
      expect(staffOk.content).toBe(exactContent);
      expect(staffOk.signatureData).toBe(exactSignature);
      expect(staffOk.feeTermsSnapshot).toBe(exactSnapshot);
      expect(staffOk.content_unreadable).toBe(false);
      expect(holder.activity).toEqual([expect.objectContaining({
        actorUserId: 'staff-1', action: 'client_record.viewed', subjectId: 'client-1',
        metadata: expect.objectContaining({ route: '/api/workspace/agreements/[id]' }),
      })]);

      // Corrupted row
      store.tables.set(clientAgreements, [{
        id: 'ag-bad',
        clientId: 'client-1',
        status: 'pending',
        content: corruptEnvelope(encrypt(exactContent)!),
        signatureData: corruptEnvelope(encrypt(exactSignature)!),
        feeTermsSnapshot: corruptEnvelope(encrypt(exactSnapshot)!),
        cancellationReason: null,
        sentAt: new Date('2025-01-01T00:00:00.000Z'),
        signedAt: null,
        cancellationDeadline: null,
        cancelledAt: null,
        expiresAt: new Date('2026-01-01T00:00:00.000Z'),
        createdAt: new Date('2025-01-01T00:00:00.000Z'),
      }]);

      const portalBad = await (await portalGet(new NextRequest('http://localhost/api/portal/agreement'))).json();
      expect(portalBad.agreement.content).toBeNull();
      expect(portalBad.agreement.content_unreadable).toBe(true);
      expect(JSON.stringify(portalBad)).not.toContain(DECRYPTION_FAILED);
      expect(JSON.stringify(portalBad)).not.toContain('v3:k1:');

      const staffBad = await (await staffGet(new NextRequest('http://localhost/api/workspace/agreements/ag-bad?type=agreement'), { params: Promise.resolve({ id: 'ag-bad' }) })).json();
      expect(staffBad.content).toBeNull();
      expect(staffBad.content_unreadable).toBe(true);
      expect(staffBad.signatureData).toBeNull();
      expect(staffBad.signature_data_unreadable).toBe(true);
      expect(staffBad.feeTermsSnapshot).toBeNull();
      expect(staffBad.fee_terms_snapshot_unreadable).toBe(true);
      expect(JSON.stringify(staffBad)).not.toContain(DECRYPTION_FAILED);
    });

    it('POST /api/portal/agreement/sign encrypts content and signatureData, locks fee terms on encrypted rows, refuses pasted ciphertext with 400, and refuses signing an unreadable agreement', async () => {
      const { POST } = await import('@/app/api/portal/agreement/sign/route');
      const snapshotText = describeTermsForAgreement(samplePrices).text;
      const pendingHtml = '<p>Terms — café</p>\r\n<p>Sig: {{client_signature}} {{signature_date}} {{cancellation_deadline}}</p>  ';

      const setupSignStore = (agreementOverrides: Record<string, unknown> = {}) => {
        const ctx = makeCapturingStore();
        holder.db = ctx.store.db;
        ctx.store.tables.set(clients, [{
          id: 'client-1',
          firstName: encrypt('Jane')!,
          lastName: encrypt('Doe')!,
          email: 'jane@example.com',
        }]);
        ctx.store.tables.set(clientAgreements, [{
          id: 'ag-1',
          clientId: 'client-1',
          status: 'pending',
          content: encrypt(pendingHtml)!,
          signatureData: null,
          feeTermsSnapshot: encrypt(snapshotText)!,
          expiresAt: new Date(Date.now() + 86_400_000),
          ...agreementOverrides,
        }]);
        ctx.store.tables.set(disclosureAcknowledgments, []);
        ctx.store.tables.set(clientFeeTerms, [{
          id: 'terms-1',
          clientId: 'client-1',
          serviceEngagementId: 'eng-1',
          clientAgreementId: 'ag-1',
          status: 'draft',
          prices: JSON.stringify(samplePrices),
        }]);
        ctx.store.tables.set(paymentAuditLog, []);
        ctx.store.tables.set(tasks, []);
        return ctx;
      };

      // 1. Pasted ciphertext in typed signatureData -> 400 before any write
      const pastedCtx = setupSignStore();
      const pastedRes = await POST(new NextRequest('http://localhost/api/portal/agreement/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agreementId: 'ag-1',
          signatureType: 'typed',
          signatureData: encrypt('Jane Doe')!,
        }),
      }));
      expect(pastedRes.status).toBe(400);
      expect(pastedCtx.updated.size).toBe(0);

      // 2. Unreadable agreement content -> 409 AGREEMENT_UNREADABLE, nothing updated
      const badContentCtx = setupSignStore({ content: corruptEnvelope(encrypt(pendingHtml)!) });
      const badContentRes = await POST(new NextRequest('http://localhost/api/portal/agreement/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agreementId: 'ag-1',
          signatureType: 'typed',
          signatureData: 'Jane Doe',
        }),
      }));
      expect(badContentRes.status).toBe(409);
      const badContentBody = await badContentRes.json();
      expect(badContentBody.code).toBe('AGREEMENT_UNREADABLE');
      expect(badContentCtx.updated.size).toBe(0);

      // 3. Unreadable feeTermsSnapshot -> 409 AGREEMENT_UNREADABLE, nothing updated
      const badSnapshotCtx = setupSignStore({ feeTermsSnapshot: corruptEnvelope(encrypt(snapshotText)!) });
      const badSnapshotRes = await POST(new NextRequest('http://localhost/api/portal/agreement/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agreementId: 'ag-1',
          signatureType: 'typed',
          signatureData: 'Jane Doe',
        }),
      }));
      expect(badSnapshotRes.status).toBe(409);
      expect(badSnapshotCtx.updated.size).toBe(0);

      // 3b. A stored signature that cannot be read is never overwritten -> 409, nothing written
      const badSignatureCtx = setupSignStore({ signatureData: corruptEnvelope(encrypt('Jane Doe')!) });
      const badSignatureRes = await POST(new NextRequest('http://localhost/api/portal/agreement/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agreementId: 'ag-1', signatureType: 'typed', signatureData: 'Jane Doe' }),
      }));
      expect(badSignatureRes.status).toBe(409);
      expect((await badSignatureRes.json()).code).toBe('AGREEMENT_UNREADABLE');
      expect(badSignatureCtx.updated.size).toBe(0);
      expect(badSignatureCtx.inserted.size).toBe(0);

      // 4. Valid encrypted agreement signs cleanly with drawn signature data URL, encrypts stored content & signatureData, and locks fee terms
      const drawnUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const okCtx = setupSignStore();
      const okRes = await POST(new NextRequest('http://localhost/api/portal/agreement/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agreementId: 'ag-1',
          signatureType: 'drawn',
          signatureData: drawnUrl,
        }),
      }));
      expect(okRes.status).toBe(200);
      const agUpdate = okCtx.updated.get(clientAgreements)?.[0];
      expect(isCiphertextValue(agUpdate?.content)).toBe(true);
      expect(isCiphertextValue(agUpdate?.signatureData)).toBe(true);
      expect(decrypt(String(agUpdate?.content))).toContain(drawnUrl);
      expect(decrypt(String(agUpdate?.content))).toContain('Terms — café');
      expect(decrypt(String(agUpdate?.signatureData))).toBe('drawn_signature');
      const termsUpdates = okCtx.updated.get(clientFeeTerms) ?? [];
      expect(termsUpdates.some((u) => u.status === 'locked')).toBe(true);
    });

    it('lockTermsForAgreement locks encrypted and legacy plain rows and refuses unreadable snapshots', async () => {
      const { lockTermsForAgreement } = await import('@/lib/client-fee-terms-store');
      const snapshotText = describeTermsForAgreement(samplePrices).text;

      const makeTx = (storedSnapshot: string | null) => {
        const ctx = makeCapturingStore();
        ctx.store.tables.set(clientAgreements, [{ id: 'ag-1', clientId: 'client-1', feeTermsSnapshot: storedSnapshot }]);
        ctx.store.tables.set(clientFeeTerms, [{
          id: 'terms-1',
          clientId: 'client-1',
          serviceEngagementId: 'eng-1',
          clientAgreementId: 'ag-1',
          status: 'draft',
          prices: JSON.stringify(samplePrices),
        }]);
        ctx.store.tables.set(paymentAuditLog, []);
        return ctx;
      };

      const encCtx = makeTx(encrypt(snapshotText)!);
      expect(await lockTermsForAgreement(encCtx.store.db as never, { agreementId: 'ag-1', now: new Date() })).toEqual({ result: 'locked' });

      const plainCtx = makeTx(snapshotText);
      expect(await lockTermsForAgreement(plainCtx.store.db as never, { agreementId: 'ag-1', now: new Date() })).toEqual({ result: 'locked' });

      const badCtx = makeTx(corruptEnvelope(encrypt(snapshotText)!));
      expect(await lockTermsForAgreement(badCtx.store.db as never, { agreementId: 'ag-1', now: new Date() }))
        .toMatchObject({ result: 'rejected', status: 409, code: 'AGREEMENT_UNREADABLE' });
    });

    it('compliance gate passes on encrypted signed agreements, fails on unreadable agreement fields, and keeps Boolean(feeTermsSnapshot) false for empty string', async () => {
      const { loadComplianceGateFacts } = await import('@/lib/compliance-gate-sync');
      const { deriveComplianceGateChecks } = await import('@/lib/compliance-gate');
      const now = new Date('2025-02-01T00:00:00.000Z');
      const signedAt = new Date('2025-01-01T00:00:00.000Z');
      const deadline = new Date('2025-01-10T00:00:00.000Z');
      const snapshotText = describeTermsForAgreement(samplePrices).text;

      const queryChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          then: (resolve: (v: unknown) => void) => resolve(rows),
          from: () => chain,
          innerJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
        };
        return chain;
      };

      const evalAgreement = async (agreementRow: Record<string, unknown>) => {
        const fakeDb = {
          select: vi.fn()
            .mockReturnValueOnce(queryChain([{ clientId: 'client-1', clientUserId: 'portal-user-1', createdAt: signedAt }]))
            .mockReturnValueOnce(queryChain([agreementRow]))
            .mockReturnValueOnce(queryChain([{ acknowledged: true }]))
            .mockReturnValueOnce(queryChain([]))
            .mockReturnValueOnce(queryChain([])),
        };
        const facts = await loadComplianceGateFacts('eng-1', fakeDb as never);
        expect(facts).not.toBeNull();
        return deriveComplianceGateChecks(facts!, now);
      };

      // Encrypted readable agreement -> passes signed & fee_terms_disclosed
      const okChecks = await evalAgreement({
        id: 'ag-1',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: encrypt('<p>Signed</p>')!,
        signatureData: encrypt('Jane Doe')!,
        feeTermsSnapshot: encrypt(snapshotText)!,
      });
      expect(okChecks.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(true);
      expect(okChecks.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(true);

      // Empty feeTermsSnapshot '' -> fee_terms_disclosed is false
      const emptyFeeChecks = await evalAgreement({
        id: 'ag-1',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: encrypt('<p>Signed</p>')!,
        signatureData: encrypt('Jane Doe')!,
        feeTermsSnapshot: '',
      });
      expect(emptyFeeChecks.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(true);
      expect(emptyFeeChecks.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(false);

      // Corrupted content -> fails both service_agreement_signed and fee_terms_disclosed with clear message
      const badContentChecks = await evalAgreement({
        id: 'ag-1',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: corruptEnvelope(encrypt('<p>Signed</p>')!),
        signatureData: encrypt('Jane Doe')!,
        feeTermsSnapshot: encrypt(snapshotText)!,
      });
      expect(badContentChecks.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(false);
      expect(badContentChecks.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(false);

      // Corrupted feeTermsSnapshot -> fails both service_agreement_signed and fee_terms_disclosed
      const badFeeChecks = await evalAgreement({
        id: 'ag-1',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: encrypt('<p>Signed</p>')!,
        signatureData: encrypt('Jane Doe')!,
        feeTermsSnapshot: corruptEnvelope(encrypt(snapshotText)!),
      });
      expect(badFeeChecks.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(false);
      expect(badFeeChecks.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(false);

      // Corrupted signatureData -> fails both
      const badSigChecks = await evalAgreement({
        id: 'ag-1',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: encrypt('<p>Signed</p>')!,
        signatureData: corruptEnvelope(encrypt('Jane Doe')!),
        feeTermsSnapshot: encrypt(snapshotText)!,
      });
      expect(badSigChecks.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(false);
      expect(badSigChecks.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(false);

      // Legacy fallback agreement (no client_fee_terms link) with encrypted vs unreadable fields
      const evalLegacyAgreement = async (legacyRow: Record<string, unknown>) => {
        const fakeDb = {
          select: vi.fn()
            .mockReturnValueOnce(queryChain([{ clientId: 'client-1', clientUserId: 'portal-user-1', createdAt: signedAt }]))
            .mockReturnValueOnce(queryChain([])) // no linkedAgreement
            .mockReturnValueOnce(queryChain([{ id: 'eng-1' }])) // activeEngagementIds
            .mockReturnValueOnce(queryChain([])) // engagementHasFeeTerms -> false
            .mockReturnValueOnce(queryChain([legacyRow])) // findLegacySignedAgreement
            .mockReturnValueOnce(queryChain([{ acknowledged: true }]))
            .mockReturnValueOnce(queryChain([]))
            .mockReturnValueOnce(queryChain([])),
        };
        const facts = await loadComplianceGateFacts('eng-1', fakeDb as never);
        expect(facts).not.toBeNull();
        return deriveComplianceGateChecks(facts!, now);
      };

      const legacyOk = await evalLegacyAgreement({
        id: 'ag-legacy',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: encrypt('<p>Legacy</p>')!,
        signatureData: encrypt('Jane Doe')!,
        feeTermsSnapshot: encrypt(snapshotText)!,
      });
      expect(legacyOk.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(true);
      expect(legacyOk.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(true);

      const legacyBad = await evalLegacyAgreement({
        id: 'ag-legacy-bad',
        signedAt,
        cancellationDeadline: deadline,
        cancelledAt: null,
        content: corruptEnvelope(encrypt('<p>Legacy</p>')!),
        signatureData: encrypt('Jane Doe')!,
        feeTermsSnapshot: encrypt(snapshotText)!,
      });
      expect(legacyBad.find((c) => c.checkKey === 'service_agreement_signed')?.passed).toBe(false);
      expect(legacyBad.find((c) => c.checkKey === 'fee_terms_disclosed')?.passed).toBe(false);
    });
  });

  describe('letter_approvals.signature_text', () => {
    it('encrypts signature_text on approve, refuses pasted ciphertext with 400 before any write, and reads back encrypted and legacy plain rows', async () => {
      const { store, updated, inserted } = makeCapturingStore();
      holder.db = store.db;
      store.tables.set(disputes, [{
        id: 'disp-1',
        clientId: 'client-1',
        round: 1,
        status: 'draft',
        letterContent: encrypt('Dear Experian, please verify this tradeline.')!,
      }]);
      store.tables.set(letterApprovals, [{
        id: 'appr-1',
        clientId: 'client-1',
        disputeId: 'disp-1',
        round: 1,
        status: 'pending',
        approvedAt: null,
      }]);

      const { POST } = await import('@/app/api/portal/letters/approve/route');

      // Pasted ciphertext -> 400 before any write
      const pastedRes = await POST(new NextRequest('http://localhost/api/portal/letters/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approval_id: 'appr-1', dispute_id: 'disp-1', signature_text: encrypt('Jane Doe')! }),
      }));
      expect(pastedRes.status).toBe(400);
      expect(updated.size).toBe(0);
      expect(inserted.size).toBe(0);

      // Valid plaintext -> encrypted at rest
      const okRes = await POST(new NextRequest('http://localhost/api/portal/letters/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approval_id: 'appr-1', dispute_id: 'disp-1', signature_text: 'Jane Q. Client' }),
      }));
      expect(okRes.status).toBe(200);
      const written = updated.get(letterApprovals)?.[0];
      expect(isCiphertextValue(written?.signatureText)).toBe(true);
      expect(decrypt(String(written?.signatureText))).toBe('Jane Q. Client');

      // Reader helper handles encrypted, legacy plain, and corrupted values
      const { readOptionalText } = await import('@/lib/db-encryption');
      expect(readOptionalText(String(written?.signatureText))).toEqual({ value: 'Jane Q. Client', unreadable: false });
      expect(readOptionalText('Legacy Plain Signature')).toEqual({ value: 'Legacy Plain Signature', unreadable: false });
      expect(readOptionalText(corruptEnvelope(String(written?.signatureText)))).toEqual({ value: null, unreadable: true });
    });
  });
});
