import 'server-only';

import {
  recordAdminActivity,
  type DatabaseExecutor,
} from '@/lib/admin-activity';

interface SensitiveReadBase {
  actorUserId: string;
  route: string;
  requestId: string;
}

export type SensitiveReadInput =
  | (SensitiveReadBase & {
    kind: 'client_record';
    clientId: string;
  })
  | (SensitiveReadBase & {
    kind: 'credit_report';
    creditReportId: string;
  })
  | (SensitiveReadBase & {
    kind: 'client_document';
    clientId: string;
    documentId: string;
  })
  | (SensitiveReadBase & {
    kind: 'dispute_letter';
    disputeId: string;
  })
  | (SensitiveReadBase & {
    kind: 'message_attachment';
    attachmentId: string;
    messageId: string;
  });

export async function recordSensitiveRead(
  executor: DatabaseExecutor,
  input: SensitiveReadInput,
): Promise<void> {
  const metadata = {
    requestId: input.requestId,
    route: input.route,
  };

  switch (input.kind) {
    case 'client_record':
      await recordAdminActivity(executor, {
        actorUserId: input.actorUserId,
        action: 'client_record.viewed',
        subjectType: 'client_record',
        subjectId: input.clientId,
        metadata,
      });
      return;
    case 'credit_report':
      await recordAdminActivity(executor, {
        actorUserId: input.actorUserId,
        action: 'credit_report.viewed',
        subjectType: 'credit_report',
        subjectId: input.creditReportId,
        metadata,
      });
      return;
    case 'client_document':
      await recordAdminActivity(executor, {
        actorUserId: input.actorUserId,
        action: 'client_document.viewed',
        subjectType: 'client_record',
        subjectId: input.clientId,
        metadata: { ...metadata, documentId: input.documentId },
      });
      return;
    case 'dispute_letter':
      await recordAdminActivity(executor, {
        actorUserId: input.actorUserId,
        action: 'dispute_letter.viewed',
        subjectType: 'dispute_letter',
        subjectId: input.disputeId,
        metadata,
      });
      return;
    case 'message_attachment':
      await recordAdminActivity(executor, {
        actorUserId: input.actorUserId,
        action: 'message_attachment.viewed',
        subjectType: 'message_attachment',
        subjectId: input.attachmentId,
        metadata: { ...metadata, messageId: input.messageId },
      });
      return;
    default: {
      const _exhaustive: never = input;
      return _exhaustive;
    }
  }
}
