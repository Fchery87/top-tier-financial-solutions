import 'server-only';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { lockClientDisputeHistory } from '@/lib/disputes/history-lock';
import { clients, clientIdentityDocuments, disputes, disputeCycles, evidencePackets } from '@/db/schema';
import { decryptClientData, decryptDisputeData, DECRYPTION_FAILED } from '@/lib/db-encryption';
import { assertSubmissionAllowed, disputeRefusalResponse, refuseUnlessGateCleared } from '@/lib/disputes/create-and-submit';
import {
  checkDraftHistoryAnswers,
  STALE_HISTORY_ANSWER_CODE,
  STALE_HISTORY_ANSWER_MESSAGE,
  UNREADABLE_LETTER_SNAPSHOT_CODE,
  type DraftHistoryIssue,
} from '@/lib/disputes/draft-history-freshness';
import { lockRestorationEngagementShared } from '@/lib/engagement-active';
import { findAwaitingClientConfirmation } from '@/lib/dispute-evidence';
import { deriveTargetRecipient, isCompanyDispute } from '@/lib/dispute-policy-decision';
import { isControlledEvidenceDocumentKey } from '@/lib/evidence-documents';
import { bureauMailingAddress } from '@/lib/bureau-address';
import { getFileFromR2 } from '@/lib/r2-storage';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import type { Issue, MailDispatchConnector, Packet } from './index';

type Selection = { cycleId: string } | { ids: string[] };
type Dispute = typeof disputes.$inferSelect;
type Audit = { actorUserId: string; route: string; requestId: string };
const missing = () => Response.json({ error: 'Dispute or round unavailable' }, { status: 404 });
const conflict = (error: string) => Response.json({ error }, { status: 409 });

async function loadRound(selection: Selection) {
  if ('ids' in selection) {
    const rows = await db.select().from(disputes).where(inArray(disputes.id, selection.ids)).orderBy(asc(disputes.id));
    if (rows.length !== selection.ids.length || rows.some(d => d.clientId !== rows[0].clientId || d.serviceEngagementId !== rows[0].serviceEngagementId || d.disputeCycleId !== rows[0].disputeCycleId || d.round !== rows[0].round)) return [];
    return rows;
  }
  const [cycle] = await db.select().from(disputeCycles).where(eq(disputeCycles.id, selection.cycleId));
  if (!cycle) return [];
  const rows = await db.select().from(disputes).where(eq(disputes.disputeCycleId, selection.cycleId)).orderBy(asc(disputes.id));
  if (rows.some(d => d.clientId !== cycle.clientId || d.serviceEngagementId !== cycle.serviceEngagementId)) return [];
  return rows;
}

/** The mailing address of a bureau letter; null for any other recipient or an unknown bureau. */
export function mailingRecipient(d: Dispute) {
  const policy = d.policyDecision ? JSON.parse(d.policyDecision) : null;
  if (policy && (!policy.approved || policy.targetRecipient !== 'bureau')) return null;
  if (deriveTargetRecipient(d) !== 'bureau') return null;
  return bureauMailingAddress(d.bureau);
}

