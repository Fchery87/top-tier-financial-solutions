# Top Tier Financial Solutions Context

## Glossary

### Client Lifecycle

The canonical lifecycle for a credit repair client from first contact through closure.

Stages:

1. Lead
2. Consultation Scheduled
3. Qualified
4. Agreement Sent
5. Agreement Signed
6. Cancellation Window
7. Onboarding Documents Required
8. Ready for First Work
9. Active Dispute Cycle
10. Awaiting Bureau/Furnisher Response
11. Results Review
12. Next Round or Completed
13. Maintenance/Monitoring
14. Closed

Use this lifecycle as the backbone for onboarding, compliance gates, portal progress, staff work queues, and operational analytics.

The staff stepper groups these stages into six visible steps derived directly from `service_engagements.lifecycle_stage`. Legacy `clients.stage` is retired so the engagement lifecycle is the single source of truth.

| Stepper group | Canonical lifecycle stages |
|---|---|
| Lead | `lead` |
| Consultation | `consultation_scheduled`, `qualified` |
| Agreement | `agreement_sent`, `agreement_signed`, `cancellation_window` |
| Onboarding | `onboarding_documents_required`, `ready_for_first_work` |
| Active | `active_dispute_cycle`, `awaiting_response`, `results_review`, `next_round_or_completed` |
| Completed | `maintenance_monitoring`, `closed` |

### Client Request

Something the firm is waiting on from a client: a signature, a document, or a new credit report. A Client Request closes automatically when the thing arrives.

### Reminder

An email sent on day 2, 5, or 10 of an open Client Request.

### Escalation

A staff task created when Reminders have not worked.

### Communications Feed

Every message, email, Reminder, and document event for a client in date order, computed from existing records.

### Ready for First Work

The first lifecycle stage where credit repair service work may begin.

A client reaches Ready for First Work only after all required service-start conditions are satisfied:

1. Service agreement signed
2. Required CROA disclosures acknowledged
3. Cancellation window completed, unless an explicitly approved lawful exception applies
4. Required identity and proof-of-address documents uploaded
5. Credit report access consent captured
6. First-work checklist completed

Before this stage, the system must not allow dispute preparation, bureau/furnisher/collector contact, or billable service work.

### Services Rendered

A completed, concrete credit repair service event that can support compliant invoicing.

Examples include credit report imported and reviewed, first dispute package prepared, dispute package mailed, bureau/furnisher/collector response reviewed, or progress report prepared.

Billing must be tied to Services Rendered rather than signup, elapsed time, or unsupported promises. The system should only allow an invoice to become payable after at least one qualifying Services Rendered event has been recorded.

Internal dispute strategy preparation and draft letter generation during the Cancellation Window do not count as Services Rendered. They become billable only when tied to allowed post-window external execution or another qualifying service event.

### First Dispute Package Submitted

The first qualifying billable credit repair service event.

First Dispute Package Submitted means an approved dispute package was mailed or submitted to at least one bureau, furnisher, collector, creditor, or regulator after the Cancellation Window rules allow external execution, and Submission Tracking was recorded.

### Credit Audit Engagement

A separate Service Engagement for paid credit audit or credit analysis work.

Credit report import and review are not billable as part of the Credit Restoration engagement before First Dispute Package Submitted. They may be billable only when sold as a separate Credit Audit Engagement with its own agreement, fee terms, and service scope.

In v1, paid Credit Audit Engagements use the same conservative agreement, disclosure, and Cancellation Window pattern as Credit Restoration engagements.

A Credit Audit Engagement may lead to a Credit Restoration offer. If the Client proceeds, create a new Credit Restoration Service Engagement with its own agreement, Cancellation Window, Compliance Gate, and billing rules. Do not mutate the completed audit engagement into credit restoration.

Credit Audit Engagement reports require Report Release Approval before they are made visible to the Client.

### Results-Verified Billing Lock

An additional billing restriction for result-based or telemarketing-related credit repair billing.

When this lock applies, the system must prevent result-based fees until the promised result has been verified by the required supporting credit report timing and documentation. This lock is stricter than Services Rendered and should override ordinary invoice readiness.

### Dispute Cycle

One coordinated round of dispute work for a client.

