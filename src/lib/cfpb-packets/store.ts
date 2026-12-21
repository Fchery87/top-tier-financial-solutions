import 'server-only';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, clientIdentityDocuments, disputes, negativeItems } from '@/db/schema';
import { decryptClientData, decryptDisputeData } from '@/lib/db-encryption';
import { recordSensitiveRead } from '@/lib/sensitive-read-audit';
import { isControlledEvidenceDocumentKey } from '@/lib/evidence-documents';
import { getFileFromR2 } from '@/lib/r2-storage';
import { decideEscalation, type DisputeHistoryEntry } from '@/lib/dispute-escalation-decision';
import { collectItemFindings, isCitable } from '@/lib/letter-findings';
import { assembleCfpbPacket, type CfpbPacket, type CfpbTimelineEntry, type CfpbFinding } from './packet';
import { renderCfpbEvidenceBundle } from './pdf';
import type { Enclosure } from '@/lib/mail-dispatch';

export type CfpbPacketResult = {
  packet: CfpbPacket;
  pdf: Uint8Array;
};

export class CfpbPacketRefusedError extends Error {
  constructor(readonly code: 'CFPB_NOT_ELIGIBLE' | 'CFPB_RECIPIENT_REQUIRED', message: string, readonly reason?: string) {
    super(message);
  }
}

type Audit = { actorUserId: string; route: string; requestId: string };

function controlledKey(value: string | null | undefined, clientId: string): value is string {
  return !!value && isControlledEvidenceDocumentKey(value) && value.startsWith(`client-documents/${clientId}/`) && !value.split('/').includes('..');
}

function iso(value: Date | null): string | null { return value?.toISOString() ?? null; }

function parseTarget(dispute: typeof disputes.$inferSelect): string | null {
  if (dispute.escalationPath) return dispute.escalationPath;
  if (!dispute.policyDecision) return null;
  try { return (JSON.parse(dispute.policyDecision) as { targetRecipient?: string }).targetRecipient ?? null; }
  catch { return null; }
}

async function loadDisputes(current: typeof disputes.$inferSelect) {
  const conditions = current.negativeItemId
    ? and(eq(disputes.clientId, current.clientId), eq(disputes.negativeItemId, current.negativeItemId))
    : and(eq(disputes.clientId, current.clientId), eq(disputes.id, current.id));
  return db.select().from(disputes).where(conditions).orderBy(asc(disputes.sentAt), asc(disputes.createdAt), asc(disputes.id));
}

function refusalMessage(reason: string): string {
  if (reason === 'missing_cra_dispute') return 'A prior CRA dispute for the same client and item is required before CFPB escalation.';
  if (reason === 'not_sent') return 'CFPB escalation requires a submitted CRA dispute before a complaint packet can be generated.';
  return 'The prior CRA dispute is still pending. Wait 45 days or record the CRA response before generating a CFPB packet.';
}