async function collect(rows: Dispute[], audit: Audit) {
  const { clientId } = rows[0];
  await recordSensitiveRead(db, { ...audit, kind: 'client_record', clientId });
  const [client] = await db.select({ firstName: clients.firstName, lastName: clients.lastName, streetAddress: clients.streetAddress, city: clients.city, state: clients.state, zipCode: clients.zipCode }).from(clients).where(and(eq(clients.id, clientId), isNull(clients.archivedAt)));
  if (!client) return missing();
  const c = decryptClientData(client);
  if (Object.values(c).some(v => typeof v !== 'string' || !v.trim() || v === DECRYPTION_FAILED || /[\r\n]/.test(v))) return conflict('Complete the client mailing address first');
  const sender = `${c.firstName} ${c.lastName}\n${c.streetAddress}\n${c.city}, ${c.state} ${c.zipCode}`;
  const docs = await db.select().from(clientIdentityDocuments).where(eq(clientIdentityDocuments.clientId, clientId)).orderBy(desc(clientIdentityDocuments.createdAt), asc(clientIdentityDocuments.id));
  const owned = docs.filter(doc => doc.clientId === clientId && doc.reviewStatus !== 'rejected');
  const links = await db.select().from(evidencePackets).where(and(eq(evidencePackets.clientId, clientId), inArray(evidencePackets.disputeId, rows.map(d => d.id)))).orderBy(asc(evidencePackets.id));
  const cache = new Map<string, Uint8Array>();
  const packets: Packet[] = [];
  const issues: Issue[] = [];
  let total = 0;
  for (const d of rows) {
    const address = mailingRecipient(d);
    const letter = decryptDisputeData({ letterContent: d.letterContent }).letterContent;
    if (!address || typeof letter !== 'string' || !letter.trim() || letter === DECRYPTION_FAILED) {
      issues.push({ dispute_id: d.id, code: 'LETTER_OR_RECIPIENT_UNAVAILABLE' });
      continue;
    }
    const packet: Packet = { id: d.id, sender, recipient: address, letter, files: [] };
    const ids = new Set<string>();
    for (const type of ['government_id','proof_of_address']) {
      const doc = owned.find(item => item.documentType === type && item.reviewStatus === 'accepted');
      if (doc) ids.add(doc.id);
      else issues.push({ dispute_id: d.id, code: 'MISSING_ENCLOSURE', missing: type });
    }
    const references = links.filter(link => link.disputeId === d.id && link.clientId === clientId).map(link => link.documentIds);
    for (const json of [d.evidenceDocumentIds ?? '[]', ...references]) {
      try { for (const id of z.array(z.string().min(1)).parse(JSON.parse(json))) ids.add(id); }
      catch { issues.push({ dispute_id: d.id, code: 'MISSING_ENCLOSURE', missing: 'linked evidence' }); }
    }
    for (const id of ids) {
      const doc = owned.find(item => item.id === id);
      if (!doc || !isControlledEvidenceDocumentKey(doc.fileUrl) || !doc.fileUrl.startsWith(`client-documents/${clientId}/`) || doc.fileUrl.split('/').includes('..')) {
        issues.push({ dispute_id: d.id, code: 'MISSING_ENCLOSURE', missing: 'linked document', document_id: id });
        continue;
      }
      let bytes = cache.get(id);
      if (!bytes) {
        await recordSensitiveRead(db, { ...audit, kind: 'client_document', clientId, documentId: id });
        bytes = await getFileFromR2(doc.fileUrl);
        cache.set(id, bytes);
      }
      total += bytes.byteLength;
      if (total > 64 * 1024 * 1024) return Response.json({ error: 'Packet exceeds 64 MB. Download smaller rounds.' }, { status: 413 });
      packet.files.push({ id, fileName: doc.fileName, bytes });
    }
    packets.push(packet);
  }
  return { packets, issues };
}

function historyIssuesResponse(historyIssues: DraftHistoryIssue[]): Response | null {
  if (historyIssues.length === 0) return null;
  const issues: Issue[] = historyIssues.map((issue) => issue.kind === 'stale'
    ? { dispute_id: issue.disputeId, code: STALE_HISTORY_ANSWER_CODE, message: STALE_HISTORY_ANSWER_MESSAGE }
    : { dispute_id: issue.disputeId, code: UNREADABLE_LETTER_SNAPSHOT_CODE });
  const first = issues[0];
  const error = issues.every((issue) => issue.code === STALE_HISTORY_ANSWER_CODE)
    ? STALE_HISTORY_ANSWER_MESSAGE
    : 'Review the dispute packet before downloading.';
  return Response.json({ ...first, error, issues }, { status: 409 });
}

const unsentLetters = (rows: Dispute[]) => rows.filter(d => !d.sentAt && (!d.status || d.status === 'draft' || d.status === 'ready'));

const sameLetter = (read: Dispute, stored: Dispute | undefined) => stored !== undefined
  && !stored.sentAt
  && (['status', 'deliveryStatus', 'externalMailId', 'letterContent', 'letterContextSnapshot'] as const)
    .every(key => (stored[key] ?? null) === (read[key] ?? null));

