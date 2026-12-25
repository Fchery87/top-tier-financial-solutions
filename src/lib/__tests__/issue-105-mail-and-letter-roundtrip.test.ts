// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  clientIdentityDocuments,
  clients,
  disputeLetterRevisions,
  disputes,
  evidencePackets,
  letterApprovals,
} from '@/db/schema';
import { decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';

const KEY_1 = '33'.repeat(32);
const UNREADABLE_V3 = `v3:unknown_key:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(32)}`;
const originalEnv = {
  keyring: process.env.ENCRYPTION_KEYRING,
  activeKeyId: process.env.ENCRYPTION_ACTIVE_KEY_ID,
  legacyKey: process.env.ENCRYPTION_KEY,
};

const state = vi.hoisted(() => ({
  disputes: [] as Array<Record<string, unknown>>,
  revisions: [] as Array<Record<string, unknown>>,
  clients: [] as Array<Record<string, unknown>>,
  docs: [] as Array<Record<string, unknown>>,
  packets: [] as Array<Record<string, unknown>>,
  approvals: [] as Array<Record<string, unknown>>,
  onBeforeReadyUpdate: null as null | (() => void),
}));

const dialect = new PgDialect();

function tableList(table: unknown): Array<Record<string, unknown>> {
  if (table === disputes) return state.disputes;
  if (table === disputeLetterRevisions) return state.revisions;
  if (table === clients) return state.clients;
  if (table === clientIdentityDocuments) return state.docs;
  if (table === evidencePackets) return state.packets;
  if (table === letterApprovals) return state.approvals;
  return [];
}

function makeDb() {
  const db = {
    select: () => {
      let table: unknown;
      let whereSql: SQL | undefined;
      let orderedDesc = false;
      const run = () => {
        let rows = [...tableList(table)];
        if (whereSql) {
          const q = dialect.sqlToQuery(whereSql);
          if (table === disputes && q.sql.includes('"disputes"."id" =')) {
            rows = rows.filter((r) => r.id === q.params[0]);
          } else if (table === disputeLetterRevisions && q.sql.includes('"dispute_letter_revisions"."id" =')) {
            rows = rows.filter((r) => r.id === q.params[0]);
          } else if (table === disputeLetterRevisions && q.sql.includes('"dispute_letter_revisions"."dispute_id" =')) {
            rows = rows.filter((r) => r.disputeId === q.params[0]);
          }
        }
        if (orderedDesc && table === disputeLetterRevisions) {
          rows.sort((a, b) => Number(b.revision) - Number(a.revision));
        }
        return rows.map((r) => ({ ...r }));
      };
      const chain = {
        from(next: unknown) { table = next; return chain; },
        where(next: SQL) { whereSql = next; return chain; },
        orderBy() { orderedDesc = true; return chain; },
        limit() { return chain; },
        then(resolve: (rows: unknown[]) => unknown, reject?: (err: unknown) => unknown) {
          return Promise.resolve(run()).then(resolve, reject);
        },
      };
      return chain;
    },
    insert: (table: unknown) => ({
      values: async (vals: Record<string, unknown>) => {
        tableList(table).push({ ...vals });
      },
    }),
    update: (table: unknown) => ({
      set: (vals: Record<string, unknown>) => ({
        where: (whereSql: SQL) => {
          const execute = async () => {
            if (table === disputes && 'deliveryStatus' in vals) {
              state.onBeforeReadyUpdate?.();
            }
            const q = dialect.sqlToQuery(whereSql);
            const list = tableList(table);
            const matched = list.filter((row) => {
              if (table !== disputes) return true;
              if (q.sql.includes('"disputes"."id" =') && row.id !== q.params[0]) return false;
              // Evaluate exact SQL equality on disputes.letter_content when present (mail-dispatch optimistic check).
              if (q.sql.includes('"disputes"."letter_content" =')) {
                const eqMatch = q.sql.match(/"disputes"\."letter_content" = \$(\d+)/);
                if (eqMatch) {
                  const expected = q.params[Number(eqMatch[1]) - 1];
                  if (row.letterContent !== expected) return false;
                }
              }
              return true;
            });
            for (const row of matched) Object.assign(row, vals);
            return matched.map((row) => ({ id: row.id }));
          };
          return {
            returning: execute,
            then(resolve: (res: unknown) => unknown, reject?: (err: unknown) => unknown) {
              return execute().then(resolve, reject);
            },
          };
        },
      }),
    }),
    execute: async () => {
      const row = state.disputes[0];
      if (!row) return { rows: [] };
      return {
        rows: [{
          id: row.id,
          status: row.status,
          sent_at: row.sentAt ?? null,
          letter_content: row.letterContent,
          reason_codes: row.reasonCodes ?? '["verification_required"]',
          creditor_name: row.creditorName ?? null,
          original_creditor: null,
          account_number: row.accountNumber ?? null,
          bureau: row.bureau ?? 'experian',
          identity_theft_flag: false,
          letter_context_snapshot: row.letterContextSnapshot ?? null,
          escalation_path: row.escalationPath ?? 'bureau',
          methodology: row.methodology ?? 'factual',
          dispute_type: row.disputeType ?? 'standard',
        }],
      };
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
  };
  return db;
}

const dbInstance = makeDb();
vi.mock('@/db/client', () => ({ db: dbInstance }));
vi.mock('@/lib/admin-session', () => ({ requireCapability: async () => ({ id: 'staff-1', email: 'staff@example.com' }) }));
vi.mock('@/lib/portal-session', () => ({ getPortalSessionUser: async () => ({ id: 'user-1' }) }));
vi.mock('@/lib/portal/client', () => ({ findPortalClientId: async () => 'client-1' }));
vi.mock('@/lib/sensitive-read-audit', () => ({ recordSensitiveRead: async () => undefined }));
vi.mock('@/lib/client-workspace/client-active', () => ({ clientArchivedResponse: async () => null }));
vi.mock('@/lib/disputes/original-creditor', () => ({ loadDisputeOriginalCreditor: async () => null }));
vi.mock('@/lib/disputes/create-and-submit', () => ({
  assertSubmissionAllowed: async () => ({ engagementId: 'eng-1' }),
  refuseUnlessGateCleared: async () => undefined,
  disputeRefusalResponse: (e: unknown) => (e instanceof Response ? e : null),
}));
vi.mock('@/lib/engagement-active', () => ({ lockRestorationEngagementShared: async () => null, soleActiveRestorationEngagementId: async () => 'eng-1' }));
vi.mock('@/lib/dispute-evidence', () => ({ findAwaitingClientConfirmation: async () => false }));
vi.mock('@/lib/r2-storage', () => ({
  getFileFromR2: async () => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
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

beforeEach(() => {
  state.disputes = [];
  state.revisions = [];
  state.clients = [{
    id: 'client-1',
    firstName: encrypt('Pat'),
    lastName: encrypt('Client'),
    streetAddress: encrypt('123 Main St'),
    city: encrypt('Brooklyn'),
    state: encrypt('NY'),
    zipCode: encrypt('11226'),
  }];
  state.docs = [
    { id: 'doc-1', clientId: 'client-1', documentType: 'government_id', fileName: 'id.png', fileUrl: 'client-documents/client-1/id.png', reviewStatus: 'accepted' },
    { id: 'doc-2', clientId: 'client-1', documentType: 'proof_of_address', fileName: 'addr.png', fileUrl: 'client-documents/client-1/addr.png', reviewStatus: 'accepted' },
  ];
  state.packets = [];
  state.approvals = [];
  state.onBeforeReadyUpdate = null;
});

describe('Issue #105 mail-dispatch & byte-identical letter round-trip', () => {
  it('keeps letter text byte-identical (CRLF, trailing spaces, Unicode) through draft, save, revision, revert, portal, and PDF packet', async () => {
    const { persistGeneratedDisputeDraft } = await import('@/lib/dispute-draft-generator');
    const { saveDisputeLetter } = await import('@/lib/dispute-letter-workflow');
    const { GET: getLetter } = await import('@/app/api/workspace/disputes/[id]/letter/route');
    const { POST: revertRevision } = await import('@/app/api/workspace/disputes/[id]/letter/revisions/[revisionId]/revert/route');
    const { GET: getPortalLetters } = await import('@/app/api/portal/letters/route');
    const { downloadPackets } = await import('@/lib/mail-dispatch/store');

    const letterV1 = 'Dear Experian,\r\n\r\nPlease investigate Example Bank — account ****1234.  \r\nThank you.\r\n';
    const letterV2 = 'Dear Experian,\r\n\r\nUpdated request for Example Bank — account ****1234.\r\n';

    const draft = await persistGeneratedDisputeDraft({
      clientId: 'client-1',
      serviceEngagementId: 'eng-1',
      bureau: 'experian',
      disputeReason: 'verification_required',
      disputeType: 'standard',
      round: 1,
      reasonCodes: ['verification_required'],
      policyDecision: {
        approved: true,
        reasonCodes: ['verification_required'],
        requiredEvidence: ['identity_document', 'proof_of_address'],
        claimRisk: 'ordinary',
        targetRecipient: 'bureau',
        violations: [],
      },
      generatedByAi: false,
      letterContent: letterV1,
      creditorName: 'Example Bank',
      accountNumber: '1234',
      items: [{ id: 'item-1', kind: 'tradeline', bureau: 'experian', creditorName: 'Example Bank', accountNumber: '1234' }],
    });

    // Stored rows hold ciphertext only (no plaintext).
    expect(isCiphertextValue(state.disputes[0].letterContent)).toBe(true);
    expect(String(state.disputes[0].letterContent)).not.toContain('Example Bank');
    expect(isCiphertextValue(state.revisions[0].content)).toBe(true);
    expect(String(state.revisions[0].content)).not.toContain('Example Bank');

    // Manual edit via saveDisputeLetter encrypts both dispute and revision 2.
    const saved = await saveDisputeLetter({
      disputeId: draft.disputeId,
      content: letterV2,
      source: 'manual',
      actorUserId: 'staff-1',
      acknowledgeWarnings: true,
      expectedRevision: 1,
    });
    expect(saved.kind).toBe('saved');
    expect(isCiphertextValue(state.disputes[0].letterContent)).toBe(true);
    expect(isCiphertextValue(state.revisions[1].content)).toBe(true);

    // GET /api/workspace/disputes/[id]/letter returns exact byte-identical V2 and both revisions.
    const letterRes = await getLetter(new NextRequest(`http://localhost/api/workspace/disputes/${draft.disputeId}/letter`), {
      params: Promise.resolve({ id: draft.disputeId }),
    });
    expect(letterRes.status).toBe(200);
    const letterBody = await letterRes.json();
    expect(letterBody.content).toBe(letterV2);
    expect(letterBody.revisions[0].content).toBe(letterV2);
    expect(letterBody.revisions[1].content).toBe(letterV1);

    // Revert back to revision 1: stored encrypted, restored byte-identically!
    const rev1Id = String(state.revisions[0].id);
    const revertRes = await revertRevision(
      new NextRequest(`http://localhost/api/workspace/disputes/${draft.disputeId}/letter/revisions/${rev1Id}/revert`, {
        method: 'POST',
        body: JSON.stringify({ expectedRevision: 2, acknowledgeWarnings: true }),
      }),
      { params: Promise.resolve({ id: draft.disputeId, revisionId: rev1Id }) },
    );
    expect(revertRes.status).toBe(200);
    expect(decrypt(String(state.disputes[0].letterContent))).toBe(letterV1);

    // Portal letters route returns byte-identical letterV1.
    const portalRes = await getPortalLetters();
    expect(portalRes.status).toBe(200);
    const portalBody = await portalRes.json();
    expect(portalBody.letters[0].letter_content).toBe(letterV1);

    // Mail dispatch receives byte-identical letterV1 and commits ready_to_mail when unchanged.
    let dispatchedLetter = '';
    const connector = {
      id: 'manual_pdf' as const,
      async dispatch(packets: Array<{ letter: string }>) {
        dispatchedLetter = packets[0].letter;
        return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) };
      },
    };
    const pdfRes = await downloadPackets({ ids: [draft.disputeId] }, connector, false, {
      actorUserId: 'staff-1', route: '/packet', requestId: 'req-1',
    });
    expect(pdfRes.status).toBe(200);
    expect(dispatchedLetter).toBe(letterV1);
    expect(state.disputes[0].deliveryStatus).toBe('ready_to_mail');
  });

  it('rejects mail dispatch with 409 when an encrypted letter changes concurrently between read and recordReady', async () => {
    const { downloadPackets } = await import('@/lib/mail-dispatch/store');

    const storedCiphertext = encrypt('Dear Experian, please verify Example Bank.');
    state.disputes.push({
      id: 'disp-race',
      clientId: 'client-1',
      serviceEngagementId: 'eng-1',
      disputeCycleId: null,
      round: 1,
      bureau: 'experian',
      status: 'draft',
      sentAt: null,
      deliveryStatus: null,
      externalMailId: null,
      escalationPath: 'bureau',
      letterContent: storedCiphertext,
    });

    // Simulate another edit encrypting a new letter right before recordReady runs.
    state.onBeforeReadyUpdate = () => {
      state.disputes[0].letterContent = encrypt('Dear Experian, edited text!');
    };

    const connector = {
      id: 'manual_pdf' as const,
      async dispatch() { return { bytes: new Uint8Array([1, 2, 3]) }; },
    };

    const thrown = await downloadPackets({ ids: ['disp-race'] }, connector, false, {
      actorUserId: 'staff-1', route: '/packet', requestId: 'req-race',
    }).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(409);
    await expect((thrown as Response).json()).resolves.toMatchObject({ error: 'Dispute changed. Reload and retry.' });
    expect(state.disputes[0].deliveryStatus).toBeNull();
  });

  it('refuses mail dispatch when letter_content is undecryptable and never calls connector', async () => {
    const { downloadPackets } = await import('@/lib/mail-dispatch/store');

    state.disputes.push({
      id: 'disp-corrupt',
      clientId: 'client-1',
      serviceEngagementId: 'eng-1',
      disputeCycleId: null,
      round: 1,
      bureau: 'experian',
      status: 'draft',
      sentAt: null,
      deliveryStatus: null,
      externalMailId: null,
      escalationPath: 'bureau',
      letterContent: UNREADABLE_V3,
    });

    const dispatchSpy = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
    const res = await downloadPackets({ ids: ['disp-corrupt'] }, { id: 'manual_pdf', dispatch: dispatchSpy }, false, {
      actorUserId: 'staff-1', route: '/packet', requestId: 'req-bad',
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.issues).toEqual([{ dispute_id: 'disp-corrupt', code: 'LETTER_OR_RECIPIENT_UNAVAILABLE' }]);
    expect(state.disputes[0].deliveryStatus).toBeNull();
  });

  it.each([
    ['truncated', (letter: string) => letter.slice(0, -1)],
    ['followed by a newline', (letter: string) => `${letter}\n`],
    ['wrapped in the middle', (letter: string) => `${letter.slice(0, 60)}\r\n${letter.slice(60)}`],
  ])('refuses mail dispatch, and marks the letter unavailable to staff, for a v3 letter that is %s, while preserving plain prose "v3: see note"', async (_name, damage) => {
    const { downloadPackets } = await import('@/lib/mail-dispatch/store');
    const { GET: getLetter } = await import('@/app/api/workspace/disputes/[id]/letter/route');

    const truncatedV3 = damage(encrypt('Dear Experian, please verify Example Bank.')!);
    state.disputes.push({
      id: 'disp-trunc',
      clientId: 'client-1',
      serviceEngagementId: 'eng-1',
      disputeCycleId: null,
      round: 1,
      bureau: 'experian',
      status: 'draft',
      sentAt: null,
      deliveryStatus: null,
      externalMailId: null,
      escalationPath: 'bureau',
      letterContent: truncatedV3,
    });

    const dispatchSpy = vi.fn(async (packets: Array<{ letter: string }>) => {
      expect(packets).toEqual([]);
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    const mailRes = await downloadPackets({ ids: ['disp-trunc'] }, { id: 'manual_pdf', dispatch: dispatchSpy }, false, {
      actorUserId: 'staff-1', route: '/packet', requestId: 'req-trunc',
    });
    expect(mailRes.status).toBe(409);
    expect((await mailRes.json()).issues).toEqual([{ dispute_id: 'disp-trunc', code: 'LETTER_OR_RECIPIENT_UNAVAILABLE' }]);
    expect(state.disputes[0].deliveryStatus).toBeNull();

    const wsRes = await getLetter(new NextRequest('http://localhost/api/workspace/disputes/disp-trunc/letter'), {
      params: Promise.resolve({ id: 'disp-trunc' }),
    });
    // The staff view marks the letter unavailable, and never carries the stored bytes.
    expect(wsRes.status).toBe(200);
    const wsText = await wsRes.text();
    expect(JSON.parse(wsText)).toMatchObject({ content: null, content_unreadable: true });
    expect(wsText).not.toContain(truncatedV3.slice(0, 40));

    // Ordinary prose starting with "v3:" is preserved byte-for-byte in workspace and mail dispatch.
    const prose = 'v3: see note';
    state.disputes[0].letterContent = prose;
    let dispatched = '';
    const proseMail = await downloadPackets({ ids: ['disp-trunc'] }, {
      id: 'manual_pdf',
      async dispatch(packets: Array<{ letter: string }>) {
        dispatched = packets[0].letter;
        return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) };
      },
    }, true, { actorUserId: 'staff-1', route: '/packet', requestId: 'req-prose' });
    expect(proseMail.status).toBe(200);
    expect(dispatched).toBe(prose);

    const proseWs = await getLetter(new NextRequest('http://localhost/api/workspace/disputes/disp-trunc/letter'), {
      params: Promise.resolve({ id: 'disp-trunc' }),
    });
    expect(proseWs.status).toBe(200);
    expect((await proseWs.json()).content).toBe(prose);
  });

  it('isolates a damaged old revision on GET /letter while blocking revert to it', async () => {
    const { GET: getLetter } = await import('@/app/api/workspace/disputes/[id]/letter/route');
    const { POST: revertRevision } = await import('@/app/api/workspace/disputes/[id]/letter/revisions/[revisionId]/revert/route');

    const healthyLetter = 'Dear Experian,\r\nCurrent healthy letter text.';
    const truncatedRev1 = encrypt('Old damaged revision text')!.slice(0, -1);

    state.disputes.push({
      id: 'disp-rev-iso',
      clientId: 'client-1',
      bureau: 'experian',
      round: 1,
      status: 'draft',
      sentAt: null,
      creditorName: encrypt('Example Bank'),
      letterContent: encrypt(healthyLetter),
      reasonCodes: '["verification_required"]',
    });
    state.revisions.push(
      {
        id: 'rev-1-bad',
        disputeId: 'disp-rev-iso',
        revision: 1,
        source: 'generated',
        content: truncatedRev1,
        toneLabel: null,
        warningsAcknowledged: false,
        acknowledgedBy: null,
        createdBy: 'staff-1',
        createdAt: new Date('2026-12-19T00:00:00Z'),
        lintFindings: null,
        generationMetadata: null,
      },
      {
        id: 'rev-2-good',
        disputeId: 'disp-rev-iso',
        revision: 2,
        source: 'manual',
        content: encrypt(healthyLetter),
        toneLabel: null,
        warningsAcknowledged: false,
        acknowledgedBy: null,
        createdBy: 'staff-1',
        createdAt: new Date('2026-12-20T00:00:00Z'),
        lintFindings: null,
        generationMetadata: null,
      },
    );

    const res = await getLetter(new NextRequest('http://localhost/api/workspace/disputes/disp-rev-iso/letter'), {
      params: Promise.resolve({ id: 'disp-rev-iso' }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(truncatedRev1);
    const body = JSON.parse(raw);
    expect(body.content).toBe(healthyLetter);
    expect(body.revisions).toHaveLength(2);
    const rev1 = body.revisions.find((r: { id: string }) => r.id === 'rev-1-bad');
    const rev2 = body.revisions.find((r: { id: string }) => r.id === 'rev-2-good');
    expect(rev1).toMatchObject({ id: 'rev-1-bad', content: null, content_unreadable: true });
    expect(rev2).toMatchObject({ id: 'rev-2-good', content: healthyLetter, content_unreadable: false });

    const revertRes = await revertRevision(
      new NextRequest('http://localhost/api/workspace/disputes/disp-rev-iso/letter/revisions/rev-1-bad/revert', {
        method: 'POST',
        body: JSON.stringify({ expectedRevision: 2, acknowledgeWarnings: true }),
      }),
      { params: Promise.resolve({ id: 'disp-rev-iso', revisionId: 'rev-1-bad' }) },
    );
    expect(revertRes.status).toBe(422);
    expect(decrypt(String(state.disputes[0].letterContent))).toBe(healthyLetter);
  });
});
