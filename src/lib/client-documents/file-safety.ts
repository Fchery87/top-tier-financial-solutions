/**
 * What a stored client document may be served as, and whether an uploaded file's bytes match the type the browser
 * declared. Client files are untrusted: only PDF, JPEG and PNG ever open inline in a staff browser; anything else
 * is served as an attachment with a neutral content type, so an uploaded page can never render.
 */

/** Types a staff "View" may open inline. Everything else downloads. */
export const INLINE_VIEWABLE_MIME_TYPES: ReadonlySet<string> = new Set(['application/pdf', 'image/jpeg', 'image/png']);

const NEUTRAL_CONTENT_TYPE = 'application/octet-stream';

/**
 * Document uploads (messages, evidence): PDF, plain text, common images and Word. Never HTML, SVG, XML or an
 * executable: a stored file must not be a page or a program. Each type here has a signature below.
 */
export const DOCUMENT_UPLOAD_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'text/plain',
  'image/jpeg',
  'image/png',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

/** Identity documents: images and PDFs only. */
export const IDENTITY_UPLOAD_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

export function isInlineViewable(mimeType: string | null | undefined): boolean {
  return Boolean(mimeType && INLINE_VIEWABLE_MIME_TYPES.has(mimeType));
}

/** The content type the signed URL tells the browser: the stored type when it is safe to render, else neutral. */
export function servedContentType(mimeType: string | null | undefined): string {
  return mimeType && isInlineViewable(mimeType) ? mimeType : NEUTRAL_CONTENT_TYPE;
}

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  bytes.length >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value);

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** PDF readers accept a header anywhere in the first 1024 bytes. */
function hasPdfHeader(bytes: Uint8Array): boolean {
  const header = ascii('%PDF-');
  const limit = Math.min(bytes.length - header.length, 1024);
  for (let offset = 0; offset <= limit; offset += 1) if (startsWith(bytes, header, offset)) return true;
  return false;
}

/** A text file that is really markup is refused: it would be a page, not a note. */
function looksLikeMarkup(bytes: Uint8Array): boolean {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 512)).replace(/^﻿/, '').trimStart().toLowerCase();
  return /^<(!doctype|html|head|body|script|svg|iframe|\?xml)\b/.test(head);
}

const SIGNATURES: Record<string, (bytes: Uint8Array) => boolean> = {
  'application/pdf': hasPdfHeader,
  'image/jpeg': (bytes) => startsWith(bytes, [0xff, 0xd8, 0xff]),
  'image/png': (bytes) => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/gif': (bytes) => startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a')),
  'image/webp': (bytes) => startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8),
  'application/msword': (bytes) => startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': (bytes) => startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]),
  'text/plain': (bytes) => !looksLikeMarkup(bytes),
};

/**
 * Whether the file's leading bytes agree with the declared MIME type. The browser-declared type alone is not
 * trusted. A type with no known signature never matches, so callers must allowlist types first.
 */
export function contentMatchesDeclaredType(bytes: Uint8Array, mimeType: string): boolean {
  const check = SIGNATURES[mimeType];
  return check ? check(bytes) : false;
}
