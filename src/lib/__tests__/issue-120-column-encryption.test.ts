// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clientAgreements,
  clientFeedback,
  clientIdentityDocuments,
  clientNotes,
  clientSecondaryBureauFreezes,
  clients,
  creditAccounts,
  creditReports,
  deletionCharges,
  disclosureAcknowledgments,
  disputeLetterLibrary,
  disputeLetterRevisions,
  disputeOutcomes,
  disputes,
  invoiceLineItems,
  invoicePayments,
  invoices,
  itemCorrections,
  messageThreads,
  messages,
  negativeItems,
  paymentAuditLog,
  serviceEngagements,
  servicesRenderedEvents,
  user,
} from '@/db/schema';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';
import { DECRYPTION_FAILED } from '@/lib/db-encryption';
import { createTableDb } from '@/__tests__/fixtures/table-db';

const KEY_1 = '11'.repeat(32);
const UNREADABLE_V3 = `v3:missing_key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}`;
const DAMAGED_ENVELOPE = `v3:k1:${'a'.repeat(24)}:truncated`;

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

function restoreEnv() {
  if (originalEnv.keyring === undefined) delete process.env.ENCRYPTION_KEYRING;
  else process.env.ENCRYPTION_KEYRING = originalEnv.keyring;
  if (originalEnv.activeKeyId === undefined) delete process.env.ENCRYPTION_ACTIVE_KEY_ID;
  else process.env.ENCRYPTION_ACTIVE_KEY_ID = originalEnv.activeKeyId;
  if (originalEnv.legacyKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEnv.legacyKey;
}

const holder = vi.hoisted(() => ({
  db: null as unknown,
  portalUser: { id: 'portal-user-1' } as { id: string } | null,
  loggedEvents: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/db/client', () => ({ db: new Proxy({}, { get: (_t, key) => (holder.db as Record<string | symbol, unknown>)[key] }) }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: async () => holder.portalUser }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: async () => 'client-1' }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: async () => undefined }));
vi.mock('@/lib/admin-activity', () => ({ recordAdminActivity: async () => undefined }));
vi.mock('@/lib/email-service', () => ({ triggerAutomation: async () => 1 }));
vi.mock('@/lib/client-requests/hooks', () => ({
  onDocumentUploaded: async () => undefined,
  onDocumentAccepted: async () => undefined,
  onDocumentRejected: async () => undefined,
  onAgreementCancelled: async () => undefined,
  onAgreementExpired: async () => undefined,
}));
vi.mock('@/lib/compliance-gate-sync', async () => {
  const { gateRecordsFor } = await import('@/__tests__/fixtures/compliance-gate');
  return {
    syncComplianceGate: async () => gateRecordsFor(),
  };
});
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '127.0.0.1' }) }));
vi.mock('@/lib/server-logger', () => ({
  logServerEvent: (event: Record<string, unknown>) => { holder.loggedEvents.push(event); },
}));

beforeAll(() => { setKeyring('k1', { k1: KEY_1 }); });
afterAll(() => { restoreEnv(); });

function makeCapturingStore() {
  const inserted = new Map<unknown, Array<Record<string, unknown>>>();
  const updated = new Map<unknown, Array<Record<string, unknown>>>();
  const store = createTableDb((_table, rows) => rows);

  store.db.insert = ((table: unknown) => ({
    values: (raw: Record<string, unknown> | Array<Record<string, unknown>>) => {
      const batch = Array.isArray(raw) ? raw : [raw];
      inserted.set(table, [...(inserted.get(table) ?? []), ...batch]);
      store.tables.set(table, [...(store.tables.get(table) ?? []), ...batch]);
      const result = {
        returning: async () => batch,
        onConflictDoNothing: () => ({ returning: async () => batch }),
        onConflictDoUpdate: ({ set }: { set: Record<string, unknown> }) => {
          updated.set(table, [...(updated.get(table) ?? []), set]);
          return { returning: async () => [{ ...batch[0], ...set }] };
        },
        then: (resolve: (v: unknown) => void) => resolve(batch),
      };
      return result;
    },
  })) as unknown as typeof store.db.insert;

  store.db.update = ((table: unknown) => ({
    set: (vals: Record<string, unknown>) => {
      updated.set(table, [...(updated.get(table) ?? []), vals]);
      const rows = (store.tables.get(table) ?? []).map((r) => ({ ...r, ...vals }));
      store.tables.set(table, rows);
      const chain = {
        where: () => ({
          returning: async () => (rows.length ? [rows[0]] : [{ id: 'row-1', clientId: 'client-1' }]),
          then: (resolve: (v: unknown) => void) => resolve(undefined),
        }),
      };
      return chain;
    },
  })) as unknown as typeof store.db.update;

  (store.db as unknown as { execute: () => Promise<{ rows: unknown[] }> }).execute = async () => ({ rows: [] });
  holder.db = store.db;
  return { store, inserted, updated };
}

