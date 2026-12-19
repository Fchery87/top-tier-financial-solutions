import { DOCUMENT_UPLOAD_MIME_TYPES, IDENTITY_UPLOAD_MIME_TYPES } from './file-safety';

/**
 * The one list of document types a client may upload in the portal, shared by the upload route, the registration
 * route and the upload modal so they cannot drift. Values are portal form values; `mapLegacyFileType` turns each
 * into a stored document type (`id_document` and `identity_document` become `government_id`, `dispute_letter`
 * becomes `correspondence`). No database access: the modal imports it in the browser.
 */
export const PORTAL_UPLOAD_OPTIONS = [
  { value: 'id_document', label: 'Photo ID (driver license, state ID or passport)' },
  { value: 'proof_of_address', label: 'Proof of address (utility bill or bank statement)' },
  { value: 'ssn_card', label: 'Social Security card' },
  { value: 'credit_report', label: 'Credit report' },
  { value: 'dispute_letter', label: 'Dispute letter' },
  { value: 'correspondence', label: 'Bureau or creditor correspondence' },
  { value: 'other', label: 'Other' },
] as const;

export type PortalUploadType = (typeof PORTAL_UPLOAD_OPTIONS)[number]['value'];

/** Every accepted form value: the modal's options plus `identity_document`, which older portal builds still send. */
export const PORTAL_UPLOAD_DOCUMENT_TYPES = [
  ...PORTAL_UPLOAD_OPTIONS.map((option) => option.value),
  'identity_document',
] as const;

const PORTAL_UPLOAD_TYPE_SET: ReadonlySet<string> = new Set(PORTAL_UPLOAD_DOCUMENT_TYPES);

/** Identity documents are photos or scans: images and PDFs only, never Word or text. */
const IDENTITY_UPLOAD_TYPES: ReadonlySet<string> = new Set(['id_document', 'identity_document', 'ssn_card', 'proof_of_address']);

export function isPortalUploadType(value: string): boolean {
  return PORTAL_UPLOAD_TYPE_SET.has(value);
}

export function isIdentityUploadType(value: string): boolean {
  return IDENTITY_UPLOAD_TYPES.has(value);
}

/** The MIME types a portal upload of this document type may have. Each has a byte signature in file-safety. */
export function allowedPortalUploadMimeTypes(fileType: string): ReadonlySet<string> {
  return isIdentityUploadType(fileType) ? IDENTITY_UPLOAD_MIME_TYPES : DOCUMENT_UPLOAD_MIME_TYPES;
}

export const IDENTITY_UPLOAD_TYPE_ERROR = 'For this document type, upload a photo (JPEG, PNG, GIF or WebP) or a PDF.';
export const DOCUMENT_UPLOAD_TYPE_ERROR = 'Invalid file type. Allowed: PDF, TXT, images, Word documents.';

export function portalUploadTypeError(fileType: string): string {
  return isIdentityUploadType(fileType) ? IDENTITY_UPLOAD_TYPE_ERROR : DOCUMENT_UPLOAD_TYPE_ERROR;
}

export const PORTAL_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
