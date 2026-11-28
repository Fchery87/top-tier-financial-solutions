# Import and Dispute Experience Design (Phase 4)

Date: 2026-11-27
Status: Approved in brainstorming
Roadmap: `2026-11-27-client-management-roadmap.md`
Depends on: Phase 1 (deletion charges read original values), Phase 3 (route-per-tab layout)

## Problem

The Reports tab (`src/components/workspace/client-detail/ReportsTab.tsx`) shows a flat
accounts table. Bureaus are not side by side, rows do not expand, and the cross-bureau
findings, item timeline and dispute history the server already computes
(`src/lib/cross-bureau-findings.ts`, `src/lib/item-timeline.ts`, `src/lib/letter-findings.ts`)
never reach this view. Staff cannot correct an item the parser misread, add an item it
missed, or mark an item as not being disputed. Starting a dispute means leaving the report
for the dispute wizard (`src/app/workspace/disputes/wizard/page.tsx`), which cannot open
with items preselected. Report import is hard-wired to file upload
(`src/app/api/workspace/credit-reports/upload/route.ts`), with no seam for a future
credit-data API.

## Decisions made with the owner

| Question | Decision |
|---|---|
| Report view | One row per account with a column per bureau (approach A) |
| Report editing | Scaled-down item corrections only: fix fields, add a missing item, mark not disputing. No editing of personal information, payment history grids or free-form report content |
| Originals | Corrections are stored on top of parsed values; the parsed values never change |
| "Dispute this" | Adds the item to the client's next-round list; letters are generated for the whole round through the existing wizard |
| Connector | Define the interface now; file upload becomes the first connector; no API connector until a provider exists |

## Scope

In scope: side-by-side bureau view with expandable rows, item corrections, manual items,
not-disputing dispositions, the next-round list and tray, wizard prefill, the connector
interface and registry.

Out of scope: re-import reminders (Phase 3), any real credit-data API connector, storing
client monitoring-service credentials, splitting files not touched by this phase.

## Side-by-side bureau view

### Data

`loadBureauGrid(clientId, reportId)` in `src/lib/report-view/bureau-grid.ts`:

1. Loads the report's `credit_accounts` rows (one per bureau, ADR 0005) and its
   `negative_items`.
2. Applies corrections (below) to produce effective values.
3. Groups rows into accounts with `groupAcrossBureaus` from `src/lib/tradeline-matching.ts`.
   Rows the grouping drops (ambiguous, or only on one bureau) become single-bureau accounts,
   so nothing disappears from the view.
4. Attaches, per account: Cross-Bureau Mismatches (`findCrossBureauMismatches`), Item
   Timeline findings across the engagement's pulls (`findTimelineFindings`), negative items,
   disputes and outcomes by round, Phase 1 deletion charges, corrections, and whether the
   account is in the next-round list.

```ts
interface BureauGridAccount {
  key: string;
  creditorName: string;             // effective
  bureaus: Partial<Record<SpecificBureau, BureauCell>>;
  mismatchFields: string[];         // fields that differ across bureaus
  negativeItems: Array<{ id: string; itemType: NegativeItemType; bureaus: SpecificBureau[]; disposition: 'disputable' | 'not_disputing'; source: 'parsed' | 'manual' }>;
  findings: Array<{ kind: string; tier: 'objective' | 'interpretive'; bureau: SpecificBureau | null; text: string }>;
  disputes: Array<{ id: string; bureau: string; round: number; status: string; outcome: string | null }>;
  corrections: Array<{ field: string; original: string | null; corrected: string | null; by: string; at: string; reason: string }>;
  inNextRound: Array<{ negativeItemId: string; bureaus: SpecificBureau[] }>;
}
interface BureauCell {
  rowId: string; accountNumberMasked: string | null; status: string | null; balanceCents: number | null;
  dateOpened: string | null; dateOfFirstDelinquency: string | null; pastDueCents: number | null;
  paymentHistory: Record<string, string> | null; corrected: string[];
}
```

### Screen

- Header summary: negatives per bureau, disputed, deleted, in the next round.
- Report picker. "Compare with previous" shows the existing comparison (new, removed,
  changed) as row badges.
- Filters: Negatives, Bureau differences, Disputed, Not disputing, In next round. Creditor
  search.