describe('Issue #120 Part 1 column encryption', () => {
  beforeEach(() => {
    setKeyring('k1', { k1: KEY_1 });
    holder.portalUser = { id: 'portal-user-1' };
    holder.loggedEvents = [];
  });

  // 1 & 2. dispute_letter_revisions.prompt_used + lint_findings
  describe('dispute_letter_revisions (prompt_used & lint_findings)', () => {
    it('stops saving prompt_used (writes null) and encrypts lint_findings on write, reading both encrypted and legacy plain rows', async () => {
      const { store, inserted } = makeCapturingStore();
      const { createDatabaseLetterTransaction, saveDisputeLetterInTransaction } = await import('@/lib/dispute-letter-workflow');
      const { GET } = await import('@/app/api/workspace/disputes/[id]/letter/route');

      store.tables.set(disputes, [{
        id: 'disp-1',
        clientId: 'client-1',
        status: 'draft',
        sentAt: null,
        letterContent: encrypt('Dear Equifax, please investigate Acme Bank.'),
        reasonCodes: '["inaccurate_balance"]',
        creditorName: encrypt('Acme Bank'),
        accountNumber: '****1234',
        bureau: 'equifax',
        letterContextSnapshot: null,
        letterTemplateId: null,
        escalationPath: null,
        methodology: null,
        disputeType: 'bureau',
      }]);
      store.tables.set(disputeLetterRevisions, []);
      store.tables.set(disputeLetterLibrary, []);

      const tx = createDatabaseLetterTransaction(store.db as never);
      tx.lockDispute = async () => ({
        id: 'disp-1',
        status: 'draft',
        sentAt: null,
        letterContent: 'Dear Equifax, please investigate Acme Bank.',
        reasonCodes: ['inaccurate_balance'],
        creditorName: 'Acme Bank',
        storedCreditorName: encrypt('Acme Bank'),
        originalCreditor: null,
        accountNumber: '****1234',
        bureau: 'equifax',
        identityTheftFlag: false,
        letterContextSnapshot: null,
      });

      const saved = await saveDisputeLetterInTransaction(tx, {
        disputeId: 'disp-1',
        content: 'Dear Equifax, I will consider legal action against Acme Bank.',
        source: 'ai_rewrite',
        actorUserId: 'staff-1',
        acknowledgeWarnings: true,
        promptUsed: 'SECRET PROMPT WITH CLIENT INFO',
      });
      expect(saved.kind).toBe('saved');
      const writtenRev = inserted.get(disputeLetterRevisions)?.[0];
      expect(writtenRev).toBeDefined();
      expect(writtenRev!.promptUsed).toBeNull();
      expect(isCiphertextValue(writtenRev!.lintFindings)).toBe(true);
      expect(String(writtenRev!.lintFindings)).not.toContain('threat_language');
      expect(JSON.parse(decrypt(String(writtenRev!.lintFindings))!)).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'threat_language' })]),
      );

      // Read encrypted + legacy plain + unreadable lint_findings via GET /api/workspace/disputes/[id]/letter
      store.tables.set(disputeLetterRevisions, [
        {
          id: 'rev-enc',
          disputeId: 'disp-1',
          revision: 3,
          source: 'ai_rewrite',
          toneLabel: null,
          warningsAcknowledged: true,
          acknowledgedBy: 'staff-1',
          createdBy: 'staff-1',
          createdAt: new Date('2026-12-21T00:00:00Z'),
          content: encrypt('Rev 3 letter'),
          promptUsed: null,
          lintFindings: writtenRev!.lintFindings,
          generationMetadata: null,
        },
        {
          id: 'rev-plain',
          disputeId: 'disp-1',
          revision: 2,
          source: 'manual',
          toneLabel: null,
          warningsAcknowledged: false,
          acknowledgedBy: null,
          createdBy: 'staff-1',
          createdAt: new Date('2026-12-20T00:00:00Z'),
          content: 'Rev 2 legacy letter',
          promptUsed: 'legacy prompt',
          lintFindings: JSON.stringify([{ code: 'legacy_warn', severity: 'warn' }]),
          generationMetadata: null,
        },
        {
          id: 'rev-bad',
          disputeId: 'disp-1',
          revision: 1,
          source: 'manual',
          toneLabel: null,
          warningsAcknowledged: false,
          acknowledgedBy: null,
          createdBy: 'staff-1',
          createdAt: new Date('2026-12-19T00:00:00Z'),
          content: encrypt('Rev 1 letter'),
          promptUsed: null,
          lintFindings: UNREADABLE_V3,
          generationMetadata: null,
        },
      ]);

      const response = await GET(new NextRequest('http://localhost/api/workspace/disputes/disp-1/letter'), { params: Promise.resolve({ id: 'disp-1' }) });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.revisions).toHaveLength(3);
      expect(body.revisions[0].lint_findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'threat_language' })]));
      expect(body.revisions[1].lint_findings).toEqual([{ code: 'legacy_warn', severity: 'warn' }]);
      expect(body.revisions[2].lint_findings).toBeNull();
      expect(body.revisions.map((r: { lint_findings_unreadable: boolean }) => r.lint_findings_unreadable)).toEqual([false, false, true]);
    });
  });

  // 3. fcra_compliance_items.creditor_name
  describe('fcra_compliance_items.creditor_name', () => {
    it('encrypts creditorName on write via encryptFcraCreditorName and decodes plain & encrypted rows', async () => {
      const { encryptFcraCreditorName, readableCreditorName } = await import('@/lib/db-encryption');
      const cipher = encryptFcraCreditorName('Midland Credit Management');
      expect(isCiphertextValue(cipher)).toBe(true);
      expect(cipher).not.toContain('Midland');
      expect(readableCreditorName(cipher)).toBe('Midland Credit Management');
      expect(readableCreditorName('Legacy Plain Creditor')).toBe('Legacy Plain Creditor');
      expect(() => encryptFcraCreditorName(DAMAGED_ENVELOPE)).toThrow();
    });
  });

  // 4. invoice_line_items.description
  describe('invoice_line_items.description', () => {
    it('encrypts description on write, reads plain & encrypted rows in listRoundInvoices and portal invoices, and handles unreadable lines safely', async () => {
      const { store } = makeCapturingStore();
      const { listRoundInvoices } = await import('@/lib/round-invoice-store');
      const { GET: portalInvoicesGet } = await import('@/app/api/portal/invoices/route');
      const { encryptInvoiceLineDescription } = await import('@/lib/db-encryption');

      const encDesc = encryptInvoiceLineDescription('Collection deleted — Alpha Bank (Experian)');
      expect(isCiphertextValue(encDesc)).toBe(true);
      expect(encDesc).not.toContain('Alpha Bank');

      store.tables.set(invoices, [{
        id: 'inv-1',
        clientId: 'client-1',
        serviceEngagementId: 'eng-1',
        invoiceNumber: 'INV-2026-0001',
        disputeRound: 1,
        status: 'pending',
        amount: 30000,
        issuedAt: new Date('2026-12-20T00:00:00Z'),
        createdAt: new Date('2026-12-19T00:00:00Z'),
      }]);
      store.tables.set(invoiceLineItems, [
        { id: 'line-enc', invoiceId: 'inv-1', kind: 'deletion', description: encDesc, amountCents: 10000, deletionChargeId: null, createdAt: new Date('2026-12-19T00:00:00Z') },
        { id: 'line-plain', invoiceId: 'inv-1', kind: 'deletion', description: 'Charge-off deleted — Beta Bank (Equifax)', amountCents: 10000, deletionChargeId: null, createdAt: new Date('2026-12-19T00:00:00Z') },
        { id: 'line-bad', invoiceId: 'inv-1', kind: 'deletion', description: UNREADABLE_V3, amountCents: 10000, deletionChargeId: null, createdAt: new Date('2026-12-19T00:00:00Z') },
      ]);
      store.tables.set(invoicePayments, []);
      store.tables.set(deletionCharges, []);
      store.tables.set(creditReports, []);

      // Staff list view still loads, sorts by decrypted description, never leaks ciphertext or [decryption-failed]
      const staffInvoices = await listRoundInvoices('client-1');
      expect(staffInvoices).toHaveLength(1);
      const staffDescs = staffInvoices[0].lines.map((l) => l.description);
      expect(staffDescs).toContain('Collection deleted — Alpha Bank (Experian)');
      expect(staffDescs).toContain('Charge-off deleted — Beta Bank (Equifax)');
      expect(staffDescs).toContain('This line description could not be read.');
      expect(JSON.stringify(staffInvoices)).not.toContain(UNREADABLE_V3);
      expect(JSON.stringify(staffInvoices)).not.toContain(DECRYPTION_FAILED);

      // Portal list view still loads and never leaks ciphertext or [decryption-failed]
      const portalRes = await portalInvoicesGet();
      expect(portalRes.status).toBe(200);
      const portalBody = await portalRes.json();
      const portalDescs = portalBody.invoices[0].lines.map((l: { description: string }) => l.description);
      expect(portalDescs).toContain('Collection deleted — Alpha Bank (Experian)');
      expect(portalDescs).toContain('Charge-off deleted — Beta Bank (Equifax)');
      expect(portalDescs).toContain('This line description could not be read.');
      expect(JSON.stringify(portalBody)).not.toContain(UNREADABLE_V3);
      expect(JSON.stringify(portalBody)).not.toContain(DECRYPTION_FAILED);
    });

    it('refuses to issue an invoice with an unreadable line description and logs via logServerEvent', async () => {
      const { store } = makeCapturingStore();
      const now = new Date('2026-12-21T00:00:00Z');
      const { issueRoundInvoice } = await import('@/lib/round-invoice-store');

      store.tables.set(clients, [{ id: 'client-1', archivedAt: null }]);
      store.tables.set(serviceEngagements, [{
        id: 'eng-1',
        clientId: 'client-1',
        serviceType: 'credit_restoration',
        status: 'active',
        closureReason: null,
        salesChannel: 'in_person',
        servicePeriodEndsAt: null,
        resultsAchievedAt: null,
        resultsVerificationReportDate: null,
        resultsVerifiedAt: null,
      }]);
      store.tables.set(servicesRenderedEvents, [{
        id: 'sre-1',
        serviceEngagementId: 'eng-1',
        eventType: 'first_dispute_package_submitted',
        occurredAt: new Date('2026-12-01T00:00:00Z'),
      }]);
      store.tables.set(invoices, [{
        id: 'inv-bad',
        clientId: 'client-1',
        serviceEngagementId: 'eng-1',
        invoiceNumber: 'INV-BAD-1',
        disputeRound: 1,
        status: 'draft',
        amount: 10000,
        issuedAt: null,
        createdAt: now,
      }]);
      store.tables.set(invoiceLineItems, [{
        id: 'line-bad',
        lineId: 'line-bad',
        invoiceId: 'inv-bad',
        kind: 'deletion',
        description: UNREADABLE_V3,
        amountCents: 10000,
        deletionChargeId: 'dc-1',
        chargeStatus: 'verified',
        chargeInvoiceLineItemId: 'line-bad',
        chargeEngagementId: 'eng-1',
        createdAt: now,
      }]);
      store.tables.set(deletionCharges, [{
        id: 'dc-1',
        clientId: 'client-1',
        serviceEngagementId: 'eng-1',
        status: 'verified',
        invoiceLineItemId: 'line-bad',
        creditLineItemId: null,
        refundPaymentId: null,
        reinsertionFlaggedAt: null,
      }]);

      const outcome = await issueRoundInvoice({
        invoiceId: 'inv-bad',
        actorUserId: 'staff-1',
        ipAddress: '127.0.0.1',
        now,
      });
      expect(outcome).toMatchObject({
        result: 'rejected',
        status: 409,
        code: 'INVOICE_LINE_UNREADABLE',
      });
      expect(holder.loggedEvents.some((e) => e.event === 'round_invoice.line_description_unreadable')).toBe(true);
    });
  });

  // 5. consumer_profiles middleName, addressCity, addressState, addressZip
  describe('consumer_profiles (middleName, addressCity, addressState, addressZip)', () => {
    it('encrypts all four fields on write and decrypts both encrypted and legacy plain rows in buildPiiDiscrepancies', async () => {
      const { encryptConsumerProfileData, decryptConsumerProfileData } = await import('@/lib/db-encryption');
      const { buildPiiDiscrepancies } = await import('@/lib/credit-analysis-pii');

      const encrypted = encryptConsumerProfileData({
        firstName: 'Jane',
        middleName: 'Marie',
        lastName: 'Doe',
        addressStreet: '123 Main St',
        addressCity: 'Albany',
        addressState: 'NY',
        addressZip: '12207',
        ssnLast4: '1234',
        dateOfBirth: '1990-01-01',
      });
      for (const [k, plain] of [['middleName', 'Marie'], ['addressCity', 'Albany'], ['addressState', 'NY'], ['addressZip', '12207']] as const) {
        expect(isCiphertextValue(encrypted[k])).toBe(true);
        // Not a substring check: random hex can hold the ZIP code by chance.
        expect(encrypted[k]).not.toBe(plain);
      }
      const roundtrip = decryptConsumerProfileData(encrypted);
      expect(roundtrip.middleName).toBe('Marie');
      expect(roundtrip.addressCity).toBe('Albany');
      expect(roundtrip.addressState).toBe('NY');
      expect(roundtrip.addressZip).toBe('12207');

      // Matching encrypted TU row with legacy plain EQ row produces NO false discrepancy
      const noMismatch = buildPiiDiscrepancies('client-1', 'rep-1', [
        {
          bureau: 'transunion',
          firstName: encrypted.firstName as string,
          lastName: encrypted.lastName as string,
          addressStreet: encrypted.addressStreet as string,
          addressCity: encrypted.addressCity as string,
          addressState: encrypted.addressState as string,
          addressZip: encrypted.addressZip as string,
          ssnLast4: null,
          dateOfBirth: null,
        },
        {
          bureau: 'equifax',
          firstName: 'Jane',
          lastName: 'Doe',
          addressStreet: '123 Main St',
          addressCity: 'Albany',
          addressState: 'NY',
          addressZip: '12207',
          ssnLast4: null,
          dateOfBirth: null,
        },
      ]);
      expect(noMismatch).toEqual([]);

      // Unreadable addressCity never leaks [decryption-failed] into discrepancy rows
      const withUnreadable = buildPiiDiscrepancies('client-1', 'rep-1', [
        {
          bureau: 'transunion',
          firstName: encrypt('Jane'),
          lastName: encrypt('Doe'),
          addressStreet: encrypt('123 Main St'),
          addressCity: UNREADABLE_V3,
          addressState: encrypt('NY'),
          addressZip: encrypt('12207'),
          ssnLast4: null,
          dateOfBirth: null,
        },
        {
          bureau: 'equifax',
          firstName: encrypt('Jane'),
          lastName: encrypt('Doe'),
          addressStreet: encrypt('123 Main St'),
          addressCity: encrypt('Albany'),
          addressState: encrypt('NY'),
          addressZip: encrypt('12207'),
          ssnLast4: null,
          dateOfBirth: null,
        },
      ]);
      expect(JSON.stringify(withUnreadable)).not.toContain(DECRYPTION_FAILED);
      // Unknown is not missing: the other bureau's readable address is no discrepancy.
      expect(withUnreadable).toEqual([]);
    });
  });

  // 6. client_notes.content
  describe('client_notes.content', () => {
    it('encrypts on POST /api/workspace/notes, decrypts encrypted & plain rows on GET, shows plain fallback on unreadable row, and refuses damaged input', async () => {
      const { store, inserted } = makeCapturingStore();
      store.tables.set(clients, [{ id: 'client-1', firstName: encrypt('Jane'), lastName: encrypt('Doe') }]);
      store.tables.set(user, [{ id: 'staff-1', name: 'Sam Staff' }]);
      store.tables.set(clientNotes, []);

      const { GET, POST } = await import('@/app/api/workspace/notes/route');

      const badRes = await POST(new NextRequest('http://localhost/api/workspace/notes', {
        method: 'POST',
        body: JSON.stringify({ client_id: 'client-1', content: DAMAGED_ENVELOPE }),
        headers: { 'content-type': 'application/json' },
      }));
      expect(badRes.status).toBe(400);

      const postRes = await POST(new NextRequest('http://localhost/api/workspace/notes', {
        method: 'POST',
        body: JSON.stringify({ client_id: 'client-1', content: 'Sensitive client medical detail' }),
        headers: { 'content-type': 'application/json' },
      }));
      expect(postRes.status).toBe(201);
      const written = inserted.get(clientNotes)?.[0];
      expect(isCiphertextValue(written?.content)).toBe(true);
      expect(String(written?.content)).not.toContain('Sensitive client medical detail');

      store.tables.set(clientNotes, [
        { id: 'n-enc', clientId: 'client-1', authorId: 'staff-1', content: written!.content, createdAt: new Date('2026-12-21T00:00:00Z'), updatedAt: new Date('2026-12-21T00:00:00Z') },
        { id: 'n-plain', clientId: 'client-1', authorId: 'staff-1', content: 'Legacy plain note', createdAt: new Date('2026-12-20T00:00:00Z'), updatedAt: new Date('2026-12-20T00:00:00Z') },
        { id: 'n-bad', clientId: 'client-1', authorId: 'staff-1', content: UNREADABLE_V3, createdAt: new Date('2026-12-19T00:00:00Z'), updatedAt: new Date('2026-12-19T00:00:00Z') },
      ]);

      const getRes = await GET(new NextRequest('http://localhost/api/workspace/notes?client_id=client-1'));
      expect(getRes.status).toBe(200);
      const body = await getRes.json();
      expect(body.items.map((i: { content: string }) => i.content)).toEqual([
        'Sensitive client medical detail',
        'Legacy plain note',
        'This note could not be read.',
      ]);
      expect(JSON.stringify(body)).not.toContain(UNREADABLE_V3);
      expect(JSON.stringify(body)).not.toContain(DECRYPTION_FAILED);
    });
  });

  // 7. clients.notes
  describe('clients.notes', () => {
    it('encrypts clients.notes on createClient/updateClient and reads encrypted, legacy plain, and unreadable rows cleanly', async () => {
      const { store, inserted, updated } = makeCapturingStore();
      store.tables.set(clients, []);
      store.tables.set(user, []);

      const { createClient, listClients, updateClient } = await import('@/lib/client-workspace/client-store');

      await createClient({
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@example.com',
        phone: '555-123-4567',
        streetAddress: null,
        city: null,
        state: null,
        zipCode: null,
        dateOfBirth: null,
        ssnLast4: null,
        notes: 'Confidential onboarding note',
        userId: null,
        serviceType: null,
        now: new Date('2026-12-21T00:00:00Z'),
      });
      const created = inserted.get(clients)?.[0];
      expect(isCiphertextValue(created?.notes)).toBe(true);
      expect(String(created?.notes)).not.toContain('Confidential onboarding note');

      await updateClient(String(created!.id), { notes: 'Updated confidential note' }, new Date('2026-12-22T00:00:00Z'));
      const upd = updated.get(clients)?.[0];
      expect(isCiphertextValue(upd?.notes)).toBe(true);
      expect(decrypt(String(upd?.notes))).toBe('Updated confidential note');

      store.tables.set(clients, [
        { id: 'c-enc', firstName: encrypt('Jane'), lastName: encrypt('Doe'), email: 'a@example.com', notes: encrypt('Encrypted note'), status: 'active', archivedAt: null, createdAt: new Date('2026-12-21T00:00:00Z') },
        { id: 'c-plain', firstName: encrypt('John'), lastName: encrypt('Smith'), email: 'b@example.com', notes: 'Legacy plain note', status: 'active', archivedAt: null, createdAt: new Date('2026-12-20T00:00:00Z') },
        { id: 'c-bad', firstName: encrypt('Alex'), lastName: encrypt('Ray'), email: 'c@example.com', notes: UNREADABLE_V3, status: 'active', archivedAt: null, createdAt: new Date('2026-12-19T00:00:00Z') },
      ]);
      const listed = await listClients({ search: '', status: null, includeArchived: true, archivedOnly: false, sortBy: 'created_at', sortOrder: 'desc', limit: 10, offset: 0 });
      expect(listed.items.map((r) => r.notes)).toEqual(['Encrypted note', 'Legacy plain note', null]);
      expect(listed.items.map((r) => r.notesUnreadable)).toEqual([false, false, true]);
      expect(JSON.stringify(listed)).not.toContain(DECRYPTION_FAILED);
    });
  });

  // 8. messages.content (portal + workspace)
  describe('messages.content', () => {
    it('encrypts on portal and workspace POST, reads encrypted & plain rows on GET, shows fallback for unreadable row, and refuses damaged input', async () => {
      const { store, inserted } = makeCapturingStore();
      const now = new Date('2026-12-21T00:00:00Z');
      store.tables.set(messageThreads, [{ id: 'thread-1', clientId: 'client-1', subject: 'Docs', status: 'open', lastMessageAt: now, unreadByClient: 0, unreadByAdmin: 0, createdAt: now }]);
      store.tables.set(messages, []);
      store.tables.set(user, [{ id: 'staff-1', name: 'Sam Staff' }]);

      const portalMessages = await import('@/app/api/portal/messages/route');
      const workspaceMessages = await import('@/app/api/workspace/messages/route');

      const badPortal = await portalMessages.POST(new NextRequest('http://localhost/api/portal/messages', {
        method: 'POST',
        body: JSON.stringify({ thread_id: 'thread-1', content: DAMAGED_ENVELOPE }),
        headers: { 'content-type': 'application/json' },
      }));
      expect(badPortal.status).toBe(400);

      const okPortal = await portalMessages.POST(new NextRequest('http://localhost/api/portal/messages', {
        method: 'POST',
        body: JSON.stringify({ thread_id: 'thread-1', content: 'Client private question' }),
        headers: { 'content-type': 'application/json' },
      }));
      expect(okPortal.status).toBe(200);

      const okStaff = await workspaceMessages.POST(new NextRequest('http://localhost/api/workspace/messages', {
        method: 'POST',
        body: JSON.stringify({ threadId: 'thread-1', content: 'Staff private reply' }),
        headers: { 'content-type': 'application/json' },
      }));
      expect(okStaff.status).toBe(200);

      const writtenMsgs = inserted.get(messages) ?? [];
      expect(writtenMsgs).toHaveLength(2);
      expect(isCiphertextValue(writtenMsgs[0].content)).toBe(true);
      expect(String(writtenMsgs[0].content)).not.toContain('Client private question');
      expect(isCiphertextValue(writtenMsgs[1].content)).toBe(true);
      expect(String(writtenMsgs[1].content)).not.toContain('Staff private reply');

      // This fake keeps a counter's SQL as the value, so put plain numbers back before reading.
      store.tables.set(messageThreads, [{ id: 'thread-1', clientId: 'client-1', subject: 'Docs', status: 'open', lastMessageAt: now, unreadByClient: 1, unreadByAdmin: 1, createdAt: now }]);
      store.tables.set(messages, [
        { id: 'm-1', threadId: 'thread-1', senderId: 'portal-user-1', senderType: 'client', content: writtenMsgs[0].content, isRead: false, readAt: null, createdAt: now },
        { id: 'm-2', threadId: 'thread-1', senderId: 'staff-1', senderType: 'admin', content: 'Legacy plain message', isRead: false, readAt: null, createdAt: now },
        { id: 'm-3', threadId: 'thread-1', senderId: 'staff-1', senderType: 'admin', content: UNREADABLE_V3, isRead: false, readAt: null, createdAt: now },
      ]);

      const portalGet = await portalMessages.GET(new NextRequest('http://localhost/api/portal/messages?thread_id=thread-1'));
      expect(portalGet.status).toBe(200);
      const portalJson = await portalGet.json();
      expect(portalJson.messages.map((m: { content: string }) => m.content)).toEqual([
        'Client private question',
        'Legacy plain message',
        'This message could not be read.',
      ]);
      expect(JSON.stringify(portalJson)).not.toContain(DECRYPTION_FAILED);

      const staffGet = await workspaceMessages.GET(new NextRequest('http://localhost/api/workspace/messages?thread_id=thread-1'));
      expect(staffGet.status).toBe(200);
      const staffJson = await staffGet.json();
      expect(staffJson.messages.map((m: { content: string }) => m.content)).toEqual([
        'Client private question',
        'Legacy plain message',
        'This message could not be read.',
      ]);
      expect(JSON.stringify(staffJson)).not.toContain(DECRYPTION_FAILED);
    });
  });

  // 9. client_feedback.comment
  describe('client_feedback.comment', () => {
    it('encrypts comment on POST and reads encrypted, plain, and unreadable rows on GET', async () => {
      const { store, inserted } = makeCapturingStore();
      store.tables.set(clientFeedback, []);
      const { GET, POST } = await import('@/app/api/portal/feedback/route');

      const postRes = await POST(new NextRequest('http://localhost/api/portal/feedback', {
        method: 'POST',
        body: JSON.stringify({ rating: 5, comment: 'Great experience with my case' }),
        headers: { 'content-type': 'application/json' },
      }));
      expect(postRes.status).toBe(201);
      expect((await postRes.json()).comment).toBe('Great experience with my case');
      const written = inserted.get(clientFeedback)?.[0];
      expect(isCiphertextValue(written?.comment)).toBe(true);
      expect(String(written?.comment)).not.toContain('Great experience');

      store.tables.set(clientFeedback, [
        { id: 'f-1', clientId: 'client-1', context: 'portal_overall', rating: 5, comment: written!.comment, createdAt: new Date() },
        { id: 'f-2', clientId: 'client-1', context: 'portal_overall', rating: 4, comment: 'Legacy feedback', createdAt: new Date() },
        { id: 'f-3', clientId: 'client-1', context: 'portal_overall', rating: 3, comment: UNREADABLE_V3, createdAt: new Date() },
      ]);
      const getRes = await GET(new NextRequest('http://localhost/api/portal/feedback'));
      expect(getRes.status).toBe(200);
      const body = await getRes.json();
      expect(body.feedback.map((f: { comment: string | null }) => f.comment)).toEqual([
        'Great experience with my case',
        'Legacy feedback',
        'This text could not be read.',
      ]);
    });
  });

  // 10-12. negative_items.notes, manual_reason, disposition_reason + 15. item_corrections.reason
  describe('negative_items (notes, manual_reason, disposition_reason) & item_corrections.reason', () => {
    it('encrypts on write and decrypts encrypted & legacy plain rows cleanly', async () => {
      const { store, inserted, updated } = makeCapturingStore();
      store.tables.set(creditReports, [{ id: 'rep-1', clientId: 'client-1', bureau: 'equifax', serviceEngagementId: null }]);
      store.tables.set(creditAccounts, [{ id: 'acc-1', clientId: 'client-1', creditReportId: 'rep-1', creditorName: encrypt('Orig Bank'), accountNumber: '1234', balance: 500 }]);
      store.tables.set(negativeItems, []);
      store.tables.set(itemCorrections, []);

      const { addManualItem, loadCorrections, saveCorrection, setDisposition } = await import('@/lib/report-view/corrections-store');
      const { loadEffectiveNegativeItems } = await import('@/lib/report-view/effective-items');

      const manual = await addManualItem({
        clientId: 'client-1',
        creditReportId: 'rep-1',
        itemType: 'collection',
        creditorName: 'Acme Debt',
        onTransunion: true,
        onExperian: false,
        onEquifax: false,
        reason: 'Parser skipped page 9',
        actorUserId: 'staff-1',
        now: new Date('2026-12-20T00:00:00Z'),
      });
      expect(manual.result).toBe('created');
      const insertedItem = inserted.get(negativeItems)?.[0];
      expect(isCiphertextValue(insertedItem?.manualReason)).toBe(true);
      expect(String(insertedItem?.manualReason)).not.toContain('Parser skipped page 9');

      // setDisposition encrypts dispositionReason
      store.tables.set(negativeItems, [{ ...insertedItem!, disposition: 'disputable', reportEngagementId: null }]);
      const disp = await setDisposition({
        clientId: 'client-1',
        negativeItemId: String(insertedItem!.id),
        disposition: 'not_disputing',
        reason: 'Client confirmed debt is valid',
        actorUserId: 'staff-1',
        now: new Date('2026-12-21T00:00:00Z'),
      });
      expect(disp.result).toBe('updated');
      const dispUpdate = updated.get(negativeItems)?.[0];
      expect(isCiphertextValue(dispUpdate?.dispositionReason)).toBe(true);
      expect(String(dispUpdate?.dispositionReason)).not.toContain('Client confirmed debt');

      // loadEffectiveNegativeItems decrypts notes (JSON), manualReason, dispositionReason for both encrypted & plain rows
      const encNotes = encrypt(JSON.stringify({ matchConfidence: 0.92 }))!;
      store.tables.set(negativeItems, [
        {
          id: 'ni-enc',
          clientId: 'client-1',
          creditReportId: 'rep-1',
          creditorName: encrypt('Acme Debt'),
          itemType: 'collection',
          disposition: 'not_disputing',
          notes: encNotes,
          manualReason: insertedItem!.manualReason,
          dispositionReason: dispUpdate!.dispositionReason,
          createdAt: new Date(),
        },
        {
          id: 'ni-plain',
          clientId: 'client-1',
          creditReportId: 'rep-1',
          creditorName: 'Legacy Creditor',
          itemType: 'collection',
          disposition: 'not_disputing',
          notes: JSON.stringify({ matchConfidence: 0.8 }),
          manualReason: 'Legacy manual reason',
          dispositionReason: 'Legacy disposition reason',
          createdAt: new Date(),
        },
        {
          id: 'ni-bad',
          clientId: 'client-1',
          creditReportId: 'rep-1',
          creditorName: encrypt('Other Creditor'),
          itemType: 'collection',
          disposition: 'not_disputing',
          notes: UNREADABLE_V3,
          manualReason: UNREADABLE_V3,
          dispositionReason: UNREADABLE_V3,
          createdAt: new Date(),
        },
      ]);
      const loaded = await loadEffectiveNegativeItems({ clientId: 'client-1' }, { includeNotDisputing: true });
      expect(JSON.parse(loaded[0].notes!)).toEqual({ matchConfidence: 0.92 });
      expect(loaded[0].manualReason).toBe('Parser skipped page 9');
      expect(loaded[0].dispositionReason).toBe('Client confirmed debt is valid');
      expect(JSON.parse(loaded[1].notes!)).toEqual({ matchConfidence: 0.8 });
      expect(loaded[1].manualReason).toBe('Legacy manual reason');
      expect(loaded[1].dispositionReason).toBe('Legacy disposition reason');
      expect(loaded[2].notes).toBeNull();
      expect(loaded[2].manualReason).toBeNull();
      expect(loaded[2].dispositionReason).toBeNull();

      // item_corrections.reason
      const corr = await saveCorrection({
        clientId: 'client-1',
        creditReportId: 'rep-1',
        targetKind: 'credit_account',
        targetId: 'acc-1',
        field: 'creditor_name',
        value: 'Fixed Bank',
        reason: 'Typo in PDF extraction',
        actorUserId: 'staff-1',
        now: new Date('2026-12-21T00:00:00Z'),
      });
      expect(corr.result).toBe('saved');
      const writtenCorr = inserted.get(itemCorrections)?.[0];
      expect(isCiphertextValue(writtenCorr?.reason)).toBe(true);
      expect(String(writtenCorr?.reason)).not.toContain('Typo in PDF');

      store.tables.set(itemCorrections, [
        writtenCorr!,
        { id: 'c-plain', clientId: 'client-1', creditReportId: 'rep-1', targetKind: 'credit_account', targetId: 'acc-1', field: 'balance', originalValue: '500', correctedValue: '250', reason: 'Legacy reason', createdAt: new Date() },
        { id: 'c-bad', clientId: 'client-1', creditReportId: 'rep-1', targetKind: 'credit_account', targetId: 'acc-1', field: 'balance', originalValue: '500', correctedValue: '250', reason: UNREADABLE_V3, createdAt: new Date() },
      ]);
      const loadedCorrs = await loadCorrections('client-1', 'rep-1');
      expect(loadedCorrs.map((c) => c.reason)).toEqual([
        'Typo in PDF extraction',
        'Legacy reason',
        'This reason could not be read.',
      ]);
    });
  });

  // 13 & 14. disputes.response_notes, disputes.escalation_reason, dispute_outcomes.notes
  describe('disputes (response_notes, escalation_reason) & dispute_outcomes.notes', () => {
    it('encrypts on PUT /api/workspace/disputes/[id] and decrypts encrypted & plain rows on GET', async () => {
      const { store, inserted, updated } = makeCapturingStore();
      store.tables.set(clients, [{ id: 'client-1', firstName: encrypt('Jane'), lastName: encrypt('Doe'), archivedAt: null }]);
      store.tables.set(disputes, [{
        id: 'disp-1',
        clientId: 'client-1',
        negativeItemId: null,
        itemKind: 'tradeline',
        itemId: null,
        bureau: 'equifax',
        disputeReason: 'Inaccurate balance',
        disputeType: 'bureau',
        status: 'sent',
        round: 1,
        sentAt: new Date('2026-11-01T00:00:00Z'),
        responseDeadline: new Date('2026-12-01T00:00:00Z'),
        responseReceivedAt: null,
        outcome: null,
        responseNotes: null,
        escalationReason: null,
        escalationHistory: null,
        creditorName: encrypt('Acme Bank'),
        accountNumber: '****1234',
        createdAt: new Date('2026-11-01T00:00:00Z'),
        updatedAt: new Date('2026-11-01T00:00:00Z'),
      }]);
      store.tables.set(disputeOutcomes, []);
      store.tables.set(clientIdentityDocuments, [{
        id: 'resp-doc-1',
        clientId: 'client-1',
        documentType: 'correspondence',
        evidenceType: 'correspondence',
        fileName: 'bureau-response.pdf',
        fileUrl: 'client-documents/client-1/correspondence/resp.pdf',
        fileSize: 1024,
        uploadedByKind: 'staff',
        reviewStatus: 'accepted',
        notes: null,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      }]);

      const { GET, PUT } = await import('@/app/api/workspace/disputes/[id]/route');

      const putRes = await PUT(new NextRequest('http://localhost/api/workspace/disputes/disp-1', {
        method: 'PUT',
        body: JSON.stringify({
          status: 'responded',
          outcome: 'updated',
          responseReceivedAt: '2026-12-02T00:00:00Z',
          responseDocumentId: 'resp-doc-1',
          responseNotes: 'Bureau reduced balance to zero',
          escalationReason: 'Need follow-up on late mark',
        }),
        headers: { 'content-type': 'application/json' },
      }), { params: Promise.resolve({ id: 'disp-1' }) });
      expect(putRes.status).toBe(200);
      const putJson = await putRes.json();
      expect(putJson.dispute.response_notes).toBe('Bureau reduced balance to zero');

      const dispSet = updated.get(disputes)?.[0];
      expect(isCiphertextValue(dispSet?.responseNotes)).toBe(true);
      expect(String(dispSet?.responseNotes)).not.toContain('Bureau reduced balance');
      expect(isCiphertextValue(dispSet?.escalationReason)).toBe(true);
      expect(String(dispSet?.escalationReason)).not.toContain('Need follow-up');

      const outcomeRow = inserted.get(disputeOutcomes)?.[0];
      expect(isCiphertextValue(outcomeRow?.notes)).toBe(true);
      expect(String(outcomeRow?.notes)).not.toContain('Bureau reduced balance');

      // GET with encrypted values
      const getEnc = await GET(new NextRequest('http://localhost/api/workspace/disputes/disp-1'), { params: Promise.resolve({ id: 'disp-1' }) });
      expect(getEnc.status).toBe(200);
      const encJson = await getEnc.json();
      expect(encJson.dispute.response_notes).toBe('Bureau reduced balance to zero');
      expect(encJson.dispute.escalation_reason).toBe('Need follow-up on late mark');

      // GET with legacy plain values
      store.tables.set(disputes, [{ ...store.tables.get(disputes)![0], responseNotes: 'Legacy response note', escalationReason: 'Legacy escalation' }]);
      const getPlain = await GET(new NextRequest('http://localhost/api/workspace/disputes/disp-1'), { params: Promise.resolve({ id: 'disp-1' }) });
      const plainJson = await getPlain.json();
      expect(plainJson.dispute.response_notes).toBe('Legacy response note');
      expect(plainJson.dispute.escalation_reason).toBe('Legacy escalation');

      // GET with unreadable values -> a plain notice (no ciphertext, no [decryption-failed])
      store.tables.set(disputes, [{ ...store.tables.get(disputes)![0], responseNotes: UNREADABLE_V3, escalationReason: UNREADABLE_V3 }]);
      const getBad = await GET(new NextRequest('http://localhost/api/workspace/disputes/disp-1'), { params: Promise.resolve({ id: 'disp-1' }) });
      const badJson = await getBad.json();
      expect(badJson.dispute.response_notes).toBe('This text could not be read.');
      expect(badJson.dispute.escalation_reason).toBe('This reason could not be read.');
    });
  });

  // 16. deletion_charges.rejection_reason & reversal_reason
  describe('deletion_charges.rejection_reason & reversal_reason', () => {
    it('matches encrypted and legacy plain "reinserted" in blockingIdentities and keeps unreadable rows blocked', async () => {
      const { blockingIdentities } = await import('@/lib/deletion-detection');
      const earlier = new Date('2026-11-01T00:00:00Z');
      const later = new Date('2026-12-01T00:00:00Z');

      const blocked = blockingIdentities([
        { identity: 'id-enc-reins', status: 'rejected', rejectionReason: encrypt('reinserted'), updatedAt: earlier },
        { identity: 'id-plain-reins', status: 'rejected', rejectionReason: 'reinserted', updatedAt: earlier },
        { identity: 'id-other-reason', status: 'rejected', rejectionReason: encrypt('duplicate'), updatedAt: earlier },
        { identity: 'id-unreadable', status: 'rejected', rejectionReason: UNREADABLE_V3, updatedAt: earlier },
      ], later);

      expect(blocked.has('id-enc-reins')).toBe(false);
      expect(blocked.has('id-plain-reins')).toBe(false);
      expect(blocked.has('id-other-reason')).toBe(true);
      expect(blocked.has('id-unreadable')).toBe(true);
    });
  });

  // 17. client_identity_documents.notes & rejection_reason
  describe('client_identity_documents (notes & rejection_reason)', () => {
    it('encrypts notes on recordClientDocument and rejectionReason on reviewClientDocument, decrypting both encrypted and plain rows', async () => {
      const { store, inserted, updated } = makeCapturingStore();
      store.tables.set(clientIdentityDocuments, []);
      store.tables.set(serviceEngagements, []);

      const { listClientDocuments, recordClientDocument } = await import('@/lib/client-documents/store');
      const { reviewClientDocument } = await import('@/lib/client-documents/review');
      const { listEvidenceDocuments } = await import('@/lib/client-documents/evidence');

      const created = await recordClientDocument({
        clientId: 'client-1',
        documentType: 'government_id',
        uploadedByKind: 'client',
        uploadedById: 'portal-user-1',
        fileName: 'id.pdf',
        storageKey: 'client-documents/client-1/id.pdf',
        fileSize: 1000,
        mimeType: 'application/pdf',
        notes: 'Passport photo page uploaded',
        now: new Date('2026-12-20T00:00:00Z'),
      });
      const writtenDoc = inserted.get(clientIdentityDocuments)?.[0];
      expect(isCiphertextValue(writtenDoc?.notes)).toBe(true);
      expect(String(writtenDoc?.notes)).not.toContain('Passport photo');

      // Review rejects with reason -> encrypted
      const reviewed = await reviewClientDocument({
        clientId: 'client-1',
        documentId: created.id,
        decision: 'reject',
        reason: 'Name on ID is cropped',
        actorUserId: 'staff-1',
        now: new Date('2026-12-21T00:00:00Z'),
      });
      expect(reviewed.result).toBe('updated');
      const rejUpdate = updated.get(clientIdentityDocuments)?.[0];
      expect(isCiphertextValue(rejUpdate?.rejectionReason)).toBe(true);
      expect(String(rejUpdate?.rejectionReason)).not.toContain('Name on ID is cropped');

      // Read encrypted, plain, and unreadable notes/rejectionReason
      store.tables.set(clientIdentityDocuments, [
        { id: 'd-enc', clientId: 'client-1', documentType: 'government_id', evidenceType: null, fileName: 'a.pdf', fileUrl: 'k1', fileSize: 1, mimeType: 'application/pdf', uploadedByKind: 'client', reviewStatus: 'accepted', notes: writtenDoc!.notes, rejectionReason: rejUpdate!.rejectionReason, createdAt: new Date('2026-12-23T00:00:00Z'), reviewedAt: new Date() },
        { id: 'd-plain', clientId: 'client-1', documentType: 'government_id', evidenceType: null, fileName: 'b.pdf', fileUrl: 'k2', fileSize: 1, mimeType: 'application/pdf', uploadedByKind: 'client', reviewStatus: 'accepted', notes: 'Legacy doc note', rejectionReason: 'Legacy rejection', createdAt: new Date('2026-12-22T00:00:00Z'), reviewedAt: new Date() },
        { id: 'd-bad', clientId: 'client-1', documentType: 'government_id', evidenceType: null, fileName: 'c.pdf', fileUrl: 'k3', fileSize: 1, mimeType: 'application/pdf', uploadedByKind: 'client', reviewStatus: 'accepted', notes: UNREADABLE_V3, rejectionReason: UNREADABLE_V3, createdAt: new Date('2026-12-21T00:00:00Z'), reviewedAt: new Date() },
      ]);

      const docs = await listClientDocuments('client-1');
      expect(docs.map((d) => d.rejectionReason)).toEqual(['Name on ID is cropped', 'Legacy rejection', 'This reason could not be read.']);

      const evidence = await listEvidenceDocuments({ id: 'client-1' });
      expect(evidence.map((e) => e.notes)).toEqual(['Passport photo page uploaded', 'Legacy doc note', 'This text could not be read.']);
    });
  });

  // 18. client_secondary_bureau_freezes.notes
  describe('client_secondary_bureau_freezes.notes', () => {
    it('encrypts notes on POST and decrypts encrypted, plain, and unreadable rows on GET', async () => {
      const { store, inserted } = makeCapturingStore();
      store.tables.set(clients, [{ id: 'client-1' }]);
      store.tables.set(clientSecondaryBureauFreezes, []);

      const { GET, POST } = await import('@/app/api/workspace/clients/[id]/secondary-bureau-freezes/route');

      const badRes = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/secondary-bureau-freezes', {
        method: 'POST',
        body: JSON.stringify({ bureau: 'lexisnexis', notes: DAMAGED_ENVELOPE }),
        headers: { 'content-type': 'application/json' },
      }), { params: Promise.resolve({ id: 'client-1' }) });
      expect(badRes.status).toBe(400);

      const postRes = await POST(new NextRequest('http://localhost/api/workspace/clients/client-1/secondary-bureau-freezes', {
        method: 'POST',
        body: JSON.stringify({ bureau: 'lexisnexis', freeze_status: 'requested', notes: 'PIN 4481 mailed to home' }),
        headers: { 'content-type': 'application/json' },
      }), { params: Promise.resolve({ id: 'client-1' }) });
      expect(postRes.status).toBe(201);
      expect((await postRes.json()).freeze.notes).toBe('PIN 4481 mailed to home');

      const written = inserted.get(clientSecondaryBureauFreezes)?.[0];
      expect(isCiphertextValue(written?.notes)).toBe(true);
      expect(String(written?.notes)).not.toContain('PIN 4481');

      store.tables.set(clientSecondaryBureauFreezes, [
        { id: 'f-1', clientId: 'client-1', bureau: 'lexisnexis', freezeStatus: 'requested', optOutRequested: false, requestedAt: null, confirmedAt: null, notes: written!.notes, createdAt: new Date(), updatedAt: new Date() },
        { id: 'f-2', clientId: 'client-1', bureau: 'innovis', freezeStatus: 'active', optOutRequested: false, requestedAt: null, confirmedAt: null, notes: 'Legacy freeze note', createdAt: new Date(), updatedAt: new Date() },
        { id: 'f-3', clientId: 'client-1', bureau: 'sagestream', freezeStatus: 'active', optOutRequested: false, requestedAt: null, confirmedAt: null, notes: UNREADABLE_V3, createdAt: new Date(), updatedAt: new Date() },
      ]);
      const getRes = await GET(new NextRequest('http://localhost/api/workspace/clients/client-1/secondary-bureau-freezes'), { params: Promise.resolve({ id: 'client-1' }) });
      expect(getRes.status).toBe(200);
      const body = await getRes.json();
      expect(body.freezes.map((f: { notes: string | null }) => f.notes)).toEqual(['PIN 4481 mailed to home', 'Legacy freeze note', null]);
    });
  });

  // 19. invoice_payments.notes
  describe('invoice_payments.notes', () => {
    it('encrypts notes on applyLedgerCommand and reads encrypted, plain, and unreadable rows in loadClientBilling', async () => {
      const { store, inserted } = makeCapturingStore();
      const now = new Date('2026-12-21T00:00:00Z');
      store.tables.set(clients, [{ id: 'client-1' }]);
      store.tables.set(serviceEngagements, []);
      store.tables.set(invoices, [{ id: 'inv-1', clientId: 'client-1', serviceEngagementId: null, invoiceNumber: 'INV-1', amount: 10000, status: 'pending', disputeRound: null, createdAt: now }]);
      store.tables.set(invoicePayments, []);
      store.tables.set(paymentAuditLog, []);
      store.tables.set(creditReports, []);

      const { applyLedgerCommand } = await import('@/lib/billing-store');
      const { loadClientBilling } = await import('@/lib/client-billing');

      // Record a refund on a paid invoice (refunds do not require payableFacts)
      store.tables.set(invoices, [{ id: 'inv-1', clientId: 'client-1', serviceEngagementId: null, invoiceNumber: 'INV-1', amount: 10000, status: 'paid', disputeRound: null, paidAt: now, createdAt: now }]);
      store.tables.set(invoicePayments, [{ id: 'pay-0', invoiceId: 'inv-1', clientId: 'client-1', kind: 'payment', method: 'check', amountCents: 10000, reference: null, receivedAt: now, notes: 'Legacy check note', createdAt: now }]);
      store.tables.set(deletionCharges, []);

      const res = await applyLedgerCommand({
        invoiceId: 'inv-1',
        command: { type: 'record_refund', method: 'check', amountCents: 2000, receivedAt: now, reference: null, notes: 'Partial courtesy refund' },
        actorUserId: 'staff-1',
        ipAddress: '127.0.0.1',
        now,
      });
      expect(res.result).toBe('applied');
      const writtenPay = inserted.get(invoicePayments)?.[0];
      expect(isCiphertextValue(writtenPay?.notes)).toBe(true);
      expect(String(writtenPay?.notes)).not.toContain('Partial courtesy refund');

      store.tables.set(invoicePayments, [
        { id: 'pay-enc', invoiceId: 'inv-1', clientId: 'client-1', kind: 'refund', method: 'check', amountCents: 2000, reference: null, receivedAt: now, notes: writtenPay!.notes, createdAt: now },
        { id: 'pay-plain', invoiceId: 'inv-1', clientId: 'client-1', kind: 'payment', method: 'check', amountCents: 10000, reference: null, receivedAt: now, notes: 'Legacy check note', createdAt: now },
        { id: 'pay-bad', invoiceId: 'inv-1', clientId: 'client-1', kind: 'payment', method: 'check', amountCents: 1000, reference: null, receivedAt: now, notes: UNREADABLE_V3, createdAt: now },
      ]);
      const billing = await loadClientBilling('client-1', now);
      expect(billing?.ledger.map((e) => e.notes)).toEqual(['Partial courtesy refund', 'Legacy check note', 'This text could not be read.']);
    });
  });

  // 20. client_agreements.cancellation_reason
  describe('client_agreements.cancellation_reason', () => {
    it('encrypts cancellationReason on PUT /api/workspace/agreements/[id] and cancelAgreementByClient, decrypting encrypted & plain rows on GET', async () => {
      const { store, updated } = makeCapturingStore();
      const now = new Date('2026-12-21T00:00:00Z');
      store.tables.set(clientAgreements, [{
        id: 'agr-1',
        clientId: 'client-1',
        status: 'pending',
        signedAt: null,
        cancellationDeadline: null,
        cancellationReason: null,
      }]);
      store.tables.set(disclosureAcknowledgments, []);

      const { GET, PUT } = await import('@/app/api/workspace/agreements/[id]/route');
      const putRes = await PUT(new NextRequest('http://localhost/api/workspace/agreements/agr-1', {
        method: 'PUT',
        body: JSON.stringify({ type: 'agreement', status: 'cancelled', cancellationReason: 'Client requested cancellation by phone' }),
        headers: { 'content-type': 'application/json' },
      }), { params: Promise.resolve({ id: 'agr-1' }) });
      expect(putRes.status).toBe(200);
      const written = updated.get(clientAgreements)?.[0];
      expect(isCiphertextValue(written?.cancellationReason)).toBe(true);
      expect(String(written?.cancellationReason)).not.toContain('Client requested cancellation');

      const getEnc = await GET(new NextRequest('http://localhost/api/workspace/agreements/agr-1?type=agreement'), { params: Promise.resolve({ id: 'agr-1' }) });
      expect(getEnc.status).toBe(200);
      expect((await getEnc.json()).cancellationReason).toBe('Client requested cancellation by phone');

      store.tables.set(clientAgreements, [{ id: 'agr-1', clientId: 'client-1', status: 'cancelled', cancellationReason: 'Legacy cancellation' }]);
      const getPlain = await GET(new NextRequest('http://localhost/api/workspace/agreements/agr-1?type=agreement'), { params: Promise.resolve({ id: 'agr-1' }) });
      expect((await getPlain.json()).cancellationReason).toBe('Legacy cancellation');

      store.tables.set(clientAgreements, [{ id: 'agr-1', clientId: 'client-1', status: 'cancelled', cancellationReason: UNREADABLE_V3 }]);
      const getBad = await GET(new NextRequest('http://localhost/api/workspace/agreements/agr-1?type=agreement'), { params: Promise.resolve({ id: 'agr-1' }) });
      expect((await getBad.json()).cancellationReason).toBe('This reason could not be read.');

      // Also verify cancelAgreementByClient encrypts its cancellationReason
      store.tables.set(clientAgreements, [{
        id: 'agr-2',
        clientId: 'client-1',
        status: 'signed',
        signedAt: new Date('2026-12-20T12:00:00Z'),
        cancellationDeadline: new Date('2026-12-24T23:59:59Z'),
      }]);
      const { cancelAgreementByClient } = await import('@/lib/client-agreements/cancel-store');
      const cancelled = await cancelAgreementByClient({ clientId: 'client-1', agreementId: 'agr-2', actorUserId: 'portal-user-1', now });
      expect(cancelled.result).toBe('cancelled');
      const cancelUpdates = updated.get(clientAgreements) ?? [];
      const clientCancel = cancelUpdates[cancelUpdates.length - 1];
      expect(isCiphertextValue(clientCancel?.cancellationReason)).toBe(true);
      expect(decrypt(String(clientCancel?.cancellationReason))).toBe('Cancelled by the client within the CROA Cancellation Window');
    });
  });
});
