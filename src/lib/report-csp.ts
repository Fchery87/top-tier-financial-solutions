// Import-free on purpose: src/proxy.ts imports this, so it must not pull in heavier modules.

/** Content-Security-Policy for server-rendered report HTML: no scripts, inline styles and Google Fonts only. */
export const REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'self'; form-action 'none'; base-uri 'none'";

const WORKSPACE_REPORT_PATH = /^\/api\/workspace\/clients\/[^/]+\/audit-report$/;
const PORTAL_REPORT_PATH = '/api/portal/audit-report/view';

/** True for the API routes that return report HTML (not the pages that embed them). */
export function isReportHtmlPath(pathname: string): boolean {
  // The proxy sees the raw, still percent-encoded path, but Next's route lookup also tries the decoded one,
  // so test both. A malformed escape falls back to the raw path.
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // keep the raw path
  }
  return [pathname, decoded].some((p) => WORKSPACE_REPORT_PATH.test(p) || p === PORTAL_REPORT_PATH);
}