- Each row: creditor, item type badges, and three bureau cells (status, balance, date
  opened, masked account number). A cell that differs from another bureau is highlighted
  and labelled "differs" (not colour alone). A corrected value shows a "corrected" marker.
- Expanded row: payment history per bureau side by side; findings (Objective first, then
  Interpretive with "needs approval in Held Findings"); disputes and outcomes by round;
  item timeline; corrections with originals; actions "Dispute this", "Correct", "Not
  disputing".
- Below `md`, bureau cells stack inside each row, with a bureau label on each.
- Rows render 60 at a time with a "Show 60 more" button, so large reports stay
  responsive without adding a virtualisation dependency. Filters and search apply to all
  rows before paging.

## Item corrections

### `item_corrections`

| Column | Notes |
|---|---|
| `id` | |
| `client_id`, `credit_report_id` | |
| `target_kind` | `credit_account` \| `negative_item` |
| `target_id` | |
| `field` | `creditor_name`, `original_creditor`, `account_number`, `item_type`, `balance`, `date_opened`, `date_of_first_delinquency`, `on_transunion`, `on_experian`, `on_equifax` |
| `original_value`, `corrected_value` | text; the original is the parsed value at the time of the first correction |
| `reason` | required |
| `created_by_id`, `created_at` | |
| `superseded_at` | set when a later correction of the same field replaces this one |

There is at most one live correction per (`target_kind`, `target_id`, `field`). Changing a
correction supersedes the old row instead of editing it, so the history stays. Reverting
means a correction whose `corrected_value` equals the original, and the view treats that
as no correction.

Pure `applyCorrections(row, corrections)` in `src/lib/report-view/corrections.ts` returns
the effective row and the list of corrected fields. Field values are validated per field:
dates as ISO dates, balances as non-negative cents, item type against `negative_item_type`,
bureau flags as booleans.

### Who reads what

| Reader | Values |
|---|---|
| Bureau grid, letter generation (`letter-findings.ts`, `ai-letter-generator.ts` inputs), dispute wizard | Effective (corrected) |
| Deletion matching, reinsertion check, billing proof (Phase 1) | Original parsed values |
| Deletion charge evidence | Records any live correction to a matching field (`account_number`, `creditor_name`, `original_creditor`, `date_opened`) in `match_signals.corrections`, and the evidence dialog shows it |

Letter generation gets effective values through one function, `loadEffectiveNegativeItems`,
so no letter path reads raw rows directly. Only the letter input loader in
`ai-letter-generator.ts` changes; splitting that file is not required by this phase.

### Manual items

`negative_items` gains `source` (`parsed` | `manual`, default `parsed`), `created_by_id`
and `manual_reason`. A manual item belongs to the report it was missing from and needs
creditor, item type, at least one bureau, and a reason. Phase 1 detection treats a manual
item like any other, but its baseline is the manual item's own values, so a charge for it
is always `needs_review`.

### Not disputing

`negative_items` gains `disposition` (`disputable` | `not_disputing`, default
`disputable`), `disposition_reason`, `disposition_by_id` and `disposition_at`. Not-disputing
items leave auto-select and triage suggestions and cannot be added to a round. Setting the
disposition back to `disputable` clears the reason.

All three actions need `disputes:write` and write `admin_activity_log` rows through
`recordAdminActivity`.

## Next-round list

### Storage

The client's draft `dispute_cycles` row for the engagement holds the list in
`item_selection`. Selection entries are validated with zod:

```ts
{ negativeItemId: string; bureaus: SpecificBureau[]; reasonCode: string; reasonText: string; evidenceDocumentIds: string[]; addedById: string; addedAt: string }
```

`evaluateDisputeCycleDraft` (`src/lib/dispute-cycle-workflow.ts`) gains the rules below.
At most one draft cycle per engagement (partial unique index on `service_engagement_id`
where `status = 'draft'`).

### Rules (pure, `src/lib/next-round.ts`)

`decideAddToRound({ item, bureaus, existingSelection, openDisputes })` refuses:
- `NOT_DISPUTABLE`: the item is `not_disputing`.
- `NO_BUREAUS`: no bureau selected, or a selected bureau does not report the item.
- `ALREADY_IN_ROUND`: the item and bureau are already in the list.
- `OPEN_DISPUTE`: the item has a dispute on that bureau with status `draft`, `ready`,
  `sent` or `in_progress`.

