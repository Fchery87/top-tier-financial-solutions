import { detectCreditReportSource } from '@/lib/parsers/detect-source';
import {
  ConnectorInputError,
  type CreditReportConnector,
  type CreditReportFile,
} from '@/lib/credit-report-connectors/types';

type FileType = CreditReportFile['fileType'];

const FILE_TYPE_BY_EXTENSION: Record<string, FileType> = {
  pdf: 'pdf',
  html: 'html',
  htm: 'html',
  txt: 'txt',
};

// What a browser may declare for each type. Windows often sends an empty type or octet-stream,
// so those are accepted too; the extension and the file's own bytes decide.
const MIME_BY_FILE_TYPE: Record<FileType, readonly string[]> = {
  pdf: ['application/pdf'],
  html: ['text/html', 'application/xhtml+xml'],
  txt: ['text/plain'],
};
const NEUTRAL_MIME = new Set(['', 'application/octet-stream']);

const MAX_SIZE = 10 * 1024 * 1024;
const INVALID_TYPE = 'Invalid file type. Please upload PDF, HTML, or TXT.';
const SNIFF_BYTES = 4096;

function fileTypeFor(file: File): FileType {
  const extension = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
  const fileType = FILE_TYPE_BY_EXTENSION[extension];
  if (!fileType) throw new ConnectorInputError(INVALID_TYPE);
  const declared = file.type.split(';')[0].trim().toLowerCase();
  if (!NEUTRAL_MIME.has(declared) && !MIME_BY_FILE_TYPE[fileType].includes(declared)) {
    throw new ConnectorInputError(INVALID_TYPE);
  }
  return fileType;
}

/** The file's own bytes must look like its type, whatever the name or declared type says. */
function assertContentMatches(fileType: FileType, buffer: Buffer): void {
  if (fileType === 'pdf') {
    // A PDF header may follow up to 1 KB of leading bytes.
    if (!buffer.subarray(0, 1024).includes('%PDF-')) throw new ConnectorInputError('The file is not a valid PDF.');
    return;
  }
  if (buffer.includes(0)) throw new ConnectorInputError('The file is not a valid text file.');
  if (fileType === 'html' && !/<[a-z!]/i.test(buffer.subarray(0, SNIFF_BYTES).toString('utf8'))) {
    throw new ConnectorInputError('The file is not a valid HTML file.');
  }
}

function parseReportDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ConnectorInputError('Invalid report date.');
  return date;
}

export const fileUploadConnector: CreditReportConnector = {
  id: 'file_upload',
  label: 'File upload',
  capabilities: { upload: true, pull: false },
  async ingestUpload({ file, bureau, reportDate }) {
    const fileType = fileTypeFor(file);
    if (file.size > MAX_SIZE) {
      throw new ConnectorInputError('File too large. Maximum size is 10MB.');
    }
    const parsedReportDate = parseReportDate(reportDate);

    const buffer = Buffer.from(await file.arrayBuffer());
    assertContentMatches(fileType, buffer);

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
      reportDate: parsedReportDate,
      sourceProvider,
    };
  },
};