A Dispute Cycle includes item selection, policy approval, evidence attachment, letter generation, client confirmation of high-risk claims, mailing or submission, response deadline tracking, bureau/furnisher/collector response capture, outcome recording, and the next-cycle decision.

Use Dispute Cycle as the canonical term. A round is only the cycle number within a client's dispute history.

### Standing Dispute Authorization

Permission granted in the service agreement for specialists to proceed with ordinary credit restoration dispute work without requiring per-letter client approval.

Standing Dispute Authorization covers ordinary factual, Metro 2, and verification-based disputes.

It does not cover high-risk factual claims that require explicit client confirmation, such as not-mine claims, identity theft, fraud, never-late claims, unauthorized inquiries, sworn statements, or any claim requiring a police report, FTC report, or similarly specific evidence.

High-risk factual claims must be confirmed by the client before they are used in a dispute letter or submission.

### Lead

A pre-client sales opportunity.

A Lead represents someone who has shown interest, submitted a form, scheduled a consultation, or otherwise entered the sales pipeline before becoming a service client.

Free consultations and free lead-magnet credit audits remain in the Lead or consultation flow. They do not require a full Service Engagement unless the person buys a paid Credit Audit Engagement or Credit Restoration Engagement, or the result must be delivered through the Client Collaboration Workspace.

### User

An authenticated login identity.

A User controls access to the application and portal. A User is not automatically a Client.

### Client

The person receiving credit restoration services through a service relationship with the business.

A Client may exist without a linked User during staff-managed onboarding. Portal access requires linking the Client to exactly one User.

### Client Collaboration Workspace

The client portal experience for participating in the credit restoration process.

Clients can view progress, upload required documents, message the team, manage notification preferences, review educational resources, see next actions, and submit explicit confirmations for high-risk factual claims.

Clients should not directly edit dispute strategy, change operational statuses, alter dispute cycle decisions, or override compliance gates.

### Client Progress Snapshot

The computed source of truth for a client's current progress.

A Client Progress Snapshot is derived from lifecycle stage, open client-visible tasks, document checklist completion, active Dispute Cycle status, latest credit score history, recent dispute outcomes, and unresolved compliance gates.

Progress should be computed from operational records rather than manually maintained as freeform status text.

### Evidence Packet

The set of documents and client confirmations attached to a dispute claim.

Ordinary verification disputes may use default identity and proof-of-address documents. High-risk factual claims require claim-specific evidence before the system allows letter generation or submission.

Evidence should be organized around the claim or dispute it supports, not stored only as loose client documents.

### Letter Renderer

The AI-assisted drafting role for dispute letters.

A Letter Renderer turns approved dispute strategy inputs into polished letter language. It must not decide eligibility, choose reason codes, determine required evidence, classify claim risk, select target recipients, choose escalation paths, invent facts, or upgrade claims.

Deterministic application code must make policy decisions before any Letter Renderer is invoked.

### Response Review

The required review step after a bureau, furnisher, collector, or creditor response is received.

During Response Review, staff records the response, classifies the outcome, attaches the response document, updates score or report changes when applicable, and lets the system compute the next decision.

Possible next decisions include closing the item, updating the item, escalating to the next Dispute Cycle, requesting method of verification, sending a New-Evidence Bureau Dispute, filing a Regulator Complaint, or marking the item as not worth further action.

Every response must go through Response Review before a next Dispute Cycle is created.

### Bureau Dispute

A dispute sent to a credit bureau. It is the only dispute this business prepares that obligates the furnisher to investigate, because the bureau's notice is what triggers the furnisher's duty.

### Direct Dispute

A dispute sent straight to a furnisher instead of through a bureau.

A furnisher may ignore a Direct Dispute that a credit repair organization submitted, prepared, or supplied the form for. A Direct Dispute this business prepares is therefore a courtesy request with no duty to investigate behind it, and letters must never claim otherwise. It is never a default Dispute Cycle step. Staff may send one manually.

### New-Evidence Bureau Dispute

A repeat Bureau Dispute on an item that was already Verified, which carries at least one fact the earlier disputes did not.

It replaces the old third-round letter to the furnisher. When there is no new fact, the next step is a Regulator Complaint instead.

### Regulator Complaint

A complaint filed with a regulator such as the CFPB about how a bureau or furnisher handled a dispute. It is a complaint packet, not a dispute letter.

