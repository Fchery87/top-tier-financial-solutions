export interface CreditReportFile {
  buffer: Buffer;
  fileName: string;
  fileType: 'pdf' | 'html' | 'txt';
  bureau: 'transunion' | 'experian' | 'equifax' | 'combined' | null;
  reportDate: Date | null;
  sourceProvider: string | null; // e.g. 'identityiq', from detect-source, or the API name
  /** A free annual disclosure (AnnualCreditReport.com): set by the uploader or by source detection. */
  isAnnualDisclosure?: boolean;
}

export interface CreditReportConnector {
  id: string;
  label: string;
  capabilities: { upload: boolean; pull: boolean };
  ingestUpload?(input: { file: File; bureau: string | null; reportDate: string | null; isAnnualDisclosure?: boolean }): Promise<CreditReportFile>;
  pull?(input: { clientId: string; engagementId: string | null }): Promise<CreditReportFile>;
}

export class ConnectorInputError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message);
    this.name = 'ConnectorInputError';
  }
}

/** The client already has a live report with the same file contents. */
export class DuplicateReportError extends ConnectorInputError {
  constructor() {
    super('This file has already been uploaded for this client.', 409);
    this.name = 'DuplicateReportError';
  }
}
