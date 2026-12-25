# Shipwright Tickets Backlog

Master ticket index covering all six agreed specs in [docs/specs/README.md](../specs/README.md). Every spec acceptance criterion maps to at least one vertical ticket below.

## Ready to start now (unblocked)

Five tickets have `Blocked by: none` and touch disjoint modules, so **up to 3 parallel lanes** (`run-lanes`, per `AGENTS.md`) can start immediately:

- **Lane 1:** Ticket `01` (Letter Studio Postgres lock) -> fast win, then pick up `04`
- **Lane 2:** Ticket `02` (XSS & RegExp contract tampering)
- **Lane 3:** Ticket `03` (Encrypt secrets/PII, scrub telemetry, remove `localStorage` PII) or Ticket `05` (Remove DB CMS & consolidate settings)

## Full backlog

| Ticket | Track | One-line goal | Size | Blocked by |
|---|---|---|---|---|
| [01](01-security-hardening/01-fix-letter-studio-postgres-lock.md) | 01 Security | Fix `saveDisputeLetter` raw SQL `FOR UPDATE OF disputes` and qualified columns | small | none |
| [02](01-security-hardening/02-fix-xss-and-contract-tampering.md) | 01 Security | Replace regex HTML sanitizer, fix agreement XSS/RegExp tampering, escape & CSP-lock HTML reports | medium | none |
| [03](01-security-hardening/03-encrypt-secrets-pii-and-scrub-errors.md) | 01 Security | Encrypt all secret settings & report PII, scrub Sentry/logger/500s, drop `localStorage` wizard PII | medium | none |
| [04](01-security-hardening/04-harden-uploads-idors-auth-and-limits.md) | 01 Security | Enforce upload magic bytes, IDOR scoping, SSRF, DB banned-user checks, MFA on sensitive caps, audit & rate limits | medium | none |
| [05](02-core-crm/05-remove-public-cms-and-consolidate-settings.md) | 02 Core CRM | Delete DB marketing CMS & dead modules, make public pages static, consolidate `/workspace/settings` + Email Templates UI | medium | none |
| [06](02-core-crm/06-retire-legacy-tables-and-unify-billing.md) | 02 Core CRM | Retire legacy billing/case/SLA tables safely, preserve ADR 0006 lock, unify Billing tab (Demand Drafts primary), add `vercel.json` crons | medium | 05 |
| [07](02-core-crm/07-complete-client-lifecycle-and-search.md) | 02 Core CRM | Wire lead conversion, fix client create/edit 400s, interactive `StageStepper`, encrypted name/phone search, client soft-archive | medium | 06 |
| [08](02-core-crm/08-agreements-ui-and-invite-only-auth.md) | 02 Core CRM | Add client Agreements UI + single-use client & team invites, disable open `/sign-up`, gate `set-role` bootstrap | medium | 06 |
| [09](02-core-crm/09-unblock-and-complete-client-portal.md) | 02 Core CRM | Re-key `/portal` onto `service_engagements`, wire Messages/Onboarding/Progress/POA+SSN upload/rejection status, add 3-day Cancel Agreement | medium | 07, 08 |
| [10](03-parsing/10-fix-ingestion-pipeline-and-report-guards.md) | 03 Parsing | Fix `needs_review` half-ingestion, `parseStatus` ordering, engagement/date backfill, SHA-256 duplicates, safe re-parse, `public_records`, per-bureau compare | medium | 03, 04 |
| [11](03-parsing/11-harden-identityiq-html-parser.md) | 03 Parsing | Fix IdentityIQ multi-account creditors, 4-column DOFD/removal/OC extraction, bureau-keyed `YYYY-MM` payment grids, and derogatory presence | medium | 10 |
| [12](03-parsing/12-harden-smartcredit-pdf-v2-and-prune-parsers.md) | 03 Parsing | Rebuild SmartCredit parser, upgrade `pdf-parse` v2 with IIQ/SC PDF extractors & scanned-PDF error, prune 6 speculative parsers, add `is_annual_disclosure` | medium | 10 |
| [13](04-dispute-engine/13-unify-disputes-croa-gates-and-account-numbers.md) | 04 Disputes | Unify dispute creation/submission behind CROA gates, auto-record `first_dispute_package_submitted`, fix UUID account numbers, propagate engagement ID | medium | 01, 07, 10 |
| [14](04-dispute-engine/14-harden-linter-findings-clocks-and-analytics.md) | 04 Disputes | Upgrade output linter to block unsafe claims/ADR 0004 violations, gate unreviewed medical statutes, fix 45-day clock, Metro 2 false positive, effectiveness & results | medium | 13 |
| [15](04-dispute-engine/15-fix-submission-tracking-evidence-and-sent-ui.md) | 04 Disputes | Fix per-bureau bulk tracking, add Mark-as-Sent UI, link `EvidencePacketPanel` to items, idempotent outcomes, post-send immutability, 503 rewrite guard | medium | 13 |
| [16](05-pdf-and-parity/16-build-merged-pdf-packets-and-mail-connector.md) | 05 Parity | Build US Letter #10 window merged PDF Dispute Packets + `MailDispatchConnector` (`manual_pdf` default) with 409/422 enclosure guards | medium | 13, 15 |
| [17](05-pdf-and-parity/17-build-cfpb-regulator-complaint-packets.md) | 05 Parity | Build structured CFPB Regulator Complaint narrative, chronology, and merged evidence PDF behind `cfpb-eligibility.ts` | small | 16 |
| [18](05-pdf-and-parity/18-wire-round0-personal-info-inquiries-and-secondary-bureaus.md) | 05 Parity | Wire typed Round-0 personal info/inquiries and all 7 secondary bureaus (canonical YAML addresses + freeze tracking) into cycles and results | medium | 11, 12, 13 |
| [19](05-pdf-and-parity/19-build-creditor-address-book-and-non-bureau-strategies.md) | 05 Parity | Build Creditor/Collector Address Book and dedicated FDCPA § 1692g, Goodwill, Pay-for-Delete, Cease-and-Desist, and courtesy direct-dispute strategies | medium | 13, 14 |
| [20](06-letters/20-put-every-letter-in-the-clients-voice.md) | 06 Letters | Put every letter in the client's own voice and give each recipient only what it needs | small | none |
| [21](06-letters/21-add-fact-based-bureau-templates.md) | 06 Letters | Replace the generic bureau letter with six templates chosen from recorded facts | medium | 20 |
| [22](06-letters/22-make-templates-the-default.md) | 06 Letters | Make templates the default and AI a choice | small | 21 |

## Spec coverage check

Every acceptance criterion across Specs `01` through `06` is mapped to at least one ticket (`01` through `22`). Zero criteria left uncovered.
