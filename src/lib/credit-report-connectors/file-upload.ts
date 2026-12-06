import { detectCreditReportSource } from '@/lib/parsers/detect-source';
import {
  ConnectorInputError,
  type CreditReportConnector,
  type CreditReportFile,
} from '@/lib/credit-report-connectors/types';

const FILE_TYPE_BY_MIME: Record<string, CreditReportFile['fileType']> = {
  'application/pdf': 'pdf',
  'text/html': 'html',
  'text/plain': 'txt',
};

const MAX_SIZE = 10 * 1024 * 1024;

export const fileUploadConnector: CreditReportConnector = {
  id: 'file_upload',
  label: 'File upload',
  capabilities: { upload: true, pull: false },
  async ingestUpload({ file, bureau, reportDate }) {
    const fileType = FILE_TYPE_BY_MIME[file.type];
    if (!fileType) {
      throw new ConnectorInputError('Invalid file type. Please upload PDF, HTML, or TXT.');
    }
    if (file.size > MAX_SIZE) {
      throw new ConnectorInputError('File too large. Maximum size is 10MB.');
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    let sourceProvider: string | null = null;
    if (fileType !== 'pdf') {
      // Detection is best effort: a detector failure must never fail a valid upload.
      try {
        const detected = detectCreditReportSource(buffer.toString('utf8'));
        if (detected.source !== 'unknown') sourceProvider = detected.source;
      } catch {
        sourceProvider = null;
      }
    }

    return {
      buffer,
      fileName: file.name,
      fileType,
      bureau: (bureau || 'combined') as CreditReportFile['bureau'],
      reportDate: reportDate ? new Date(reportDate) : null,
      sourceProvider,
    };
  },
};
