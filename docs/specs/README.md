# Shipwright Specs Index

These six specs define "done" for turning Top Tier Financial Solutions into a hardened, daily-usable private company credit repair CRM. Each spec is scoped so tickets can be cut cleanly and built in parallel lanes where dependencies allow.

| Order | Spec | Focus | Depends on |
|---|---|---|---|
| 1 | [01-security-and-postgres-hardening.md](./01-security-and-postgres-hardening.md) | Critical/High security fixes, Letter Studio Postgres SQL fix, PII encryption and `localStorage` removal | None |
| 2 | [02-core-crm-and-bloat-removal.md](./02-core-crm-and-bloat-removal.md) | Remove DB-backed CMS and legacy tables, complete client lifecycle UI, invite-only `/portal`, unified pay-per-deletion + Demand-Draft billing, scheduled crons | Spec 01 |
| 3 | [03-parsing-identityiq-smartcredit.md](./03-parsing-identityiq-smartcredit.md) | Fix `needs_review` and `parseStatus` bugs, fixture-backed IdentityIQ and SmartCredit (HTML + PDF) parsers, `pdf-parse` v2, remove speculative parsers | Spec 01 |
| 4 | [04-dispute-engine-croa-fcra.md](./04-dispute-engine-croa-fcra.md) | Enforce CROA gates on disputes, real Effective Value account numbers, blocking output linter, unified dispute creation service, FCRA 45-day clock and Metro 2 fixes | Specs 01, 02, 03 |
| 5 | [05-pdf-packets-mail-connector-and-dispute-parity.md](./05-pdf-packets-mail-connector-and-dispute-parity.md) | Merged PDF Dispute Packets + `MailDispatchConnector` seam (ADR 0009), CFPB complaint packets, Round-0 Personal Info/Inquiry/Secondary Bureaus, Creditor/Collector Address Book | Spec 04 |
| 6 | [06-client-voice-and-letter-templates.md](./06-client-voice-and-letter-templates.md) | Every letter in the client's voice, six fact-based bureau templates, templates by default with AI optional | Specs 04, 05 |

## Parallelism

- Specs 02 and 03 can run in parallel once Spec 01 lands (or alongside Spec 01 on disjoint modules).
- Every track ends with Shipwright `verify-live` against a real local/throwaway Postgres and real browser, plus `review-change` and `security-pass`.
