# 03: Encrypt secret settings and report PII, scrub telemetry, and remove localStorage PII

Spec: [01-security-and-postgres-hardening.md](../../specs/01-security-and-postgres-hardening.md#3-as-the-firm-owner-i-want-secret-settings-consumer-pii-and-error-telemetry-encrypted-and-scrubbed-at-rest-and-in-transit)
Blocked by: none
Size: medium
Status: done (pending PR)
Branch: `fix/letter-studio-and-data-protection`

## Goal

Close every at-rest, in-transit, and browser-storage PII/secret leak across system settings, credit-report consumer profiles, Sentry/logger/500 responses, and the dispute wizard.

## Done when

- [x] `setSetting()` encrypts every setting where `isSecret === true` (not just `llm.api_key`), `getSetting()` decrypts secret values, `GET /api/workspace/settings` and `GET /api/workspace/settings?category=...` omit `settingValue` on secret rows, and `scripts/rotate-encryption-keys.ts` rotates secret `system_settings` rows.
- [x] `consumer_profiles` (`firstName`, `lastName`, `ssnLast4`, `dateOfBirth` migrated to `text`, `addressStreet`, `employer`) and `personal_info_disputes.value` are encrypted with `encrypt()` at write time, decrypted at read boundaries, and registered in `scripts/rotate-encryption-keys.ts`, with a Drizzle migration generated and verified by empty-DB replay.
- [x] `detectPiiDiscrepancies()` decrypts `consumer_profiles` fields before cross-bureau comparison (no random-IV false positives) and writes masked/redacted summaries instead of raw SSN/DOB plaintext into `bureau_discrepancies`.
- [x] `sentry.server.config.ts` sets `sendDefaultPii: false` and scrubs cookies, auth headers, request bodies, SSNs, emails, bank numbers, and Drizzle parameter payloads in `beforeSend`/`beforeBreadcrumb`; `server-logger.ts` extends `SENSITIVE_KEY` with `routing|account|dob|birth|bank|password|passcode|apiKey|key`; all 9 routes returning `error.message` in 500 JSON return static generic messages.
- [x] `src/hooks/useWizardDraft.ts` removes all `localStorage` persistence of client names, IDs, selected items, and instructions, and dead `src/app/api/workspace/disputes/draft/route.ts` is deleted.
- [x] Tests cover secret setting masking, encrypted `detectPiiDiscrepancies`, Sentry/logger scrubbing, static 500 error responses, and zero `localStorage` writes in `useWizardDraft`, and the full check suite passes.

## Notes

- 9 routes returning `error.message` to sanitize: `portal/documents/upload`, `workspace/disputes/generate-letter`, `workspace/disputes`, `workspace/disputes/[id]`, `workspace/clients/[id]/compare-reports`, `workspace/credit-reports/[id]/parse`, `workspace/credit-reports/[id]`, `workspace/results`, `workspace/settings/llm/test`.
- Never run migrations against production `DATABASE_URL`; test locally via `scripts/replay-migrations.mjs`.
- `@sentry/nextjs` 11 removed the `sendDefaultPii` option (typecheck rejects it). The equivalent is `dataCollection` with PII collection off, set in `src/lib/sentry-scrub.ts` and used by `sentry.server.config.ts` and `instrumentation-client.ts`.
- Existing plaintext rows (`consumer_profiles`, `personal_info_disputes`, secret `system_settings`) are encrypted only when the owner runs `npm run security:rotate-encryption` after applying migration `0066`. Existing `bureau_discrepancies` PII rows are masked only after their reports are re-analysed.
