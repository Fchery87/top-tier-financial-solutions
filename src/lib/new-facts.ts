import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '@/db/client';
import { disputes, evidencePackets } from '@/db/schema';
import { readableCitedFindings } from '@/lib/db-encryption';
import { isBureauDispute } from '@/lib/dispute-policy-decision';
import { collectItemFindings, isCitable } from '@/lib/letter-findings';

/** Something no earlier letter on the item cited, which justifies another Bureau Dispute. */
export interface NewFact {
  description: string;
  /** Set when the fact is client-supplied evidence the new letter should enclose. */
  evidencePacketId?: string;
  /** The packet's evidence document ids: the new letter encloses them. */
  documentIds?: string[];
}

interface UnusedEvidencePacket {
  id: string;
  claimType: string;
  documentIds: string;
}

function parseDocumentIds(documentIds: string): string[] {
  try {
    const parsed: unknown = JSON.parse(documentIds);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  } catch {
    return [];
  }
}

/** Describes packets no sent letter has cited. */
export function describeUnusedEvidence(packets: UnusedEvidencePacket[]): NewFact[] {
  return packets.flatMap(packet => {
    const ids = parseDocumentIds(packet.documentIds);
    const count = ids.length;
    if (count === 0) return [];
    const claim = packet.claimType.replace(/_/g, ' ');
    return [{
      description: `client-supplied ${claim} evidence (${count} ${count === 1 ? 'document' : 'documents'}) not included in an earlier dispute`,
      evidencePacketId: packet.id,
      documentIds: ids,
    }];
  });
}

/** Every Finding sentence the letters in a dispute chain cited. */
export function citedInChain(chain: Array<{ citedFindings: string | null }>): Set<string> {
  return new Set(chain.flatMap(entry => {
    if (!entry.citedFindings) return [];
    const decrypted = readableCitedFindings(entry.citedFindings);
    if (!decrypted) return [];
    try {
      const parsed: unknown = JSON.parse(decrypted);
      return Array.isArray(parsed) ? parsed.filter((text): text is string => typeof text === 'string') : [];
    } catch {
      return [];
    }
  }));
}

/**
 * The packets a sent letter to this bureau has not enclosed. A draft uses nothing up, and a bureau has not seen what
 * another bureau or the CFPB was sent.
 */
async function notYetSent<T extends UnusedEvidencePacket & { disputeId?: string | null }>(clientId: string, bureau: string, packets: T[]): Promise<T[]> {
  if (packets.length === 0) return packets;
  const sent = (await db
    .select({
      id: disputes.id, bureau: disputes.bureau, sentAt: disputes.sentAt, evidenceDocumentIds: disputes.evidenceDocumentIds,
      escalationPath: disputes.escalationPath, disputeType: disputes.disputeType, methodology: disputes.methodology,
      policyDecision: disputes.policyDecision,
    })
    .from(disputes)
    .where(and(eq(disputes.clientId, clientId), isNotNull(disputes.sentAt))))
    .filter(row => row.sentAt && row.bureau?.toLowerCase() === bureau.toLowerCase() && isBureauDispute(row));
  return packets.filter(packet => {
    const ids = parseDocumentIds(packet.documentIds);
    return !sent.some(row => {
      const enclosed = new Set(parseDocumentIds(row.evidenceDocumentIds ?? '[]'));
      return row.id === packet.disputeId || (ids.length > 0 && ids.every(id => enclosed.has(id)));
    });
  });
}

export async function loadNewFacts(input: { clientId: string; negativeItemId: string; bureau: string; cited: Set<string>; priorItemIds?: string[] }): Promise<NewFact[]> {
  const stored = await db
    .select({ id: evidencePackets.id, claimType: evidencePackets.claimType, documentIds: evidencePackets.documentIds, disputeId: evidencePackets.disputeId })
    .from(evidencePackets)
    .where(and(
      eq(evidencePackets.clientId, input.clientId),
      eq(evidencePackets.itemKind, 'tradeline'),
      inArray(evidencePackets.itemId, [input.negativeItemId, ...(input.priorItemIds ?? [])]),
    ));
  const packets = await notYetSent(input.clientId, input.bureau, stored);

  const findings = (await collectItemFindings(input.clientId, [input.negativeItemId]))
    .filter(finding => finding.bureau === input.bureau && isCitable(finding) && !input.cited.has(finding.text))
    .map(finding => ({ description: finding.text }));

  return [...describeUnusedEvidence(packets), ...findings];
}