### Date of First Delinquency (DOFD)

The month the consumer first fell behind and never caught up before the account went to collection or charge-off. It starts the seven-year reporting period.

Each bureau may report a different DOFD for the same account. Last activity and the date reported are never a DOFD.

### Cross-Bureau Mismatch

The same account reported with different values by different bureaus in comparable Credit Report Pulls. Separate single-bureau pulls are comparable when they were taken no more than 30 days apart and the account is confidently matched between them.

At most one of the values can be right, so a Cross-Bureau Mismatch is an objective finding. An account that appears on some bureaus but not others is not a mismatch, because furnishers do not have to report to every bureau.

### Finding

A specific, checkable problem with how an item is reported, stated with the reported value and why it is wrong. Findings are detected in every Dispute Cycle from the first, not only when an item escalates.

### Objective Finding

A Finding anyone can confirm from the reports alone. Examples are a Cross-Bureau Mismatch, an impossible order of dates, amounts that contradict each other, or a change between Credit Report Pulls. Letters lead with Objective Findings.

### Interpretive Finding

A Finding that rests on how a reporting guideline should be read, such as a scheduled payment on a charged-off account. An item whose only Findings are interpretive is held for staff review instead of going into a letter automatically.

### New Fact

A Finding or document that no earlier letter on the same item cited, in any Dispute Cycle of the Service Engagement. Rewording an earlier argument is not a New Fact.

### Item Timeline

Every Credit Report Pull of a Service Engagement in which an item appears or should appear, in date order. Changes between pulls are judged against the whole Item Timeline, not only the previous pull.

### Reinsertion

An item that was deleted from a bureau and later reappears on that bureau within the same Item Timeline. The bureau must notify the consumer in writing within five business days of reinserting an item.

### Bureau Reporting Policy

A reporting limit the bureaus adopted voluntarily, such as not reporting paid medical collections. Letters present it as the bureau's own published policy, never as law.

### Medical Debt State Rule

A state law that limits reporting of medical debt for that state's residents. The state is the Client's current residence when the dispute is prepared. Medical debt charged to a general-purpose credit card is outside these rules.

### Submission Tracking

The record of how a dispute letter or package was sent to a bureau, furnisher, collector, creditor, or regulator.

Submission Tracking includes submission method, mailing or submission date, certified/tracking number when available, recipient, expected response deadline, proof document, delivery status, and response status.

Submission Tracking is core to the workflow even before an external print/mail provider is integrated.

### Credit Report Pull

A credit report import for a client at a specific point in time.

A client can have many Credit Report Pulls over time. The system should compare pulls to detect deleted items, updated statuses, new negative items, score changes, new inquiries, bureau discrepancies, and progress report changes.

Credit Report Pull is the canonical term. Report comparison is required for the product, not an optional analytics layer.

### Work Item

A structured unit of staff work generated by the system or created manually.

A Work Item can be tied to lifecycle gates, missing documents, Dispute Cycles, Response Review, billing readiness, client messages, SLA breaches, or other operational events.

Generic tasks can still exist, but the core workflow should generate structured Work Items from system events.

### Service Engagement

A specific service relationship between the business and a Client.

A Client can have one or more Service Engagements. The initial Service Engagement is Credit Restoration. Future engagements may include credit coaching, business funding preparation, tradeline education, monitoring, or other services.

Dispute Cycles, billing, compliance gates, Work Items, and progress should attach to a Service Engagement rather than being overloaded onto the Client identity itself.

A Client may have multiple Service Engagements, but only one active engagement per service type. For example, a Client should not have two active Credit Restoration engagements unless one is closed or superseded.

### Operator Analytics

Internal analytics for business operations and staff workflow.

Operator Analytics includes throughput, SLA breaches, import success, response aging, staff workload, billing readiness, dispute cycle volume, and other operational health metrics.

### Client Outcome Analytics

Analytics describing client-visible outcomes and progress.

Client Outcome Analytics includes score movement, deletions, updates, verified outcomes, new negative items, progress by bureau, and client-visible milestones.

Keep Operator Analytics separate from Client Outcome Analytics so internal performance management does not get mixed with client-facing outcome claims.

### Score Projection

An estimate of possible score movement based on hypothetical or modeled changes.