Otherwise it adds the entry. Bureaus that are refused are reported individually, so adding
three bureaus where one is open adds the other two.

### "Dispute this" panel

Opened from a row. Bureaus are pre-ticked where the item appears and no open dispute
exists. The reason is suggested by the existing deterministic dispute policy for the item
(the same call the wizard's triage uses), editable from the wizard's reason list.
Supporting documents can be picked from the client's accepted documents (Phase 3).
"Add to round" calls `POST /api/workspace/clients/[id]/next-round`. "Remove" calls `DELETE`.

### Tray

A sticky bar at the bottom of the Reports and Disputes tabs when the list is not empty:
"Round N · X items · Y letters", where the letter count is the number of distinct bureaus.
"Review and generate letters" opens the wizard at
`/workspace/disputes/wizard?client=<id>&cycle=<cycleId>`.

### Wizard prefill

`useWizardInitialLoad` reads `client` and `cycle`. With both, it selects the client, loads
the cycle, preselects its items and bureaus with their reasons and evidence, and starts on
the configure step. Every existing validation and policy gate still runs. When letters are
generated from the cycle, the cycle moves from `draft` to `ready` (the status
`operator-analytics` already counts, followed by `sent` when the letters are mailed), so
the next "Dispute this" starts a new draft for the following round. Nothing writes
`dispute_cycles.status` today except the draft insert, so this phase adds the
`draft → ready → sent` updates.

## Connector interface

`src/lib/credit-report-connectors/`:

```ts
export interface CreditReportFile {
  buffer: Buffer;
  fileName: string;
  fileType: 'pdf' | 'html' | 'txt';
  bureau: 'transunion' | 'experian' | 'equifax' | 'combined' | null;
  reportDate: Date | null;
  sourceProvider: string | null;   // e.g. 'identityiq', from detect-source, or the API name
}

export interface CreditReportConnector {
  id: string;                      // 'file_upload'
  label: string;
  capabilities: { upload: boolean; pull: boolean };
  ingestUpload?(input: { file: File; bureau: string | null; reportDate: string | null }): Promise<CreditReportFile>;
  pull?(input: { clientId: string; engagementId: string | null }): Promise<CreditReportFile>;
}
```

- `registry.ts` exports `getConnector(id)` and `listConnectors()`. It registers
  `fileUploadConnector` only.
- `file-upload.ts` moves the validation and type detection that the upload route does
  today into `ingestUpload`, with no change in behaviour.
- `importCreditReport({ clientId, engagementId, connectorId, file })` stores the file in
  R2, inserts `credit_reports`, and starts analysis exactly as the route does now. The
  upload route becomes a thin call to it.
- `credit_reports` gains `connector_id` (default `file_upload`) and `source_provider`.
- `pull` is part of the interface but unimplemented. ADR 0007 records the interface and
  states that credential storage for a future connector needs its own decision, using the
  existing field encryption and a dedicated capability.

## Error handling

- Corrections, dispositions and round changes return typed `rejected` results with codes
  above; routes map them to 400 or 409. Nothing throws for an expected refusal.
- `loadBureauGrid` tolerates missing fields: a missing value renders as "Not reported", and
  an account the grouping cannot place stays a single-bureau row.
- The wizard prefill shows "This round list was already used" when the cycle is no longer
  `draft`, and opens the wizard normally.

## Testing

- Pure: `applyCorrections` (each field type, supersede, revert), the grid builder
  (grouping, single-bureau fallback, mismatch fields, corrected markers), `decideAddToRound`
  (each refusal, partial bureaus), selection schema, connector registry.
- A test proving Phase 1 matching ignores corrections: a corrected account number does not
  change `classifyDeletion` input, and the correction appears in `match_signals`.
- Route tests: capabilities, validation, code-to-status mapping.
- Component tests: row expand, "differs" labels, Dispute-this panel defaults, tray counts,
  wizard prefill from a cycle.
- Upload route regression: the existing upload tests pass unchanged through the connector.
- Browser check at 375px and desktop.

## New ADR and glossary

- ADR 0007, "Credit report connectors".
- `CONTEXT.md`: Item Correction, Effective Value, Manual Item, Not Disputing, Next-Round
  List, Credit Report Connector.
