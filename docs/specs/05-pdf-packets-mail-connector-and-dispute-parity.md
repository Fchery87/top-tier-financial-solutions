# Spec: Merged PDF Dispute Packets, Mail-Dispatch Connector, and Competitive Dispute Parity

Status: agreed
Related: [CONTEXT.md](../../CONTEXT.md), [ADR 0004](../adr/0004-no-default-direct-disputes-to-furnishers.md), [ADR 0008](../adr/0008-credit-report-connectors.md), [ADR 0009](../adr/0009-mail-dispatch-connectors-and-pdf-packets.md)

## Problem

Even after fixing core bugs, four real-world credit repair workflows that leading CRMs (Credit Repair Cloud, DisputeFox, Client Dispute Manager) treat as daily table stakes are still missing or stubbed here: letters only export as `.txt` with no merged ID/proof-of-address/evidence PDF packet or mail-API seam; CFPB escalation renders a generic creditor letter instead of a structured Regulator Complaint packet; Round-0 personal info suppression, hard inquiry disputes, and secondary bureau freezes/disputes are disconnected from dispute cycles and tracking; and non-bureau letters (FDCPA debt validation, goodwill, pay-for-delete, cease and desist) have no creditor/collector address book and print blank addresses.

## Goal

Give operators single-click print-ready merged PDF Dispute Packets behind a pluggable `MailDispatchConnector`, structured CFPB Regulator Complaint packets, complete Round-0 personal info/inquiry/secondary-bureau workflows, and a Creditor/Collector Address Book with accurate FDCPA/Goodwill/Pay-for-Delete templates.

## User stories and acceptance criteria

### 1. As an operator, I want single-click print-ready merged PDF Dispute Packets with enclosures behind a pluggable `MailDispatchConnector`.

- Given a dispute with a rendered letter and a client who has `accepted` government ID and `accepted` proof of address (plus any linked Evidence Packet files), when staff clicks "Download PDF Packet" (for one dispute or an entire round bundle), then the server calls `recordSensitiveRead()` and generates a US Letter (8.5 x 11 in) PDF formatted for a standard #10 double-window envelope (return address inside x: 0.625–3.75 in, y: 0.5–1.5 in from top; recipient address inside x: 0.625–4.25 in, y: 2.0–3.25 in from top), merging the letter followed by the client's accepted ID, accepted proof of address, and linked evidence attachments (converting PNG/JPEG images to PDF pages and merging valid PDFs).
- Given a client missing an `accepted` ID or `accepted` proof of address, or an engagement that has not cleared Compliance Gate / Cancellation Window (for final mail dispatch; draft preview watermarks `"DRAFT - DO NOT MAIL"` during Cancellation Window), when staff requests a mail-ready PDF packet, then the API returns HTTP 409 listing which required enclosure or compliance check is missing.
- Given a linked enclosure in a non-mergeable format (such as `.docx`, `.gif`, `.txt`, or an encrypted/corrupt PDF), when building a packet or round bundle, then the API returns HTTP 422 `UNSUPPORTED_ENCLOSURE_FORMAT` naming the exact document ID and filename (and for round bundles, fails atomically listing every dispute with missing/incompatible enclosures instead of silently skipping pages).
- Given the `MailDispatchConnector` registry (`src/lib/mail-dispatch/`), when `manual_pdf` dispatches a packet, then it returns the generated PDF artifact and records `mail_connector_id = 'manual_pdf'`, `delivery_status = 'ready_to_mail'` (moving to `'mailed'` / `'in_transit'` / `'delivered'` via submission tracking or future provider webhooks).
- Given a future connector ID not yet configured (e.g., `lob`, `postgrid`), when requested, then the registry returns a clean structured `CONNECTOR_NOT_CONFIGURED` refusal without mutating dispute state.

### 2. As an operator, I want CFPB escalations to generate a structured Regulator Complaint packet instead of a generic dispute letter.

- Given an item whose escalation policy routes to `targetRecipient: 'cfpb'` (passing `cfpb-eligibility.ts` 45-day or post-response CRA predecessor checks), when staff generates the escalation, then the system produces a structured CFPB Complaint Packet containing: complaint narrative summary (ready to paste into the CFPB portal), chronological timeline of prior CRA dispute dates/tracking numbers/outcomes, quoted unresolved Objective Findings, and a downloadable merged evidence PDF of prior letters, delivery proofs, and bureau responses (guarded by `recordSensitiveRead()`).
- Given an item that does not satisfy `cfpb-eligibility.ts`, when CFPB packet generation is attempted, then the server refuses with HTTP 409 explaining the missing predecessor step.