Score Projections should not be shown to clients by default. Client-facing progress should prioritize verified historical changes and educational scenarios.

If Score Projections are used, they must be labeled as estimates, remain internal by default, include disclaimer text, and never be presented as guaranteed outcomes.

### Communication Channel Strategy

The product is web/email-first in the near term.

The client portal must be mobile-responsive and support notification preferences. SMS should be added later only after consent tracking, opt-out handling, message templates, and compliance logging are in place.

Native mobile apps should be deferred until the portal workflow is strong.

### Affiliate and Referral Tracking

Affiliate and referral tracking is deferred from the core near-term product scope.

The core workflow priorities are compliance gates, secure documents, portal collaboration, deterministic dispute policy, Credit Report Pull comparison, and analytics. Affiliate and referral tracking should be reconsidered after the core operating workflow is reliable.

### Business Branding

Basic business branding is in near-term scope.

The system should support company name, address, phone, email, logo, and portal accent colors for letters, reports, and the client portal.

Full white-label SaaS features are deferred, including custom domains, multi-tenant branding, reseller accounts, and white-label administration controls.

### Payment Collection

Invoice tracking, Services Rendered records, payment status, and payment audit logs are in near-term scope. Invoices are composed of lines (deletion, credit audit, reinsertion credit, legacy).

Collection is a staff action per invoice and is never automatic. It is governed by ADR 0007 and stays behind the Compliance Gate, Services Rendered and per-charge rules. `payments_enabled` stays off until legal review.

**Bank Authorization**: a client's signed, versioned authorization to debit one account for one engagement. It is superseded or revoked, never edited.

**Payment Attempt**: one try to collect an invoice, with a method and a status. At most one is in flight per invoice.

**Notice Hold**: the days between the invoice notice and the earliest collection. The default and the minimum are 10.

**Demand Draft**: a remotely created check printed by staff from an audited print window that stays open for 15 minutes.

**Return**: a payment the bank sent back, classified as retryable or not.

### Credit Report Connector

A way credit reports enter the system. Today the only one is file upload. Every import goes through `importCreditReport` and records the connector and, when known, the source provider. It is governed by ADR 0008.

### Mail Dispatch Connector

A way finished Dispute Packets leave the system for physical delivery. `manual_pdf` is the default connector and generates a print-ready merged PDF for staff to print and mail. Future connectors (such as Lob, PostGrid, DocuPost, or LetterStream) implement the same dispatch interface and write delivery tracking back to Submission Tracking. Governed by ADR 0009.

### Dispute Packet

A print-ready PDF merging a rendered dispute letter with its required enclosures (accepted government ID, accepted proof of address, and any claim-specific Evidence Packet attachments), formatted for window envelopes and downloadable per dispute or per round. Governed by ADR 0009.

### Portal Invite

A single-use, expiring staff-issued invitation link tied to one Client record. Accepting a Portal Invite creates the client's User login, links `clients.userId` atomically, and lands the client in the Client Collaboration Workspace without allowing open public self-registration. Governed by ADR 0010.

### Item Correction

A staff fix to one field of a parsed item, stored beside the parsed value with who made it, when and why. The parsed value never changes. Reverting a correction restores the parsed value as the Effective Value.

### Effective Value

The parsed value with any live Item Correction applied. Staff, letters and the dispute wizard see Effective Values. Billing does not: see Reinsertion Credit.

### Manual Item

A negative item staff added because the parser missed it.

### Not Disputing

A staff decision, with a reason, to leave an item out of disputes. A Not Disputing item cannot be added to the Next-Round List.

### Next-Round List

The items and bureaus chosen for the coming round, held on the engagement's draft Dispute Cycle. An engagement has at most one draft Dispute Cycle.

### Credit Report Parsing

Credit report parsing is deterministic-first with AI assistance.

For supported provider formats, deterministic parsers are the source of truth. AI may assist with unknown formats, dirty inputs, confidence scoring, and anomaly detection.

Extracted facts must be reviewable and auditable before they drive dispute strategy, Evidence Packets, Client Outcome Analytics, or client-facing reports.

### Report Release Approval

Staff approval required before a generated report is made visible to a client.

Audit reports, progress reports, and credit analysis reports require Report Release Approval when they contain recommendations, outcomes, deleted-item claims, score movement, or other client-facing conclusions.

