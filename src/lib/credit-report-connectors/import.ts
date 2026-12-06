import { randomUUID } from 'crypto';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { uploadToR2 } from '@/lib/r2-storage';
import { getConnector } from '@/lib/credit-report-connectors/registry';
import { ConnectorInputError, type CreditReportFile } from '@/lib/credit-report-connectors/types';

const MIME: Record<CreditReportFile['fileType'], string> = {
  pdf: 'application/pdf',
  html: 'text/html',
  txt: 'text/plain',
};

// Stores the file and inserts a pending row. Parsing is started separately.
export async function importCreditReport(input: {
  clientId: string;
  engagementId: string | null;
  connectorId: string;
  file: CreditReportFile;
  now: Date;
}) {
  if (!getConnector(input.connectorId)) throw new ConnectorInputError('Unknown report source');

  const upload = await uploadToR2(
    input.file.buffer,
    input.file.fileName,
    MIME[input.file.fileType],
    `credit-reports/${input.clientId}`
  );
  const id = randomUUID();
  const bureau = input.file.bureau ?? 'combined';

  await db.insert(creditReports).values({
    id,
    clientId: input.clientId,
    fileName: input.file.fileName,
    fileType: input.file.fileType,
    fileUrl: upload.key, // R2 key, not the full URL
    fileSize: upload.size,
    bureau,
    reportDate: input.file.reportDate,
    parseStatus: 'pending',
    connectorId: input.connectorId,
    sourceProvider: input.file.sourceProvider,
    uploadedAt: input.now,
    createdAt: input.now,
  });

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