### 3. As an operator, I want Round-0 Personal Info suppression, Hard Inquiry disputes, and Secondary Bureau workflows integrated cleanly into dispute tracking.

- Given personal info variations (`personal_info_disputes`) and hard inquiries (`inquiry_disputes`) extracted from IdentityIQ or SmartCredit reports, when staff adds them to a round or creates Round-0 disputes, then `disputes` stores `item_kind` (`tradeline`, `personal_info`, `inquiry`, `secondary_bureau`) and `item_id` alongside `service_engagement_id`, `POST /api/workspace/dispute-cycles` accepts typed item selections (not only `negative_items` IDs), and they appear on `/workspace/disputes` and `DisputesTab` with response logging and follow-up.
- Given all 7 secondary consumer reporting agencies (`lexisnexis`, `innovis`, `sagestream`, `ars`, `corelogic`, `chexsystems`, `ews`) defined with canonical mailing addresses in `config/dispute-strategies.yaml` (single source of truth), when staff opens the Secondary Bureaus workflow on a client profile, then they can track freeze/opt-out status per agency and generate accurate freeze/opt-out or factual dispute letters, visible across `/workspace/disputes` and `/api/workspace/results` (removing big-3-only hardcoding).

### 4. As an operator, I want a Creditor/Collector Address Book and proper FDCPA, Goodwill, Pay-for-Delete, and Cease-and-Desist workflows.

- Given a staff user managing `creditor_addresses` (seeded with major furnishers/collectors and editable in `/workspace/settings` or inline during dispute creation), when generating a `debt_validation`, `goodwill`, `pay_for_delete`, `cease_desist`, or manual `direct_dispute` letter, then the letter resolves the recipient's real street/city/state/zip from the directory (refusing generation with HTTP 400 `RECIPIENT_ADDRESS_REQUIRED` if no address is on file or supplied inline, never printing a blank `Credit Dispute Department` block).
- Given a collector `debt_validation` dispute (FDCPA 15 U.S.C. 1692g), when generated, then the prompt/template uses dedicated FDCPA debt validation framing (not bureau reinvestigation framing), records the optional initial dunning notice date to track the 30-day validation window, and never cites `FCRA § 623(a)(8)` as an enforceable CRO obligation (ADR 0004).
- Given `goodwill`, `pay_for_delete`, or `cease_desist` strategies, when generated, then each uses its own deterministic prompt strategy and fallback template (never defaulting to generic bureau factual-dispute text).

## Test seams

- **PDF packet & connector tests:** Server-side PDF generation + PNG/JPEG/PDF enclosure merge asserting `%PDF-` header, page count, US Letter dimensions (612 x 792 pt), missing-enclosure 409 refusal, non-mergeable format 422 refusal, `recordSensitiveRead()` call, draft watermark during Cancellation Window, and `MailDispatchConnector` registry contract.
- **CFPB packet tests:** Eligibility 409 refusal + full complaint narrative/timeline/attachment assembly.
- **Round-0 & Address Book API + UI tests:** Typed `item_kind`/`item_id` cycle enrollment + dispute creation, all 7 secondary bureau addresses resolved from YAML + freeze tracking, creditor address resolution + 400 refusal when missing, and FDCPA/Goodwill/PFD/Cease-and-Desist prompt strategy selection.

## Decisions that constrain the build

- Governed by [ADR 0009](../adr/0009-mail-dispatch-connectors-and-pdf-packets.md) and [ADR 0004](../adr/0004-no-default-direct-disputes-to-furnishers.md).
- Selecting the PDF generation/merge library (`pdf-lib`) requires Shipwright `vet-dependency` before installation.
- Keep medical debt state rules gated on `counselReviewed === true` until owner legal review.

## Out of scope

- Live Lob / PostGrid / DocuPost / LetterStream API credentials and webhook secret provisioning (plugs into `MailDispatchConnector` later once vendor is chosen).
- Automated OCR/parsing of scanned bureau response letters.
- Multi-client batch auto-generation across the entire client roster in one click.

## Open questions

- None blocking; owner decides later which commercial mail vendor (`lob`, `postgrid`, `docupost`, or `letterstream`) to plug into `MailDispatchConnector`.
