# Client Management Roadmap

Date: 2026-11-27
Status: Agreed in brainstorming; each phase gets its own spec, plan and release.

## Why phased

The system collects real client money under CROA, the TSR and state credit-services
law. One large change cannot be reviewed or tested well, and a defect in one area would
block every other area. Each phase below ships on its own, passes `npm run validate`,
and is reviewed before the next phase starts.

## Phases

| # | Phase | Spec | Depends on |
|---|---|---|---|
| 0 | Capability-based route authorization | Short; no separate spec | none |
| 1 | Per-deletion billing | `2026-11-27-per-deletion-billing-design.md` | 0 |
| 2 | Bank account payments (demand draft + ACH) | To be written | 1 |
| 3 | Client workspace | `2026-11-27-client-workspace-design.md` | 0 |
| 4 | Import and dispute experience | `2026-11-27-import-and-disputes-design.md` | 1, 3 |

### Phase 0: capability-based route authorization

Seven workspace API routes authorize by hand instead of using `requireCapability`. Most read
the role from the session cookie cache, and none enforce the MFA rule `requireCapability`
applies:

- `src/app/api/workspace/agreements/route.ts`
- `src/app/api/workspace/agreements/[id]/route.ts`
- `src/app/api/workspace/messages/route.ts`
- `src/app/api/workspace/messages/attachments/route.ts`
- `src/app/api/workspace/tasks/route.ts` (reads the role from the database with `can()`,
  but skips the MFA check)
- `src/app/api/workspace/disputes/methodologies/route.ts`
- `src/app/api/workspace/settings/llm/test/route.ts` (super-admin only; keep that rule)

`disputes/drafts/generate/route.ts` re-exports `generate-letter`, which already uses
`requireCapability`, so it needs no change.

Each moves to `requireCapability` with the matching capability, and each gets a test that a
role without the capability is refused. Admins and super-admins keep the access they have
today, except where the MFA rule now applies. Staff gain access exactly where their
capabilities allow.

### Phase 1: per-deletion billing

Per-bureau deletion charges priced by item type, verified by staff against report or
bureau-letter proof, invoiced once per dispute round, with reinsertion credits. Also adds
Report Release Approval for audit reports, which bills the audit fee on the Credit Audit
Engagement. See the Phase 1 spec.

### Phase 2: bank account payments

One bank-account payment system with two ways to collect: demand draft (remotely created
check) and ACH debit through a processor. Both share bank-detail capture, authorization,
advance notice of variable amounts, returns handling and retry limits.

Decisions already made:

- Clients are sold online or in person, never by phone. The system still blocks demand
  drafts for any engagement whose sales channel is `telemarketing` (TSR 16 CFR 310.4(a)(9)).
- The firm's bank accepts demand drafts.
- A draft or debit may only be taken against an invoice that passes `decideInvoicePayable`.
- Bank account numbers are encrypted with the existing field encryption, masked in every
  view, decryptable only under a dedicated capability, and never logged.
- Routing numbers are validated with the ABA checksum.
- Authorization wording and state-law requirements get legal review before release.

ADR 0002 deferred live payment collection until the billing gates existed. Phase 2 must add
an ADR recording that the gates are now enforced and collection is allowed behind them.

### Phase 3: client workspace

- Sticky client sidebar: contact, stage, assigned staff, current scores, balance due.
- Stage stepper backed by one source of truth: the Service Engagement's lifecycle stage.
  `clients.stage` becomes derived or removed.
- Progress checklist and required-documents checklist on Overview (the Compliance Gate
  checks move out of the Billing tab into Overview; Billing links to them).
- Documents tab: staff view and upload, request a document from the client. The legacy
  `client_documents` / `client_cases` storage is merged into `client_identity_documents`.
- Automated reminders: unsigned agreement, missing required document, re-import due (35 days after a round is sent, or when every response is in).
- Scores: manual score entry (`source = 'manual_entry'`), source shown per history row,
  dispute events overlaid on the score chart.
- Messages and a latest-communications feed on the client page.
- The client page loads each tab's data on the server instead of one client-side hook, and
  uses one shared accessible dialog component.

### Phase 4: import and dispute experience

- Item corrections (scaled down; no full report editor): fix fields on an item, add a
  missing item, mark an item "not disputing" with a reason. Corrections are stored on top
  of the parsed values, never overwriting them, with who and when.
- Side-by-side bureau comparison with expandable rows.
- Start a dispute and draft a letter from a report row.
- A credit-report connector interface; today's file upload becomes the first connector.
  No API connector is built until a credit-data API is available.
- Large files are split only where this phase touches them (for example
  `src/lib/ai-letter-generator.ts`).

## Cross-phase rules

- Deletion matching and billing proof always read the bureau's original parsed values.
  Phase 4 corrections are shown alongside, and a correction to a field used for matching
  is recorded on the deletion charge's evidence.
- Status-like columns that drive behaviour become Postgres enums when a phase first
  depends on them. Phase 1 converts the ones billing needs.
- Migrations are generated and tested locally. Applying them to production is the owner's
  decision and is never done by an agent.

## Deferred

- Nonce-based Content Security Policy (would affect analytics and Cal.com embeds).
- Test-suite speed (jsdom environment created once per file).
- Standalone refactors of large files not touched by a phase.
