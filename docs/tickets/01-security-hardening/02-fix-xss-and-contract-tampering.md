# 02: Fix stored XSS and RegExp contract tampering in agreements and HTML reports

Spec: [01-security-and-postgres-hardening.md](../../specs/01-security-and-postgres-hardening.md#2-as-the-firm-owner-i-want-agreement-signing-and-html-creditaudit-reports-to-be-immune-to-stored-xss-and-contract-tampering)
Blocked by: none
Size: medium
Status: done (pending PR)
Branch: `fix/letter-studio-and-data-protection`

## Goal

Replace regex HTML sanitization with a vetted HTML parser allowlist, eliminate RegExp injection and unescaped interpolation during CROA agreement signing, and HTML-escape plus CSP-lock server-rendered audit and credit analysis HTML reports.

## Done when

- [x] Run Shipwright `vet-dependency` before adding a parser-based HTML sanitizer (`sanitize-html` or `isomorphic-dompurify`) and replace the regex implementation in `src/lib/safe-html.ts`.
- [x] `sanitizeHtml('<svg/onload=alert(1)>')`, `<img src=x onerror=alert(1)>`, and `javascript:` URLs strip all unsafe tags and event attributes while preserving safe formatting tags.
- [x] `POST /api/portal/agreement/sign` allowlists `initials` keys (`^[a-z0-9_]{1,64}$`), validates initial values (1 to 6 ASCII letters), replaces placeholders with literal `replaceAll()` (zero `new RegExp()` calls), validates drawn signatures strictly as `^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$`, and HTML-escapes every interpolated value (`initials`, `signatureData`, `userAgent`, `ipAddress`, decrypted client name, email).
- [x] Unhappy paths handled: malformed `initials` key (`"}}|[\\s\\S]+|{{"`), oversized initial value, or invalid drawn signature URI returns HTTP 400 without modifying `client_agreements`.
- [x] `src/lib/audit-report.ts` and `src/lib/credit-analysis-report.ts` HTML-escape every dynamic field, `src/app/api/workspace/clients/[id]/audit-report/route.ts` decrypts `client.phone` before rendering, and both workspace and portal HTML report routes send `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'self'`.
- [x] Tests cover each XSS/tampering payload, decrypted phone rendering, CSP response headers, and valid signing flows, and the full check suite passes.

## Notes

- Key files: `src/lib/safe-html.ts`, `src/app/api/portal/agreement/sign/route.ts`, `src/lib/audit-report.ts`, `src/lib/credit-analysis-report.ts`, `src/app/api/workspace/clients/[id]/audit-report/route.ts`, `src/app/api/portal/audit-report/view/route.ts`.
- Reuse the `esc()` helper pattern from `src/lib/payments/draft-render.ts:15-17`.
