import { randomUUID } from 'crypto';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { deleteFromR2, uploadToR2 } from '@/lib/r2-storage';
import { getConnector } from '@/lib/credit-report-connectors/registry';
import { ConnectorInputError, DuplicateReportError, type CreditReportFile } from '@/lib/credit-report-connectors/types';
import { findLiveDuplicate, sha256Hex } from '@/lib/credit-report-duplicates';
import { resolveActiveRestorationEngagement } from '@/lib/credit-report-engagement';
import { logServerEvent } from '@/lib/server-logger';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

const MIME: Record<CreditReportFile['fileType'], string> = {
  pdf: 'application/pdf',
  html: 'text/html',
  txt: 'text/plain',
};

// Stores the file and inserts a pending row. Parsing is started separately.
// A second live upload of the same file for the client is refused with a 409 (DuplicateReportError):
// a pre-check answers before anything is stored, and the partial unique index settles a concurrent race.
export async function importCreditReport(input: {
  clientId: string;
  engagementId: string | null;
  connectorId: string;
  file: CreditReportFile;
  now: Date;
}) {
  if (!getConnector(input.connectorId)) throw new ConnectorInputError('Unknown report source');

  const fileHash = sha256Hex(input.file.buffer);
  if (await findLiveDuplicate(input.clientId, fileHash)) throw new DuplicateReportError();

  // Stamp the engagement only when it is unambiguous: the caller's, else the client's one active Credit Restoration.
  const engagementId = input.engagementId ?? (await resolveActiveRestorationEngagement(input.clientId)).engagementId;

  const upload = await uploadToR2(
    input.file.buffer,
    input.file.fileName,
    MIME[input.file.fileType],
    `credit-reports/${input.clientId}`
  );
  const id = randomUUID();
  const bureau = input.file.bureau ?? 'combined';

  try {
    await db.insert(creditReports).values({
      id,
      clientId: input.clientId,
      serviceEngagementId: engagementId,
      fileHash,
      fileName: input.file.fileName,
      fileType: input.file.fileType,
      fileUrl: upload.key, // R2 key, not the full URL
      fileSize: upload.size,
      bureau,
      reportDate: input.file.reportDate,
      parseStatus: 'pending',
      connectorId: input.connectorId,
      sourceProvider: input.file.sourceProvider,
      isAnnualDisclosure: input.file.isAnnualDisclosure ?? false,
      uploadedAt: input.now,
      createdAt: input.now,
    });
  } catch (error) {
    // The row never landed, so the stored file would be an orphan.
    try {
      await deleteFromR2(upload.key);
    } catch (cleanupError) {
      logServerEvent({ level: 'error', event: 'server.lib.credit.report.import.orphan.cleanup.failed', error: cleanupError });
    }
    // Only the live-hash index can be violated here (ids are random UUIDs), whatever name the driver reports.
    if (uniqueViolationConstraint(error) !== null) throw new DuplicateReportError();
    throw error;
  }

  return {
    id,
    fileName: input.file.fileName,
    fileType: input.file.fileType,
    fileSize: upload.size,
    bureau,
    parseStatus: 'pending' as const,
    uploadedAt: input.now,
  };
}