Internal draft reports may be generated automatically, but client-facing reports must be approved before release.

### Deletion

An outcome where a disputed item is no longer reporting on a bureau.

### Update

An outcome where a disputed item remains reporting but one or more fields changed.

### Verified

An outcome where a bureau, furnisher, collector, or creditor confirms the disputed information.

### Improvement

A broader client-facing outcome that may include Deletions, Updates, score increases, reduced balances, resolved tasks, or other verified progress.

Do not merge Deletion, Update, Verified, and Improvement into one generic success metric.

### Closed

A neutral lifecycle state meaning the Service Engagement is no longer active.

Closed does not imply successful completion. Closure reasons carry the meaning and may include completed, cancelled by client, nonresponsive, nonpayment, out of scope, referred out, duplicate, or administratively closed.

### Deletion Charge

A billable record of one tradeline's Deletion from one bureau, backed by proof (a newer approved report without the item, or an uploaded bureau letter) and staff verification. One account deleted from two bureaus is two Deletion Charges.

### Fee Schedule

The firm's versioned standard price list by item type, plus the credit audit price. Never edited once active; at most one is active.

### Client Fee Terms

A client's prices for one Service Engagement, copied from the active Fee Schedule, adjustable by staff while draft and frozen when the agreement is signed.

### Round Invoice

The invoice for one dispute round, with one line per verified Deletion Charge. Staff review it as a draft; issuing it is the approval of its deletion claims. A Deletion Charge verified after its round's invoice was already issued rides the next dispute round's invoice when one is drafted, or staff may manually draft a late-removals invoice to bill verified deletions from already-issued rounds when no later round will follow. Late-removals invoices are never auto-drafted and follow the same draft, issue, credit, void, refund, and reinsertion rules.

### Reinsertion Credit

A negative invoice line, or a refund, that reverses a Deletion Charge when the item reappears on the same bureau within 6 calendar months of the invoice's issue date.

Deletion matching and billing proof always use original values, never Effective Values.

## Implementation Direction

### First Milestone

Build the Compliance Gate and Service Engagement foundation first.

This milestone should align lifecycle and Service Engagement concepts, enforce Ready for First Work, block billable service before allowed conditions, and make compliance blockers visible in the admin dashboard and Client Collaboration Workspace.

This foundation unlocks safe billing, portal progress, Dispute Cycles, Work Items, and analytics.

### Schema Evolution Approach

Adapt the current schema incrementally instead of redesigning it from scratch.

The existing schema already contains useful foundations for clients, agreements, disclosure acknowledgments, invoices, payment audit logs, tasks, disputes, credit reports, and portal records.

Add missing domain glue first, especially Service Engagements, Compliance Gate checks, and structured Services Rendered events. Migrate existing concepts toward the canonical model over time.

The first schema addition should include a minimal `service_engagements` table with client, service type, status, lifecycle stage, opened date, closed date, closure reason, and timestamps. Agreements, invoices, Dispute Cycles, Work Items, and progress snapshots should attach to Service Engagements over time.

Existing client status and stage fields may remain temporarily for compatibility. The Service Engagement lifecycle stage is the new source of truth for service workflow progress. Over time, client status should describe only the person or account relationship, not the service lifecycle.

## Compliance Gate

The Compliance Gate is the required set of checks before a Service Engagement can reach Ready for First Work.

Required checks:

1. Client identity exists and is linked to the correct Service Engagement.
2. Service agreement is signed.
3. CROA disclosure statement is separately acknowledged.
4. Notice of cancellation is delivered.
5. Cancellation deadline is calculated and not expired incorrectly.
6. Cancellation window is completed before external service execution, billing, or charging begins.
7. Required identity document is uploaded.
8. Required proof of address is uploaded.
9. Credit report access or import consent is captured.
10. Fee terms are disclosed.
11. No upfront payment has been collected.
12. Staff has marked onboarding review complete.

During the Cancellation Window, specialists may perform administrative onboarding, prepare internal dispute strategy, and draft dispute letters.

During the Cancellation Window, specialists must not contact bureaus, furnishers, collectors, or creditors; submit or mail disputes; mark Services Rendered; create payable invoices; or charge the Client.
