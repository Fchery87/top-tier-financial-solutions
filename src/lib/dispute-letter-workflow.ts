import { randomUUID } from 'crypto';
import { desc, eq, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { decryptDisputeData, encryptLetterContent, encryptOptionalText, readableCreditorName, readableLetterContent } from '@/lib/db-encryption';
import { disputes, disputeLetterRevisions } from '@/db/schema';
import { checkSuppliedLetter } from '@/lib/letter-lint-context';
import type { LetterLintFinding } from '@/lib/letter-lint';
import type { LetterTone } from '@/lib/letter-rewriter';
import { logServerEvent } from '@/lib/server-logger';

export type LetterRevisionSource = 'generated' | 'manual' | 'ai_rewrite' | 'ai_tone' | 'revert';

export interface GenerationMetadata {
  libraryId?: string | null;
  selectionScore?: number | null;
  rationale: string[];
  runnersUp: Array<{ id: string; score: number }>;
}

export interface DisputeWorkflowRow {
  /** `disputes.creditor_name` as stored, so the lint can tell an unreadable name from no name. */
  storedCreditorName?: string | null;
  id: string;
  status: string | null;
  sentAt: Date | null;
  /** Null when there is no letter or, with `letterUnreadable`, when the stored one cannot be decrypted. */
  letterContent: string | null;
  letterUnreadable?: boolean;
  reasonCodes: string[];
  creditorName: string | null;
  originalCreditor: string | null;
  accountNumber: string | null;
  bureau: string | null;
  identityTheftFlag: boolean;
  letterContextSnapshot: string | null;
  escalationPath?: string | null;
  methodology?: string | null;
  disputeType?: string | null;
}

export interface DisputeWorkflowRevisionInput {
  disputeId: string;
  revision: number;
  content: string;
  source: LetterRevisionSource;
  toneLabel: LetterTone | null;
  promptUsed: string | null;
  lintFindings: LetterLintFinding[];
  warningsAcknowledged: boolean;
  acknowledgedBy: string | null;
  createdBy: string | null;
  generationMetadata: GenerationMetadata | null;
  createdAt: Date;
}

export interface DisputeLetterWorkflowTransaction {
  lockDispute(disputeId: string): Promise<DisputeWorkflowRow | null>;
  getLatestRevision(disputeId: string): Promise<number>;
  updateLetter(disputeId: string, content: string, updatedAt: Date): Promise<void>;
  insertRevision(input: DisputeWorkflowRevisionInput): Promise<void>;
}

export interface DisputeLetterWorkflowRepository {
  transaction<T>(operation: (transaction: DisputeLetterWorkflowTransaction) => Promise<T>): Promise<T>;
}

export type SaveLetterResult =
  | { kind: 'saved'; content: string; revision: number; updatedAt: Date; findings: LetterLintFinding[] }
  | { kind: 'warnings'; findings: LetterLintFinding[] }
  | { kind: 'blocked'; findings: LetterLintFinding[] }
  | { kind: 'immutable' }
  | { kind: 'conflict'; currentContent: string | null; currentRevision: number };

export interface SaveLetterInput {
  disputeId: string;
  content: string;
  source: LetterRevisionSource;
  actorUserId: string;
  acknowledgeWarnings: boolean;
  expectedRevision?: number;
  toneLabel?: LetterTone | null;
  promptUsed?: string | null;
  generationMetadata?: GenerationMetadata | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function getDate(value: unknown): Date | null {
  return value instanceof Date ? value : null;
}

function getReasonCodes(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((code): code is string => typeof code === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * A letter that cannot be decrypted must not block saving a full replacement or restoring an earlier version. Nothing
 * here returns or re-saves the stored bytes, and every path that sends a letter still reads it strictly.
 */
function lockedLetter(disputeId: string, stored: string | null): Pick<DisputeWorkflowRow, 'letterContent' | 'letterUnreadable'> {
  try {
    return { letterContent: readableLetterContent(stored) };
  } catch (error) {
    logServerEvent({ level: 'error', event: 'dispute-letter.current.unreadable', resourceType: 'dispute_letter', resourceId: disputeId, error });
    return { letterContent: null, letterUnreadable: true };
  }
}

function parseLockedDispute(value: unknown): DisputeWorkflowRow | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  return {
    id: value.id,
    status: getString(value.status),
    sentAt: getDate(value.sent_at),
    ...lockedLetter(value.id, getString(value.letter_content)),
    reasonCodes: getReasonCodes(value.reason_codes),
    creditorName: readableCreditorName(getString(value.creditor_name)),
    storedCreditorName: getString(value.creditor_name),
    originalCreditor: readableCreditorName(getString(value.original_creditor)),
    accountNumber: (() => {
      const raw = getString(value.account_number);
      if (!raw) return raw;
      const decrypted = decryptDisputeData({ accountNumber: raw }).accountNumber;
      return typeof decrypted === 'string' ? decrypted : null;
    })(),
    bureau: getString(value.bureau),
    identityTheftFlag: value.identity_theft_flag === true,
    letterContextSnapshot: getString(value.letter_context_snapshot),
    escalationPath: getString(value.escalation_path),
    methodology: getString(value.methodology),
    disputeType: getString(value.dispute_type),
  };
}

export function createDatabaseLetterTransaction(tx: Parameters<Parameters<typeof db.transaction>[0]>[0]): DisputeLetterWorkflowTransaction {
  return {
      async lockDispute(disputeId: string) {
        const result = await tx.execute(sql`
          SELECT
            disputes.id,
            disputes.status,
            disputes.sent_at,
            disputes.letter_content,
            disputes.reason_codes,
            disputes.creditor_name,
            negative_items.original_creditor AS original_creditor,
            disputes.account_number,
            disputes.bureau,
            false AS identity_theft_flag,
            disputes.letter_context_snapshot,
            disputes.escalation_path,
            disputes.methodology,
            disputes.dispute_type
          FROM disputes
          LEFT JOIN negative_items ON negative_items.id = disputes.negative_item_id
          WHERE disputes.id = ${disputeId}
          FOR UPDATE OF disputes
        `);
        return parseLockedDispute(result.rows[0]);
      },
      async getLatestRevision(disputeId: string) {
        const [latest] = await tx
          .select({ revision: disputeLetterRevisions.revision })
          .from(disputeLetterRevisions)
          .where(eq(disputeLetterRevisions.disputeId, disputeId))
          .orderBy(desc(disputeLetterRevisions.revision))
          .limit(1);
        return latest?.revision ?? 0;
      },
      async updateLetter(disputeId: string, content: string, updatedAt: Date) {
        await tx
          .update(disputes)
          .set({ letterContent: encryptLetterContent(content), updatedAt })
          .where(eq(disputes.id, disputeId));
      },
      async insertRevision(input: DisputeWorkflowRevisionInput) {
        await tx.insert(disputeLetterRevisions).values({
          id: randomUUID(),
          disputeId: input.disputeId,
          revision: input.revision,
          content: encryptLetterContent(input.content),
          source: input.source,
          toneLabel: input.toneLabel,
          promptUsed: null,
          lintFindings: encryptOptionalText(JSON.stringify(input.lintFindings)),
          warningsAcknowledged: input.warningsAcknowledged,
          acknowledgedBy: input.acknowledgedBy,
          createdBy: input.createdBy,
          generationMetadata: input.generationMetadata ? JSON.stringify(input.generationMetadata) : null,
          createdAt: input.createdAt,
        });
      },
  };
}

const databaseRepository: DisputeLetterWorkflowRepository = {
  async transaction<T>(operation: (transaction: DisputeLetterWorkflowTransaction) => Promise<T>) {
    return db.transaction(async (tx) => operation(createDatabaseLetterTransaction(tx)));
  },
};

export async function saveDisputeLetterInTransaction(
  transaction: DisputeLetterWorkflowTransaction,
  input: SaveLetterInput,
): Promise<SaveLetterResult> {
      const dispute = await transaction.lockDispute(input.disputeId);
      if (!dispute) throw new Error('Dispute not found');
      if (dispute.status === 'sent' || dispute.sentAt) return { kind: 'immutable' };

      const currentRevision = await transaction.getLatestRevision(input.disputeId);
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
        return {
          kind: 'conflict',
          currentContent: dispute.letterUnreadable ? null : dispute.letterContent || '',
          currentRevision,
        };
      }

      const lint = checkSuppliedLetter(input.content, {
        reasonCodes: dispute.reasonCodes,
        storedCreditorName: dispute.storedCreditorName,
        creditorName: dispute.creditorName,
        originalCreditor: dispute.originalCreditor,
        accountNumber: dispute.accountNumber,
        bureau: dispute.bureau,
        identityTheftFlag: dispute.identityTheftFlag,
        letterContextSnapshot: dispute.letterContextSnapshot,
        escalationPath: dispute.escalationPath,
        methodology: dispute.methodology,
        disputeType: dispute.disputeType,
      }, Boolean(input.acknowledgeWarnings));
      if (lint.kind !== 'accepted') return { kind: lint.kind, findings: lint.findings };

      const updatedAt = new Date();
      const revision = currentRevision + 1;
      await transaction.updateLetter(input.disputeId, input.content, updatedAt);
      await transaction.insertRevision({
        disputeId: input.disputeId,
        revision,
        content: input.content,
        source: input.source,
        toneLabel: input.toneLabel || null,
        promptUsed: null,
        lintFindings: lint.findings,
        warningsAcknowledged: lint.warningsAcknowledged,
        acknowledgedBy: lint.warningsAcknowledged ? input.actorUserId : null,
        createdBy: input.actorUserId,
        generationMetadata: input.generationMetadata || null,
        createdAt: updatedAt,
      });

      return { kind: 'saved', content: input.content, revision, updatedAt, findings: lint.findings };
}

export function createSaveDisputeLetter(repository: DisputeLetterWorkflowRepository) {
  return async function saveDisputeLetter(input: SaveLetterInput): Promise<SaveLetterResult> {
    return repository.transaction((transaction) => saveDisputeLetterInTransaction(transaction, input));
  };
}

export const saveDisputeLetter = createSaveDisputeLetter(databaseRepository);