async function recordReady(rows: Dispute[], engagementId: string, connectorId: string) {
  await db.transaction(async tx => {
    await lockClientDisputeHistory(tx, rows[0].clientId);
    const refusal = await lockRestorationEngagementShared(tx, engagementId, rows[0].clientId);
    if (refusal) throw refusal;
    await refuseUnlessGateCleared(engagementId, tx);
    // The packet was built from rows read before the lock. A letter sent since then is history for the others, so every
    // letter still unsent then must be exactly as it was.
    const unsent = unsentLetters(rows);
    if (unsent.length > 0) {
      const stored = new Map((await tx.select().from(disputes).where(inArray(disputes.id, unsent.map(d => d.id)))).map(d => [d.id, d]));
      if (unsent.some(d => !sameLetter(d, stored.get(d.id)))) throw conflict('Dispute changed. Reload and retry.');
    }
    // Every unsent letter in the packet is checked, also one a first download already marked ready to mail.
    const historyRefusal = historyIssuesResponse(await checkDraftHistoryAnswers(tx, unsent));
    if (historyRefusal) throw historyRefusal;
    const transitioning = rows.filter(d => !d.sentAt && ['draft','ready'].includes(d.status ?? '') && !d.deliveryStatus && !d.externalMailId);
    for (const d of transitioning) {
      // Compare against the exact stored value read in loadRound (ciphertext for encrypted rows,
      // plaintext for legacy rows) without re-encrypting, so any concurrent edit triggers a 409.
      const [saved] = await tx.update(disputes).set({ mailConnectorId: connectorId, deliveryStatus: 'ready_to_mail' }).where(and(
        eq(disputes.id, d.id), eq(disputes.clientId, d.clientId), isNull(disputes.sentAt), isNull(disputes.deliveryStatus),
        eq(disputes.letterContent, d.letterContent!), isNull(disputes.externalMailId), inArray(disputes.status, ['draft','ready']),
      )).returning({ id: disputes.id });
      if (!saved) throw conflict('Dispute changed. Reload and retry.');
    }
  });
}

export async function downloadPackets(selection: Selection, connector: MailDispatchConnector, draft: boolean, audit: Audit) {
  const round = await loadRound(selection);
  if (!round.length) return missing();
  // A packet is mailed to a bureau. A company letter in the round is left out and counted, so it cannot stop the rest.
  const rows = round.filter(d => !isCompanyDispute(d));
  const leftOut = round.length - rows.length;
  if (!rows.length) return conflict('These letters go to a creditor or collector, not a bureau. Copy the text of each letter and mail it to that company.');
  let engagementId: string | undefined;
  try { engagementId = (await assertSubmissionAllowed(rows[0])).engagementId; }
  catch (error) {
    const refusal = disputeRefusalResponse(error);
    if (!refusal) throw error;
    if (!draft || (await refusal.clone().json()).code !== 'CANCELLATION_WINDOW_OPEN') return refusal;
  }
  for (const d of rows) {
    await recordSensitiveRead(db, { ...audit, kind: 'dispute_letter', disputeId: d.id });
    if (!draft && await findAwaitingClientConfirmation(d.id)) return conflict('Client confirmation required');
  }
  if (!draft) {
    const historyRefusal = historyIssuesResponse(await checkDraftHistoryAnswers(db, unsentLetters(rows)));
    if (historyRefusal) return historyRefusal;
  }
  const collected = await collect(rows, audit);
  if (collected instanceof Response) return collected;
  const { packets, issues } = collected;
  const result = await connector.dispatch(packets, draft);
  if ('issues' in result) issues.push(...result.issues);
  if (issues.length || 'issues' in result) {
    const invalid = issues.find(i => i.code === 'UNSUPPORTED_ENCLOSURE_FORMAT');
    const first = invalid ?? issues[0];
    return Response.json({ ...first, error: 'Review the dispute packet before downloading.', issues }, { status: invalid ? 422 : 409 });
  }
  if (!draft && engagementId) await recordReady(rows, engagementId, connector.id);
  return new Response(Uint8Array.from(result.bytes), { headers: {
    'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${draft ? 'draft-' : ''}dispute-packet.pdf"`,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    ...(leftOut > 0 ? { 'X-Company-Letters-Left-Out': String(leftOut) } : {}),
  } });
}
