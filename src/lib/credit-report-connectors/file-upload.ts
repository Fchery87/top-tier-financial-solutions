import { detectCreditReportSource, isConfidentAnnualDisclosure } from '@/lib/parsers/detect-source';
import { contentMatchesDeclaredType } from '@/lib/client-documents/file-safety';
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
  // Own properties only: 'constructor' and the like must stay on the controlled 400 path.
  const fileType = Object.hasOwn(FILE_TYPE_BY_EXTENSION, extension) ? FILE_TYPE_BY_EXTENSION[extension] : undefined;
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
    // The shared check: a PDF header may follow up to 1 KB of leading bytes.
    if (!contentMatchesDeclaredType(buffer, 'application/pdf')) throw new ConnectorInputError('The file is not a valid PDF.');
    return;
  }
  if (buffer.includes(0)) throw new ConnectorInputError('The file is not a valid text file.');
  if (fileType === 'html' && !/<[a-z!]/i.test(buffer.toString('utf8').trimStart().slice(0, SNIFF_BYTES))) {
    throw new ConnectorInputError('The file is not a valid HTML file.');
  }
}

function parseReportDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  // Validate the calendar component before any timestamp offset is applied.
  const day = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(value)?.[1];
  if (!day || Number.isNaN(date.getTime()) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new ConnectorInputError('Invalid report date.');
  }
  return date;
}

export const fileUploadConnector: CreditReportConnector = {
  id: 'file_upload',
  label: 'File upload',
  capabilities: { upload: true, pull: false },
  async ingestUpload({ file, bureau, reportDate, isAnnualDisclosure }) {
    const fileType = fileTypeFor(file);
    if (file.size > MAX_SIZE) {
      throw new ConnectorInputError('File too large. Maximum size is 10MB.');
    }
    const parsedReportDate = parseReportDate(reportDate);

    const buffer = Buffer.from(await file.arrayBuffer());
    assertContentMatches(fileType, buffer);

    let sourceProvider: string | null = null;
    let annualEvidence = false;
    if (fileType !== 'pdf') {
      // Detection is best effort: a detector failure must never fail a valid upload.
      try {
        const detected = detectCreditReportSource(buffer.toString('utf8'));
        annualEvidence = isConfidentAnnualDisclosure(detected);
        // Generic bureau marks alone (low confidence) do not name a provider.
        if (detected.source !== 'unknown' && detected.confidence !== 'low') sourceProvider = detected.source;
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
      isAnnualDisclosure: isAnnualDisclosure === true || annualEvidence,
    };
  },
};
