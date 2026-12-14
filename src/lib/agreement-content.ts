export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function feeTermsHtml(feeTerms: string): string {
  return feeTerms
    .split('\n')
    .map((line) => `<p style="font-size: 12px; margin: 0 0 6px 0;">${escapeHtml(line)}</p>`)
    .join('');
}

/**
 * Replaces `{{key}}` with the HTML-escaped value. `trustedHtml` keys are inserted as-is and must
 * already be built from escaped text. One pass, so a substituted value that itself contains
 * `{{...}}` is never expanded. Unknown placeholders are left for later stages (signing).
 */
export function fillAgreementTemplate(
  template: string,
  values: Record<string, string>,
  trustedHtml: Record<string, string> = {},
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (placeholder, key: string) => {
    if (Object.hasOwn(trustedHtml, key)) return trustedHtml[key];
    if (Object.hasOwn(values, key)) return escapeHtml(values[key]);
    return placeholder;
  });
}
