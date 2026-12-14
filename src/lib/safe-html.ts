import sanitize from 'sanitize-html';
import { REPORT_CSP } from '@/lib/report-csp';

const allowedTags = [
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  'ul',
  'ol',
  'li',
  'blockquote',
  'h2',
  'h3',
  'h4',
];

/**
 * Parser-based allowlist sanitizer for stored/user-influenced HTML. Only simple formatting tags survive,
 * with every attribute removed; disallowed tags are dropped and the contents of script/style-like tags are discarded.
 */
export function sanitizeHtml(html: string): string {
  return sanitize(html, {
    allowedTags,
    allowedAttributes: {},
    allowedSchemes: [],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
  });
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for interpolation into HTML text or a quoted attribute. Nullish becomes an empty string. */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}

export { REPORT_CSP };

/** Response headers for a server-rendered HTML report. */
export const REPORT_HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': REPORT_CSP,
  'X-Content-Type-Options': 'nosniff',
} as const;