export async function buildCfpbPacket(disputeId: string, audit: Audit, options: { allowCraPredecessor?: boolean } = {}): Promise<CfpbPacketResult> {
  const [current] = await db.select().from(disputes).where(eq(disputes.id, disputeId)).limit(1);
  if (!current) throw new CfpbPacketRefusedError('CFPB_NOT_ELIGIBLE', 'Dispute not found');
  if (parseTarget(current) !== 'cfpb' && !options.allowCraPredecessor) throw new CfpbPacketRefusedError('CFPB_RECIPIENT_REQUIRED', 'This dispute is not routed to the CFPB.');
  const historyRows = await loadDisputes(current);
  const history: DisputeHistoryEntry[] = historyRows.map(row => ({
    id: row.id, clientId: row.clientId, negativeItemId: row.negativeItemId, priorDisputeId: row.priorDisputeId,
    targetRecipient: parseTarget(row), status: row.status, sentAt: row.sentAt, responseReceivedAt: row.responseReceivedAt, citedFindings: row.citedFindings,
  })).sort((a, b) => (a.id === current.id ? -1 : 0) - (b.id === current.id ? -1 : 0));
  const decision = decideEscalation({ history, plan: { nextRound: 3, targetRecipient: 'cfpb', disputeType: 'fcra_violation_notice', methodology: 'factual', reasonCodes: [], customReason: 'CFPB complaint packet' } });
  if (decision.kind !== 'ready') throw new CfpbPacketRefusedError('CFPB_NOT_ELIGIBLE', refusalMessage(decision.eligibility.reason), decision.eligibility.reason);
  await recordSensitiveRead(db, { ...audit, kind: 'client_record', clientId: current.clientId });
  for (const row of historyRows) await recordSensitiveRead(db, { ...audit, kind: 'dispute_letter', disputeId: row.id });
  const [client] = await db.select({ firstName: clients.firstName, lastName: clients.lastName }).from(clients).where(and(eq(clients.id, current.clientId), isNull(clients.archivedAt)));
  const [item] = current.negativeItemId
    ? await db.select({ creditorName: negativeItems.creditorName }).from(negativeItems).where(and(eq(negativeItems.id, current.negativeItemId), eq(negativeItems.clientId, current.clientId)))
    : [];
  if (!client || !item) throw new CfpbPacketRefusedError('CFPB_NOT_ELIGIBLE', 'The complaint item is unavailable.');
  const decryptedClient = decryptClientData(client);
  const clientName = `${decryptedClient.firstName} ${decryptedClient.lastName}`;
  const itemLabel = item.creditorName;
  const findings = current.negativeItemId
    ? (await collectItemFindings(current.clientId, [current.negativeItemId])).filter(finding => finding.tier === 'objective' && isCitable(finding)).map(finding => ({ item_id: finding.itemId, bureau: finding.bureau, text: finding.text }))
    : [];
  const timeline: CfpbTimelineEntry[] = historyRows.map(row => ({ dispute_id: row.id, bureau: row.bureau, round: row.round, sent_at: iso(row.sentAt), tracking_number: row.trackingNumber, outcome: row.outcome, response_received_at: iso(row.responseReceivedAt) }));
  const packet = assembleCfpbPacket({ client_name: clientName, item_label: itemLabel, current_dispute_id: current.id, timeline, findings: findings as CfpbFinding[], prior_dispute_count: historyRows.filter(row => row.id !== current.id).length });
  const documentIds = new Set<string>();
  const documentKeys = new Set<string>();
  for (const row of historyRows) {
    if (row.responseDocumentId) documentIds.add(row.responseDocumentId);
    if (controlledKey(row.responseDocumentUrl, current.clientId)) documentKeys.add(row.responseDocumentUrl);
    if (controlledKey(row.submissionProofDocumentUrl, current.clientId)) documentKeys.add(row.submissionProofDocumentUrl);
  }
  const documents = documentIds.size
    ? await db.select().from(clientIdentityDocuments).where(and(eq(clientIdentityDocuments.clientId, current.clientId), inArray(clientIdentityDocuments.id, [...documentIds])))
    : [];
  for (const doc of documents) if (controlledKey(doc.fileUrl, current.clientId)) documentKeys.add(doc.fileUrl);
  const files: Enclosure[] = [];
  for (const key of documentKeys) {
    const [doc] = documents.filter(item => item.fileUrl === key);
    const fileName = doc?.fileName ?? key.split('/').pop() ?? 'evidence.pdf';
    const id = doc?.id ?? key;
    await recordSensitiveRead(db, { ...audit, kind: 'client_document', clientId: current.clientId, documentId: id });
    files.push({ id, fileName, bytes: await getFileFromR2(key) });
  }
  const letters = historyRows.filter(row => typeof row.letterContent === 'string' && row.letterContent.trim()).map(row => ({ disputeId: row.id, text: decryptDisputeData(row).letterContent as string }));
  const pdf = await renderCfpbEvidenceBundle({ narrative: packet.narrative, letters, files });
  return { packet, pdf };
}
