# Phase 4: Import and Dispute Experience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the flat Reports tab with a side-by-side bureau grid with expandable rows, let staff correct parsed items, add missing items and mark items "not disputing", build a next-round list from report rows that opens the dispute wizard prefilled, and put report import behind a connector interface.

**Architecture:** Corrections live in a new `item_corrections` table on top of parsed values. A pure `applyCorrections` turns a parsed row into its effective row. The grid, letters and wizard read effective values through two loaders (`loadBureauGrid`, `loadEffectiveNegativeItems`). Phase 1 deletion matching keeps reading original rows and only records corrections as evidence. The next-round list is the engagement's single draft `dispute_cycles` row, changed only through the pure `decideAddToRound`. Import goes through `importCreditReport` and a connector registry whose only entry is file upload.

**Tech Stack:** Next.js 16 App Router, Drizzle ORM 0.45, zod 4, Vitest + Testing Library, Cloudflare R2.

**Spec:** `docs/superpowers/specs/2026-11-27-import-and-disputes-design.md` (read it in full before starting).

## Global Constraints

- Branch: `feat/import-and-disputes`, created from `main` after Phase 1 and Phase 3 merge. This plan uses Phase 1's `negativeItemTypeEnum` / `NegativeItemType`, `deletion_charges.match_signals`, `planDetection` and `scripts/enum-precheck.ts` (renamed in Phase 3 Task 1), and Phase 3's route-per-tab layout, `Dialog`, cached loaders and `client_identity_documents.review_status`.
- Capabilities: viewing needs `disputes:read`; corrections, manual items, dispositions, the next-round list and imports need `disputes:write`. Every write records an `admin_activity_log` row with `recordAdminActivity(tx, { actorUserId, action, subjectType, subjectId, metadata })` in the same transaction.
- Original parsed values in `credit_accounts` and `negative_items` are never updated by a correction. The only writes to those rows in this phase are the new `disposition_*` columns and inserting manual items.
- Readers: bureau grid, letter generation, wizard, auto-select and triage read effective values; deletion matching, reinsertion checks and billing proof read originals.
- Allowed correction fields, exactly: `creditor_name`, `original_creditor`, `account_number`, `item_type`, `balance`, `date_opened`, `date_of_first_delinquency`, `on_transunion`, `on_experian`, `on_equifax`. Every correction needs a reason (1 to 500 characters).
- Refusal codes, exactly: `NOT_DISPUTABLE`, `NO_BUREAUS`, `ALREADY_IN_ROUND`, `OPEN_DISPUTE` (round list); `FIELD_NOT_ALLOWED`, `INVALID_VALUE`, `REASON_REQUIRED`, `NO_CHANGE` (corrections). Validation codes map to 400; state conflicts (`ALREADY_IN_ROUND`, `OPEN_DISPUTE`, `NOT_DISPUTABLE`, cycle not draft) map to 409. Expected refusals return typed results and never throw.
- Grid rows render 60 at a time with "Show 60 more"; filters and search apply before paging. No new dependencies.
- UI: Tailwind utility classes, existing `src/components/ui` primitives and Phase 3 `Dialog`; 16px gutter at 375px; no horizontal page scroll; differences and corrections are labelled in text, not colour alone.
- Migrations: generate with `npm run db:generate`, hand-edit where told, apply locally only. Never touch production.
- Run touched tests after each code step; `npm run typecheck && npm run lint` before each commit; `npm run validate` at the end of Tasks 4, 8 and 12.
- Conventional Commits, each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## File map

| File | Responsibility |
|---|---|
| `src/lib/report-view/correction-fields.ts` | Field list, per-field validation, column mapping |
| `src/lib/report-view/corrections.ts` | Pure `applyCorrections`, `liveCorrections` |
| `src/lib/report-view/corrections-store.ts` | Save corrections, manual items, dispositions |
| `src/lib/report-view/effective-items.ts` | `loadEffectiveNegativeItems` (single letter path) |
| `src/lib/report-view/bureau-grid.ts` | Pure `buildBureauGrid` and loader `loadBureauGrid` |
| `src/lib/next-round.ts` | Selection schema, pure `decideAddToRound`, `removeFromRound`, `trayCounts` |
| `src/lib/next-round-store.ts` | Load/create the draft cycle, add, remove, cycle status moves |
| `src/lib/credit-report-connectors/{types,file-upload,registry,import}.ts` | Connector interface, first connector, `importCreditReport` |
| `src/components/workspace/client-detail/report-grid/*` | Grid, row, cells, expanded panel, filters |
| `src/components/workspace/client-detail/CorrectionDialog.tsx`, `ManualItemDialog.tsx`, `NotDisputingDialog.tsx`, `DisputeThisPanel.tsx`, `NextRoundTray.tsx` | Row actions and tray |

---

### Task 1: Schema

**Files:**
- Modify: `db/schema.ts`
- Modify: `scripts/enum-precheck.ts`
- Create: `drizzle/<next>_item_corrections_and_round_list.sql`

**Interfaces:**
- Produces (all exported from `db/schema.ts`):
  - `correctionTargetKindEnum` (`credit_account`, `negative_item`), `correctionFieldEnum` (the ten fields), `itemCorrections` table, type `ItemCorrection`
  - `negativeItemSourceEnum` (`parsed`, `manual`), `negativeItemDispositionEnum` (`disputable`, `not_disputing`)
  - `negativeItems.source`, `.createdById`, `.manualReason`, `.disposition`, `.dispositionReason`, `.dispositionById`, `.dispositionAt`
  - `disputeCycleStatusEnum` (`draft`, `ready`, `sent`, `closed`) on `disputeCycles.status`; partial unique index `dispute_cycles_one_draft_per_engagement`
  - `disputes.disputeCycleId`
  - `creditReports.connectorId` (default `'file_upload'`), `creditReports.sourceProvider`

- [ ] **Step 1: Add the tables and columns**

```ts
export const correctionTargetKindEnum = pgEnum('correction_target_kind', ['credit_account', 'negative_item']);
export const correctionFieldEnum = pgEnum('correction_field', [
  'creditor_name', 'original_creditor', 'account_number', 'item_type', 'balance',
  'date_opened', 'date_of_first_delinquency', 'on_transunion', 'on_experian', 'on_equifax',
]);
export type CorrectionField = (typeof correctionFieldEnum.enumValues)[number];

export const itemCorrections = pgTable('item_corrections', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  creditReportId: text('credit_report_id').notNull().references(() => creditReports.id, { onDelete: 'cascade' }),
  targetKind: correctionTargetKindEnum('target_kind').notNull(),
  targetId: text('target_id').notNull(),
  field: correctionFieldEnum('field').notNull(),
  originalValue: text('original_value'),
  correctedValue: text('corrected_value'),
  reason: text('reason').notNull(),
  createdById: text('created_by_id').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  supersededAt: timestamp('superseded_at'),
}, (table) => [
  index('item_corrections_report_idx').on(table.creditReportId),
  index('item_corrections_target_idx').on(table.targetKind, table.targetId),
  uniqueIndex('item_corrections_one_live').on(table.targetKind, table.targetId, table.field).where(sql`${table.supersededAt} is null`),
]);
export type ItemCorrection = typeof itemCorrections.$inferSelect;

export const negativeItemSourceEnum = pgEnum('negative_item_source', ['parsed', 'manual']);
export const negativeItemDispositionEnum = pgEnum('negative_item_disposition', ['disputable', 'not_disputing']);
// negativeItems additions:
source: negativeItemSourceEnum('source').default('parsed').notNull(),
createdById: text('created_by_id').references(() => user.id, { onDelete: 'set null' }),
manualReason: text('manual_reason'),
disposition: negativeItemDispositionEnum('disposition').default('disputable').notNull(),
dispositionReason: text('disposition_reason'),
dispositionById: text('disposition_by_id').references(() => user.id, { onDelete: 'set null' }),
dispositionAt: timestamp('disposition_at'),

export const disputeCycleStatusEnum = pgEnum('dispute_cycle_status', ['draft', 'ready', 'sent', 'closed']);
// disputeCycles:
status: disputeCycleStatusEnum('status').default('draft').notNull(),
// disputeCycles indexes, add:
uniqueIndex('dispute_cycles_one_draft_per_engagement').on(table.serviceEngagementId).where(sql`${table.status} = 'draft'`),

// disputes addition:
disputeCycleId: text('dispute_cycle_id').references(() => disputeCycles.id, { onDelete: 'set null' }),

// creditReports additions:
connectorId: text('connector_id').default('file_upload').notNull(),
sourceProvider: text('source_provider'),
```

Before converting `dispute_cycles.status`, run `rg -n "status: '" src/app/api/workspace/dispute-cycles src/app/api/workspace/operator-analytics src/app/api/portal/progress-snapshot` and list every status string the code writes or reads. If anything outside the four values appears, stop and ask the owner how to map it.

- [ ] **Step 2: Precheck**

Add to `scripts/enum-precheck.ts`:
- `{ table: 'dispute_cycles', column: 'status', allowed: ['draft', 'ready', 'sent', 'closed'] }`
- A query printing engagements with more than one `draft` cycle (`SELECT service_engagement_id, count(*) FROM dispute_cycles WHERE status = 'draft' GROUP BY 1 HAVING count(*) > 1`). Any row makes the script exit 1, because the partial unique index would fail to build.

- [ ] **Step 3: Generate and guard the migration**

Run: `npm run db:generate`

At the top of the generated SQL, add the guard (same pattern as Phase 1 Task 1 Step 7):

```sql
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "dispute_cycles" WHERE "status" NOT IN ('draft', 'ready', 'sent', 'closed')) THEN
    RAISE EXCEPTION 'dispute_cycles.status has values outside dispute_cycle_status; run scripts/enum-precheck.ts';
  END IF;
  IF EXISTS (SELECT 1 FROM "dispute_cycles" WHERE "status" = 'draft' AND "service_engagement_id" IS NOT NULL GROUP BY "service_engagement_id" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'An engagement has more than one draft dispute cycle; run scripts/enum-precheck.ts';
  END IF;
END $$;
--> statement-breakpoint
```

Make sure the status conversion drops the default, casts with `USING "status"::"public"."dispute_cycle_status"`, then restores the default.

- [ ] **Step 4: Apply locally, check types, commit**

Run: `npx tsx scripts/enum-precheck.ts` (local database), `npm run db:migrate`, `npm run typecheck`.
Expected: precheck passes, the migration applies, and typecheck passes. If typecheck fails where code writes a plain string to `disputeCycles.status`, narrow the type with `as const` or the enum type.

```bash
git add db/schema.ts drizzle scripts/enum-precheck.ts
git commit -m "feat(reports): add item corrections, item dispositions, round list and connector columns"
```

---

### Task 2: `applyCorrections`

**Files:**
- Create: `src/lib/report-view/correction-fields.ts`, `src/lib/report-view/corrections.ts`
- Create: `src/lib/report-view/__tests__/corrections.test.ts`

**Interfaces:**
- Produces:

```ts
// correction-fields.ts
export const CORRECTION_FIELDS: readonly CorrectionField[];
export const MATCHING_FIELDS: readonly CorrectionField[]; // account_number, creditor_name, original_creditor, date_opened
export function fieldsFor(kind: 'credit_account' | 'negative_item'): readonly CorrectionField[];
export function validateCorrectionValue(field: CorrectionField, raw: string | null): { ok: true; value: string | null } | { ok: false; code: 'INVALID_VALUE'; error: string };
export function readField(kind, row, field): string | null;      // row value serialised as stored text
export function writeField<T>(kind, row: T, field, value: string | null): T; // returns a copy

// corrections.ts
export interface CorrectionRecord { field: CorrectionField; originalValue: string | null; correctedValue: string | null; reason: string; createdById: string | null; createdAt: Date; supersededAt: Date | null }
export function liveCorrections(records: CorrectionRecord[]): CorrectionRecord[];
export function applyCorrections<T>(kind: 'credit_account' | 'negative_item', row: T, records: CorrectionRecord[]): { row: T; corrected: CorrectionField[] };
```

Field-to-column mapping:

| Field | `credit_account` column | `negative_item` column | Value format |
|---|---|---|---|
| `creditor_name` | `creditorName` | `creditorName` | trimmed text, 1-120 chars |
| `original_creditor` | `originalCreditor` | `originalCreditor` | trimmed text, max 120, or null |
| `account_number` | `accountNumber` | (not allowed) | 4-30 chars of digits, `*`, `X`, `x`, `-` |
| `item_type` | (not allowed) | `itemType` | one of `negativeItemTypeEnum.enumValues` |
| `balance` | `balance` | `amount` | non-negative integer string |
| `date_opened` | `dateOpened` | (not allowed) | `YYYY-MM-DD` |
| `date_of_first_delinquency` | `dateOfFirstDelinquency` | `dateOfFirstDelinquency` | `YYYY-MM-DD` |
| `on_transunion`, `on_experian`, `on_equifax` | (not allowed) | `onTransunion`, `onExperian`, `onEquifax` | `true` / `false` |

Before writing the balance rule, check the unit the parsers store in `credit_accounts.balance` and `negative_items.amount` (`rg -n "balance:" src/lib/parsers | head`). Corrections use the column's own unit, and the grid converts with the same helper the current `ReportsTab` uses to display balances.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest';
import { applyCorrections, liveCorrections, type CorrectionRecord } from '@/lib/report-view/corrections';
import { fieldsFor, validateCorrectionValue } from '@/lib/report-view/correction-fields';

const record = (overrides: Partial<CorrectionRecord>): CorrectionRecord => ({
  field: 'creditor_name', originalValue: 'MIDLND FUND', correctedValue: 'Midland Funding', reason: 'Parser misread',
  createdById: 'u-1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null, ...overrides,
});

const account = { creditorName: 'MIDLND FUND', accountNumber: '****1234', balance: 1200, dateOpened: new Date('2020-03-01T00:00:00Z'), originalCreditor: null, dateOfFirstDelinquency: null };
const item = { creditorName: 'MIDLND FUND', itemType: 'collection', amount: 1200, onTransunion: true, onExperian: false, onEquifax: true, originalCreditor: null, dateOfFirstDelinquency: null };

describe('validateCorrectionValue', () => {
  it.each([
    ['date_opened', '2020-03-01', true], ['date_opened', '03/01/2020', false],
    ['balance', '0', true], ['balance', '-5', false], ['balance', '12.5', false],
    ['item_type', 'collection', true], ['item_type', 'made_up', false],
    ['on_experian', 'true', true], ['on_experian', 'yes', false],
    ['account_number', '****1234', true], ['account_number', '12', false],
    ['creditor_name', '  ', false], ['original_creditor', null, true],
  ] as const)('%s %s valid=%s', (field, value, valid) => {
    expect(validateCorrectionValue(field, value).ok).toBe(valid);
  });
});

describe('fieldsFor', () => {
  it('limits fields by target kind', () => {
    expect(fieldsFor('credit_account')).not.toContain('item_type');
    expect(fieldsFor('negative_item')).not.toContain('account_number');
    expect(fieldsFor('negative_item')).toContain('on_experian');
  });
});

describe('applyCorrections', () => {
  it('returns the row unchanged without corrections', () => {
    expect(applyCorrections('credit_account', account, [])).toEqual({ row: account, corrected: [] });
  });

  it('applies text, number, date and boolean corrections without mutating the input', () => {
    const result = applyCorrections('negative_item', item, [
      record({}),
      record({ field: 'amount' as never }), // ignored: not a correction field
      record({ field: 'balance', originalValue: '1200', correctedValue: '900' }),
      record({ field: 'on_experian', originalValue: 'false', correctedValue: 'true' }),
      record({ field: 'date_of_first_delinquency', originalValue: null, correctedValue: '2021-06-15' }),
    ]);
    expect(result.row).toMatchObject({ creditorName: 'Midland Funding', amount: 900, onExperian: true });
    expect((result.row as typeof item & { dateOfFirstDelinquency: Date }).dateOfFirstDelinquency.toISOString()).toBe('2021-06-15T00:00:00.000Z');
    expect(result.corrected.sort()).toEqual(['balance', 'creditor_name', 'date_of_first_delinquency', 'on_experian']);
    expect(item.creditorName).toBe('MIDLND FUND');
  });

  it('uses only the live correction when one was superseded', () => {
    const result = applyCorrections('credit_account', account, [
      record({ correctedValue: 'Midland', supersededAt: new Date('2026-12-02T00:00:00Z') }),
      record({ correctedValue: 'Midland Funding LLC', createdAt: new Date('2026-12-02T00:00:00Z') }),
    ]);
    expect(result.row.creditorName).toBe('Midland Funding LLC');
  });

  it('treats a revert to the original as no correction', () => {
    const result = applyCorrections('credit_account', account, [record({ correctedValue: 'MIDLND FUND' })]);
    expect(result.corrected).toEqual([]);
    expect(result.row.creditorName).toBe('MIDLND FUND');
  });

  it('ignores a field that does not belong to the target kind', () => {
    const result = applyCorrections('credit_account', account, [record({ field: 'item_type', originalValue: 'collection', correctedValue: 'charge_off' })]);
    expect(result.corrected).toEqual([]);
  });
});

describe('liveCorrections', () => {
  it('drops superseded rows', () => {
    expect(liveCorrections([record({ supersededAt: new Date() }), record({})])).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/lib/report-view/__tests__/corrections.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

`correction-fields.ts`:

```ts
import { negativeItemTypeEnum, type CorrectionField } from '@/db/schema';

type Kind = 'credit_account' | 'negative_item';
type Format = 'text' | 'optional_text' | 'account_number' | 'item_type' | 'cents' | 'date' | 'boolean';

const SPEC: Record<CorrectionField, { format: Format; columns: Partial<Record<Kind, string>> }> = {
  creditor_name: { format: 'text', columns: { credit_account: 'creditorName', negative_item: 'creditorName' } },
  original_creditor: { format: 'optional_text', columns: { credit_account: 'originalCreditor', negative_item: 'originalCreditor' } },
  account_number: { format: 'account_number', columns: { credit_account: 'accountNumber' } },
  item_type: { format: 'item_type', columns: { negative_item: 'itemType' } },
  balance: { format: 'cents', columns: { credit_account: 'balance', negative_item: 'amount' } },
  date_opened: { format: 'date', columns: { credit_account: 'dateOpened' } },
  date_of_first_delinquency: { format: 'date', columns: { credit_account: 'dateOfFirstDelinquency', negative_item: 'dateOfFirstDelinquency' } },
  on_transunion: { format: 'boolean', columns: { negative_item: 'onTransunion' } },
  on_experian: { format: 'boolean', columns: { negative_item: 'onExperian' } },
  on_equifax: { format: 'boolean', columns: { negative_item: 'onEquifax' } },
};

export const CORRECTION_FIELDS = Object.keys(SPEC) as CorrectionField[];
export const MATCHING_FIELDS: readonly CorrectionField[] = ['account_number', 'creditor_name', 'original_creditor', 'date_opened'];

export function fieldsFor(kind: Kind): readonly CorrectionField[] {
  return CORRECTION_FIELDS.filter((field) => SPEC[field].columns[kind]);
}

export function columnFor(kind: Kind, field: CorrectionField): string | null {
  return SPEC[field].columns[kind] ?? null;
}

const invalid = (error: string) => ({ ok: false as const, code: 'INVALID_VALUE' as const, error });

export function validateCorrectionValue(field: CorrectionField, raw: string | null) {
  const value = raw === null ? null : raw.trim();
  switch (SPEC[field].format) {
    case 'text':
      return value && value.length <= 120 ? { ok: true as const, value } : invalid('Enter a name up to 120 characters');
    case 'optional_text':
      if (!value) return { ok: true as const, value: null };
      return value.length <= 120 ? { ok: true as const, value } : invalid('Enter a name up to 120 characters');
    case 'account_number':
      return value && /^[0-9*Xx-]{4,30}$/.test(value) ? { ok: true as const, value } : invalid('Use 4 to 30 digits, with * or X for masked digits');
    case 'item_type':
      return value && (negativeItemTypeEnum.enumValues as readonly string[]).includes(value) ? { ok: true as const, value } : invalid('Choose an item type from the list');
    case 'cents':
      return value && /^\d+$/.test(value) ? { ok: true as const, value } : invalid('Enter a whole, non-negative amount');
    case 'date': {
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return invalid('Use the date format YYYY-MM-DD');
      const date = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? { ok: true as const, value } : invalid('That date does not exist');
    }
    case 'boolean':
      return value === 'true' || value === 'false' ? { ok: true as const, value } : invalid('Use true or false');
  }
}

export function readField(kind: Kind, row: Record<string, unknown>, field: CorrectionField): string | null {
  const column = columnFor(kind, field);
  if (!column) return null;
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

export function writeField<T>(kind: Kind, row: T, field: CorrectionField, value: string | null): T {
  const column = columnFor(kind, field);
  if (!column) return row;
  const format = SPEC[field].format;
  const typed = value === null ? null
    : format === 'cents' ? Number(value)
    : format === 'date' ? new Date(`${value}T00:00:00Z`)
    : format === 'boolean' ? value === 'true'
    : value;
  return { ...row, [column]: typed };
}
```

`corrections.ts`:

```ts
import type { CorrectionField } from '@/db/schema';
import { columnFor, readField, writeField } from '@/lib/report-view/correction-fields';

export interface CorrectionRecord { field: CorrectionField; originalValue: string | null; correctedValue: string | null; reason: string; createdById: string | null; createdAt: Date; supersededAt: Date | null }

export function liveCorrections(records: CorrectionRecord[]): CorrectionRecord[] {
  return records.filter((record) => record.supersededAt === null);
}

export function applyCorrections<T>(kind: 'credit_account' | 'negative_item', row: T, records: CorrectionRecord[]) {
  let effective = row;
  const corrected: CorrectionField[] = [];
  const newestFirst = liveCorrections(records).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const seen = new Set<CorrectionField>();
  for (const record of newestFirst) {
    if (seen.has(record.field) || !columnFor(kind, record.field)) continue;
    seen.add(record.field);
    if (record.correctedValue === readField(kind, row as Record<string, unknown>, record.field)) continue;
    effective = writeField(kind, effective, record.field, record.correctedValue);
    corrected.push(record.field);
  }
  return { row: effective, corrected };
}
```

The revert check compares with the row's current parsed value, which is the original. `seen` makes the newest live row win even if the unique index was bypassed in old data.

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/lib/report-view/__tests__/corrections.test.ts`
Expected: PASS.

```bash
git add src/lib/report-view
git commit -m "feat(reports): apply item corrections on top of parsed values"
```

---

### Task 3: Corrections, manual items and dispositions (store and routes)

**Files:**
- Create: `src/lib/report-view/corrections-store.ts`, `src/lib/report-view/correction-rules.ts`, `src/lib/report-view/__tests__/correction-rules.test.ts`
- Create: `src/app/api/workspace/clients/[id]/corrections/route.ts` (GET list for a report, POST save)
- Create: `src/app/api/workspace/clients/[id]/negative-items/route.ts` (POST manual item)
- Create: `src/app/api/workspace/clients/[id]/negative-items/[itemId]/disposition/route.ts` (POST)
- Create: `src/__tests__/api/admin/item-corrections.test.ts`

**Interfaces:**
- Consumes: `validateCorrectionValue`, `fieldsFor`, `readField` (Task 2).
- Produces:

```ts
// correction-rules.ts (pure)
export function decideCorrection(input: { kind; field; currentLive: { correctedValue: string | null } | null; originalValue: string | null; rawValue: string | null; reason: string }):
  | { ok: true; value: string | null; supersede: boolean }
  | { ok: false; code: 'FIELD_NOT_ALLOWED' | 'INVALID_VALUE' | 'REASON_REQUIRED' | 'NO_CHANGE'; error: string };
export const manualItemSchema: z.ZodType<{ creditReportId: string; creditorName: string; originalCreditor?: string | null; itemType: NegativeItemType; amount?: number | null; dateOfFirstDelinquency?: string | null; onTransunion: boolean; onExperian: boolean; onEquifax: boolean; creditAccountId?: string | null; reason: string }>;
export const dispositionSchema: z.ZodType<{ disposition: 'disputable' | 'not_disputing'; reason?: string | null }>;

// corrections-store.ts
export async function saveCorrection(input: { clientId; creditReportId; targetKind; targetId; field: string; value: string | null; reason: string; actorUserId; now }): Promise<{ result: 'saved'; id: string } | { result: 'rejected'; status: 400 | 404 | 409; code: string; error: string }>;
export async function addManualItem(input: ManualItemInput & { clientId; actorUserId; now }): Promise<{ result: 'created'; id: string } | { result: 'rejected'; status: 400 | 404; code: string; error: string }>;
export async function setDisposition(input: { clientId; negativeItemId; disposition; reason: string | null; actorUserId; now }): Promise<{ result: 'updated' } | { result: 'rejected'; status: 400 | 404 | 409; code: string; error: string }>;
export async function loadCorrections(creditReportId: string): Promise<ItemCorrection[]>;
```

- [ ] **Step 1: Write the failing rule tests**

```ts
import { describe, expect, it } from 'vitest';
import { decideCorrection, dispositionSchema, manualItemSchema } from '@/lib/report-view/correction-rules';

const base = { kind: 'credit_account' as const, field: 'creditor_name', currentLive: null, originalValue: 'MIDLND', rawValue: 'Midland Funding', reason: 'Parser misread' };

describe('decideCorrection', () => {
  it('accepts a first correction', () => {
    expect(decideCorrection(base)).toEqual({ ok: true, value: 'Midland Funding', supersede: false });
  });
  it('supersedes a live correction', () => {
    expect(decideCorrection({ ...base, currentLive: { correctedValue: 'Midland' } })).toEqual({ ok: true, value: 'Midland Funding', supersede: true });
  });
  it('allows reverting to the original while a correction is live', () => {
    expect(decideCorrection({ ...base, currentLive: { correctedValue: 'Midland' }, rawValue: 'MIDLND' })).toEqual({ ok: true, value: 'MIDLND', supersede: true });
  });
  it('refuses a change that changes nothing', () => {
    expect(decideCorrection({ ...base, rawValue: 'MIDLND' })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
    expect(decideCorrection({ ...base, currentLive: { correctedValue: 'Midland' }, rawValue: 'Midland' })).toMatchObject({ ok: false, code: 'NO_CHANGE' });
  });
  it('refuses unknown or wrong-kind fields, bad values and missing reasons', () => {
    expect(decideCorrection({ ...base, field: 'payment_history' })).toMatchObject({ ok: false, code: 'FIELD_NOT_ALLOWED' });
    expect(decideCorrection({ ...base, field: 'item_type', rawValue: 'collection' })).toMatchObject({ ok: false, code: 'FIELD_NOT_ALLOWED' });
    expect(decideCorrection({ ...base, field: 'date_opened', rawValue: 'March 2020' })).toMatchObject({ ok: false, code: 'INVALID_VALUE' });
    expect(decideCorrection({ ...base, reason: '  ' })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
  });
});

describe('manualItemSchema', () => {
  const valid = { creditReportId: 'r-1', creditorName: 'Portfolio Recovery', itemType: 'collection', onTransunion: false, onExperian: true, onEquifax: false, reason: 'Missing from parsed report, visible on page 7' };
  it('accepts a valid manual item', () => {
    expect(manualItemSchema.safeParse(valid).success).toBe(true);
  });
  it('needs at least one bureau and a reason', () => {
    expect(manualItemSchema.safeParse({ ...valid, onExperian: false }).success).toBe(false);
    expect(manualItemSchema.safeParse({ ...valid, reason: '' }).success).toBe(false);
  });
});

describe('dispositionSchema', () => {
  it('needs a reason for not disputing', () => {
    expect(dispositionSchema.safeParse({ disposition: 'not_disputing' }).success).toBe(false);
    expect(dispositionSchema.safeParse({ disposition: 'not_disputing', reason: 'Client is paying this account' }).success).toBe(true);
    expect(dispositionSchema.safeParse({ disposition: 'disputable' }).success).toBe(true);
  });
});
```

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/report-view/__tests__/correction-rules.test.ts` and confirm FAIL.

```ts
import { z } from 'zod';
import { negativeItemTypeEnum, type CorrectionField } from '@/db/schema';
import { CORRECTION_FIELDS, fieldsFor, validateCorrectionValue } from '@/lib/report-view/correction-fields';

export function decideCorrection(input: { kind: 'credit_account' | 'negative_item'; field: string; currentLive: { correctedValue: string | null } | null; originalValue: string | null; rawValue: string | null; reason: string }) {
  if (!(CORRECTION_FIELDS as readonly string[]).includes(input.field) || !fieldsFor(input.kind).includes(input.field as CorrectionField)) {
    return { ok: false as const, code: 'FIELD_NOT_ALLOWED' as const, error: 'This field cannot be corrected' };
  }
  const reason = input.reason.trim();
  if (!reason || reason.length > 500) return { ok: false as const, code: 'REASON_REQUIRED' as const, error: 'Say why this value is wrong (up to 500 characters)' };
  const validated = validateCorrectionValue(input.field as CorrectionField, input.rawValue);
  if (!validated.ok) return validated;
  const effectiveNow = input.currentLive ? input.currentLive.correctedValue : input.originalValue;
  if (validated.value === effectiveNow) return { ok: false as const, code: 'NO_CHANGE' as const, error: 'That is already the value shown' };
  return { ok: true as const, value: validated.value, supersede: input.currentLive !== null };
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const manualItemSchema = z.object({
  creditReportId: z.string().min(1),
  creditAccountId: z.string().min(1).nullish(),
  creditorName: z.string().trim().min(1).max(120),
  originalCreditor: z.string().trim().max(120).nullish(),
  itemType: z.enum(negativeItemTypeEnum.enumValues),
  amount: z.number().int().nonnegative().nullish(),
  dateOfFirstDelinquency: isoDate.nullish(),
  onTransunion: z.boolean(),
  onExperian: z.boolean(),
  onEquifax: z.boolean(),
  reason: z.string().trim().min(1).max(500),
}).refine((value) => value.onTransunion || value.onExperian || value.onEquifax, { message: 'Choose at least one bureau', path: ['onTransunion'] });

export const dispositionSchema = z.object({
  disposition: z.enum(['disputable', 'not_disputing']),
  reason: z.string().trim().max(500).nullish(),
}).refine((value) => value.disposition === 'disputable' || Boolean(value.reason), { message: 'Say why this item is not being disputed', path: ['reason'] });
```

Run again: PASS.

- [ ] **Step 3: Store**

`saveCorrection`, in one transaction:
1. Load the target row by `targetKind` (`creditAccounts` or `negativeItems`) where `id = targetId`, `clientId = clientId` and `creditReportId = creditReportId`. Missing → `rejected` 404 `NOT_FOUND`.
2. Load the live correction for (kind, id, field).
3. `decideCorrection` with `originalValue = currentLive?.originalValue ?? readField(kind, row, field)`. The original is always the first correction's recorded original, which equals the parsed value because parsed rows never change. Refusals map: `FIELD_NOT_ALLOWED`, `INVALID_VALUE`, `REASON_REQUIRED` → 400; `NO_CHANGE` → 409.
4. If `supersede`, set `supersededAt = now` on the live row. Insert the new row with the same `originalValue`.
5. `recordAdminActivity(tx, { action: 'item_correction.saved', subjectType: targetKind, subjectId: targetId, metadata: { field, creditReportId } })`. Do not put the values in metadata; the corrections table already holds them.

The unique index makes a concurrent double save fail; catch it with `uniqueViolationConstraint` (from `src/lib/billing-store.ts`) and return 409 `NO_CHANGE` with "Someone just changed this value; reload to see it".

`addManualItem`: verify the report belongs to the client (404), verify `creditAccountId` belongs to the same report if given (400 `INVALID_VALUE`), insert into `negativeItems` with `source: 'manual'`, `createdById`, `manualReason: reason`, `riskSeverity: 'medium'`, record activity `negative_item.manual_added`.

`setDisposition`: load the item for the client (404). Setting `not_disputing` when the item is in the engagement's draft round list returns 409 `IN_NEXT_ROUND` ("Remove it from the round list first"); use `loadDraftCycle` from Task 8 once it exists, and add this check and its test in Task 8. Update `disposition`, `dispositionReason` (null when `disputable`), `dispositionById`, `dispositionAt`; record activity `negative_item.disposition_changed`.

- [ ] **Step 4: Routes and tests**

All three routes: `requireCapability('disputes:write')` (GET corrections: `disputes:read`), parse the body with zod (400 with the first issue's message), call the store, map `rejected` to its status with `{ error, code }`.

`src/__tests__/api/admin/item-corrections.test.ts`, with the store mocked:
- 403 for a user without `disputes:write` (use the Phase 0 fixtures in `src/__tests__/fixtures/capability.ts`).
- POST corrections returns 201 with the id, and passes the actor id.
- A store `rejected` with 409 `NO_CHANGE` is returned as 409 with the code.
- Manual item without bureaus is 400 and the store is not called.
- Disposition `not_disputing` without reason is 400.

- [ ] **Step 5: Run and commit**

Run: `npx vitest run src/lib/report-view src/__tests__/api/admin/item-corrections.test.ts`
Expected: PASS.

```bash
git add src/lib/report-view src/app/api/workspace/clients/[id]/corrections src/app/api/workspace/clients/[id]/negative-items src/__tests__/api/admin/item-corrections.test.ts
git commit -m "feat(reports): save item corrections, manual items and not-disputing decisions"
```

---

### Task 4: Effective values for letters; originals for billing

**Files:**
- Create: `src/lib/report-view/effective-items.ts`, `src/lib/report-view/__tests__/effective-items.test.ts`
- Modify: `src/app/api/workspace/disputes/generate-letter/route.ts:255-265, 355-362`, `src/app/api/workspace/disputes/[id]/letter/rewrite/route.ts:80-86`, `src/app/api/workspace/disputes/[id]/quick-redispute/route.ts:83`, `src/app/api/workspace/disputes/triage/route.ts:55-60`, `src/app/api/workspace/disputes/auto-select/route.ts:64-70`, `src/app/api/workspace/disputes/analyze-items/route.ts:77-82`
- Modify: `src/lib/deletion-detection.ts` (record corrections in `matchSignals`)
- Create: `src/lib/__tests__/letter-paths-use-effective-items.test.ts`
- Modify: `src/lib/__tests__/deletion-detection.test.ts`

**Interfaces:**
- Consumes: `applyCorrections`, `liveCorrections`, `MATCHING_FIELDS` (Task 2); Phase 1 `planDetection(facts)` and `DetectionFacts`.
- Produces:
  - `loadEffectiveNegativeItems(filter: { ids: string[] } | { clientId: string; creditReportId?: string }, options?: { includeNotDisputing?: boolean }): Promise<Array<NegativeItemRow & { correctedFields: CorrectionField[] }>>`. The default leaves out `not_disputing` items.
  - `DetectionFacts` gains `corrections: Record<string /* creditAccountId */, CorrectionRecord[]>`, and each planned charge's `matchSignals` gains `corrections: Array<{ field; original; corrected; reason; at }>` (matching fields only).

- [ ] **Step 1: Write the failing tests**

`effective-items.test.ts`, with `@/db/client` mocked through `queryChain` (`src/__tests__/fixtures/compliance-gate.ts`): one parsed item plus a live `creditor_name` correction returns the corrected name and `correctedFields: ['creditor_name']`; a `not_disputing` item is excluded by default and included with `includeNotDisputing: true`; `{ ids: [] }` returns `[]` without querying.

`letter-paths-use-effective-items.test.ts` keeps the "one path" rule from drifting:

```ts
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LETTER_PATHS = [
  'src/app/api/workspace/disputes/generate-letter/route.ts',
  'src/app/api/workspace/disputes/[id]/letter/rewrite/route.ts',
  'src/app/api/workspace/disputes/[id]/quick-redispute/route.ts',
  'src/app/api/workspace/disputes/triage/route.ts',
  'src/app/api/workspace/disputes/auto-select/route.ts',
  'src/app/api/workspace/disputes/analyze-items/route.ts',
];

describe('letter and wizard paths', () => {
  it.each(LETTER_PATHS)('%s reads negative items only through loadEffectiveNegativeItems', (file) => {
    const source = readFileSync(path.join(process.cwd(), file), 'utf8');
    expect(source).not.toMatch(/\.from\(negativeItems\)/);
    expect(source).toContain('loadEffectiveNegativeItems');
  });
});
```

In `deletion-detection.test.ts`, add:

```ts
it('matches on original values and records live corrections as evidence', () => {
  const facts = detectionFactsFixture({
    baselineAccountNumber: '****1234',
    corrections: { 'acct-baseline': [{ field: 'account_number', originalValue: '****1234', correctedValue: '****9876', reason: 'Misread', createdById: 'u-1', createdAt: new Date('2026-12-01T00:00:00Z'), supersededAt: null }] },
  });
  const [charge] = planDetection(facts);
  const signals = JSON.parse(charge.matchSignals);
  expect(signals.accountNumberCompared).toBe('****1234');
  expect(signals.corrections).toEqual([{ field: 'account_number', original: '****1234', corrected: '****9876', reason: 'Misread', at: '2026-12-01T00:00:00.000Z' }]);
});
```

`detectionFactsFixture` is the fixture builder Phase 1 Task 8 added to this test file; extend it with the `corrections` option (default `{}`). If Phase 1 named the builder differently, use its name.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/lib/report-view/__tests__/effective-items.test.ts src/lib/__tests__/letter-paths-use-effective-items.test.ts src/lib/__tests__/deletion-detection.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`loadEffectiveNegativeItems`: select from `negativeItems` by ids or client/report (and `disposition = 'disputable'` unless `includeNotDisputing`), load `itemCorrections` with `targetKind = 'negative_item'`, `targetId in ids` and `supersededAt is null`, and return `applyCorrections('negative_item', row, records)` merged with `correctedFields`. Account-level corrections (`account_number`, `date_opened`) do not change negative item rows; letter code that reads `creditAccounts` for the account number gets the effective value through `loadEffectiveCreditAccounts(ids)` in the same file, built the same way. Grep the letter paths for `.from(creditAccounts)` and route those through it as well.

In each route listed above, replace the direct `negativeItems` select with the loader. Keep each route's other filters (for example `clientId`) by passing them in the filter or filtering the result. Auto-select and triage drop `not_disputing` items through the default.

`deletion-detection.ts`: when loading facts, load live corrections for each baseline `creditAccounts` row (target kind `credit_account`). `planDetection` keeps passing the original baseline row to `classifyDeletion` and adds `corrections` filtered to `MATCHING_FIELDS` to `matchSignals`. In the Phase 1 charge evidence dialog (`src/components/workspace/client-detail/billing/DeletionChargeEvidence*.tsx` or the file Phase 1 Task 14 created), show a "Corrected by staff" line per entry with the original and corrected values.

- [ ] **Step 4: Run, validate, commit**

Run: `npx vitest run src/lib src/__tests__/api` then `npm run validate`.
Expected: PASS. The existing letter generation tests pass unchanged, since items without corrections are returned as they were.

```bash
git add src/lib/report-view src/lib/deletion-detection.ts src/lib/__tests__ src/app/api/workspace/disputes src/components/workspace/client-detail/billing
git commit -m "feat(reports): letters read corrected values; deletion matching keeps the originals"
```

---

### Task 5: Bureau grid builder and loader

**Files:**
- Create: `src/lib/report-view/bureau-grid.ts`, `src/lib/report-view/__tests__/bureau-grid.test.ts`

**Interfaces:**
- Consumes: `applyCorrections` (Task 2); `groupAcrossBureaus`, `SpecificBureau` (`src/lib/tradeline-matching.ts`); `findCrossBureauMismatches` (`src/lib/cross-bureau-findings.ts`); `findTimelineFindings` (`src/lib/item-timeline.ts`).
- Produces: `BureauGridAccount`, `BureauCell` exactly as in the spec, plus:

```ts
export interface BureauGridInput {
  accounts: Array<CreditAccountRow>;           // the report's credit_accounts rows
  negativeItems: Array<NegativeItemRow>;
  corrections: ItemCorrection[];
  disputes: Array<{ id: string; negativeItemId: string | null; bureau: string; round: number | null; status: string | null; outcome: string | null }>;
  timelineFindings: Array<{ creditAccountId: string; kind: string; bureau: SpecificBureau; text: string }>;
  crossBureauFindings: Array<{ creditAccountIds: string[]; field: string; text: string }>;
  nextRound: Array<{ negativeItemId: string; bureaus: SpecificBureau[] }>;
  actorNames: Record<string, string>;
}
export function buildBureauGrid(input: BureauGridInput): { accounts: BureauGridAccount[]; summary: GridSummary };
export interface GridSummary { negativesByBureau: Record<SpecificBureau, number>; disputed: number; deleted: number; inNextRound: number }
export function loadBureauGrid(clientId: string, reportId: string): Promise<{ accounts: BureauGridAccount[]; summary: GridSummary } | null>;
export function filterGrid(accounts: BureauGridAccount[], filters: GridFilters): BureauGridAccount[];
export interface GridFilters { negatives: boolean; differences: boolean; disputed: boolean; notDisputing: boolean; inNextRound: boolean; search: string }
```

Read `findCrossBureauMismatches`'s `CrossBureauRow` and `CrossBureauFinding` types and `findTimelineFindings`'s `TimelineFinding` type first, and make the two `*Findings` input arrays above adapters built from those outputs in `loadBureauGrid`, so `buildBureauGrid` stays pure and simple to test.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest';
import { buildBureauGrid, filterGrid } from '@/lib/report-view/bureau-grid';
import { gridInput, accountRow, negativeRow, correction } from './bureau-grid-fixtures';

describe('buildBureauGrid', () => {
  it('groups one account across three bureaus into one row', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [
        accountRow({ id: 'a-tu', bureau: 'transunion', accountNumber: '****1234', dateOpened: '2020-03-01' }),
        accountRow({ id: 'a-ex', bureau: 'experian', accountNumber: '****1234', dateOpened: '2020-03-01' }),
        accountRow({ id: 'a-eq', bureau: 'equifax', accountNumber: '****1234', dateOpened: '2020-03-01' }),
      ],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(Object.keys(grid.accounts[0].bureaus).sort()).toEqual(['equifax', 'experian', 'transunion']);
  });

  it('keeps rows the grouping cannot place as single-bureau accounts', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion', accountNumber: null, dateOpened: null, creditorName: 'Mystery Bank' })],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(grid.accounts[0].bureaus.transunion?.rowId).toBe('a-tu');
  });

  it('lists fields that differ across bureaus', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [
        accountRow({ id: 'a-tu', bureau: 'transunion', balance: 1200, accountStatus: 'collection' }),
        accountRow({ id: 'a-ex', bureau: 'experian', balance: 1500, accountStatus: 'collection' }),
      ],
    }));
    expect(grid.accounts[0].mismatchFields).toEqual(['balance']);
  });

  it('shows corrected values and marks them, keeping the original in corrections', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion', creditorName: 'MIDLND' })],
      corrections: [correction({ targetKind: 'credit_account', targetId: 'a-tu', field: 'creditor_name', originalValue: 'MIDLND', correctedValue: 'Midland Funding' })],
    }));
    const row = grid.accounts[0];
    expect(row.creditorName).toBe('Midland Funding');
    expect(row.bureaus.transunion?.corrected).toEqual(['creditor_name']);
    expect(row.corrections[0]).toMatchObject({ field: 'creditor_name', original: 'MIDLND', corrected: 'Midland Funding' });
  });

  it('attaches negative items, disputes and next-round entries, and summarises', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a-tu', bureau: 'transunion' }), accountRow({ id: 'a-ex', bureau: 'experian' })],
      negativeItems: [negativeRow({ id: 'n-1', creditAccountId: 'a-tu', onTransunion: true, onExperian: true })],
      disputes: [{ id: 'd-1', negativeItemId: 'n-1', bureau: 'transunion', round: 1, status: 'responded', outcome: 'deleted' }],
      nextRound: [{ negativeItemId: 'n-1', bureaus: ['experian'] }],
    }));
    const row = grid.accounts[0];
    expect(row.negativeItems).toEqual([expect.objectContaining({ id: 'n-1', bureaus: ['transunion', 'experian'], disposition: 'disputable', source: 'parsed' })]);
    expect(row.disputes).toHaveLength(1);
    expect(row.inNextRound).toEqual([{ negativeItemId: 'n-1', bureaus: ['experian'] }]);
    expect(grid.summary).toEqual({ negativesByBureau: { transunion: 1, experian: 1, equifax: 0 }, disputed: 1, deleted: 1, inNextRound: 1 });
  });

  it('shows a manual item without a linked account as its own row', () => {
    const grid = buildBureauGrid(gridInput({
      negativeItems: [negativeRow({ id: 'n-m', creditAccountId: null, source: 'manual', creditorName: 'Portfolio Recovery', onExperian: true })],
    }));
    expect(grid.accounts).toHaveLength(1);
    expect(grid.accounts[0].creditorName).toBe('Portfolio Recovery');
    expect(grid.accounts[0].negativeItems[0].source).toBe('manual');
  });
});

describe('filterGrid', () => {
  it('filters by search and flags', () => {
    const grid = buildBureauGrid(gridInput({
      accounts: [accountRow({ id: 'a', bureau: 'transunion', creditorName: 'Capital One' }), accountRow({ id: 'b', bureau: 'transunion', creditorName: 'Midland', accountNumber: '****5555' })],
      negativeItems: [negativeRow({ id: 'n', creditAccountId: 'b', onTransunion: true })],
    }));
    const none = { negatives: false, differences: false, disputed: false, notDisputing: false, inNextRound: false, search: '' };
    expect(filterGrid(grid.accounts, { ...none, search: 'capital' }).map((a) => a.creditorName)).toEqual(['Capital One']);
    expect(filterGrid(grid.accounts, { ...none, negatives: true }).map((a) => a.creditorName)).toEqual(['Midland']);
  });
});
```

Create `src/lib/report-view/__tests__/bureau-grid-fixtures.ts` with `gridInput(partial)` (empty arrays by default), `accountRow(partial)` (a full `credit_accounts`-shaped object with `creditReportId: 'r-1'`, `clientId: 'c-1'`, `creditorName: 'Midland'`, `accountNumber: '****1234'`, `dateOpened` as a `Date` from the string, and nulls elsewhere), `negativeRow(partial)` (`itemType: 'collection'`, `source: 'parsed'`, `disposition: 'disputable'`, bureau flags false), and `correction(partial)`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/lib/report-view/__tests__/bureau-grid.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `buildBureauGrid`**

1. Apply corrections to each account row (`applyCorrections('credit_account', ...)`) and each negative item, keeping the corrected field list per row.
2. `groupAcrossBureaus(correctedRowsWithOriginalKeys)`: group on the **original** rows so a correction never moves a row between groups (matching reads originals), then map each group to its corrected rows. Any row not in a group becomes a single-row group.
3. For each group: `key` = sorted row ids joined by `|`; `creditorName` = the first bureau's effective name in TransUnion, Experian, Equifax order; `bureaus` = a `BureauCell` per row (`paymentHistory` parsed from `paymentHistoryGrid` JSON for that bureau, null on bad JSON); `mismatchFields` = the fields among `balance`, `accountStatus` (shown as `status`), `dateOpened`, `pastDueAmount`, `dateOfFirstDelinquency` whose non-null effective values differ across cells, in that order.
4. Negative items attach to the group containing their `creditAccountId`. Items without one (manual items, or items the parser did not link) become their own single-item rows with no bureau cells.
5. Disputes attach through their `negativeItemId`; next-round entries through theirs; findings through `creditAccountId(s)`.
6. Summary: negatives per bureau from effective bureau flags of `disputable` and `not_disputing` items alike; `disputed` = distinct items with any dispute; `deleted` = distinct items with an outcome `deleted`; `inNextRound` = next-round entries.

`filterGrid` applies each active flag as AND, and `search` as a case-insensitive match on creditor name and the last four digits of any account number.

- [ ] **Step 4: Loader**

`loadBureauGrid(clientId, reportId)`, wrapped in React `cache()`: verify the report belongs to the client (null otherwise); load accounts, negative items, corrections for the report; disputes and outcomes for the report's negative items (join `dispute_outcomes` by dispute id, newest outcome); the engagement's pulls for `findTimelineFindings` (the same inputs `src/lib/letter-findings.ts` builds; reuse its loader if it exports one, otherwise build `pulls`, `rows`, `disputes` the same way); `findCrossBureauMismatches` over the report's account rows; the draft cycle's selection (Task 8; until then pass `[]`); actor names from `user`. Adapt finding outputs to the `BureauGridInput` shapes, keeping the `tier` (`objective` or `interpretive`) each finding already carries.

- [ ] **Step 5: Run and commit**

Run: `npx vitest run src/lib/report-view`
Expected: PASS.

```bash
git add src/lib/report-view
git commit -m "feat(reports): build the side-by-side bureau grid with corrections and findings"
```

---

### Task 6: Grid UI

**Files:**
- Create: `src/components/workspace/client-detail/report-grid/BureauGrid.tsx`, `GridRow.tsx`, `BureauCellView.tsx`, `ExpandedAccount.tsx`, `GridFilters.tsx`, `GridSummaryBar.tsx`
- Create: `src/components/workspace/client-detail/report-grid/__tests__/BureauGrid.test.tsx`
- Modify: `src/app/workspace/clients/[id]/reports/page.tsx` (server: report picker param, `loadBureauGrid`)
- Modify: `src/components/workspace/client-detail/ReportsTab.tsx` (report list, upload, parser review and compare stay; the accounts table is replaced by `BureauGrid`)

**Interfaces:**
- Consumes: `BureauGridAccount`, `GridSummary`, `filterGrid` (Task 5).
- Produces: `<BureauGrid clientId reportId accounts summary comparison? onAction? />`, where `onAction(kind: 'dispute' | 'correct' | 'not_disputing' | 'add_item', account: BureauGridAccount)` opens the dialogs in Tasks 7 and 9.

- [ ] **Step 1: Write the failing component tests**

Using a fixture grid of 130 accounts (generate with a loop) and one detailed account:
- Renders 60 rows, then 120 after "Show 60 more", then all 130 and the button disappears.
- Searching "midland" filters before paging (shows the one match even if it was row 125).
- A differing balance cell shows the text "differs" and a corrected value shows "corrected".
- A missing value shows "Not reported".
- Each row's expand button has `aria-expanded`; expanding shows payment history per bureau, findings with Objective listed before Interpretive and the "needs approval in Held Findings" note on interpretive ones, disputes by round, and corrections with originals ("Was: MIDLND").
- Action buttons call `onAction` with the right kind.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/components/workspace/client-detail/report-grid` and confirm FAIL.

Implementation notes:
- `BureauGrid` is a client component holding filters, search and `visibleCount` (start 60, +60 per click; reset to 60 when filters change). `useMemo` for `filterGrid`.
- Desktop (`md:` and up): a CSS grid `grid-cols-[minmax(12rem,1.2fr)_repeat(3,minmax(0,1fr))_auto]` with a header row (Creditor, TransUnion, Experian, Equifax, Actions). Below `md`, each row is a card with the three cells stacked, each with a bureau label.
- `BureauCellView` shows status, balance (formatted with the existing currency helper), date opened and masked number. "differs" is a small text badge plus a border; "corrected" is a text badge with a tooltip listing the corrected fields.
- `GridSummaryBar` shows the summary counts and, when `comparison` is given (from the existing compare-reports route, loaded on the server when `?compare=1`), "N new · N removed · N changed" and row badges by matching `key`.
- The reports page reads `?report=` (defaults to the newest completed report) and `?compare=1`.

Run again: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/components/workspace/client-detail src/app/workspace/clients/[id]/reports
git commit -m "feat(reports): show bureaus side by side with expandable rows"
```

---

### Task 7: Correction, manual item and not-disputing dialogs

**Files:**
- Create: `src/components/workspace/client-detail/CorrectionDialog.tsx`, `ManualItemDialog.tsx`, `NotDisputingDialog.tsx`, and tests in `__tests__/`
- Modify: `BureauGrid.tsx` (wire `onAction`), `ReportsTab.tsx` ("Add missing item" button)

**Interfaces:**
- Consumes: Task 3 routes; `fieldsFor` (Task 2); `Dialog` (Phase 3).

- [ ] **Step 1: Write the failing tests**

- `CorrectionDialog`: choosing a bureau row and a field shows the current value and the original (when corrected); the save button stays disabled until the value changed and a reason is entered; it posts `{ creditReportId, targetKind, targetId, field, value, reason }`; a 409 `NO_CHANGE` response shows its error text in the dialog; success calls `router.refresh()` and closes. Fields offered come from `fieldsFor(targetKind)`; dates use `<input type="date">`, booleans a checkbox, item type a select from the enum values, balances a number input.
- `ManualItemDialog`: requires creditor, type, at least one bureau and a reason; posts to `negative-items`.
- `NotDisputingDialog`: requires a reason; when the item is already `not_disputing`, offers "Dispute again" which posts `{ disposition: 'disputable' }`.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/components/workspace/client-detail/__tests__/CorrectionDialog.test.tsx src/components/workspace/client-detail/__tests__/ManualItemDialog.test.tsx src/components/workspace/client-detail/__tests__/NotDisputingDialog.test.tsx` and confirm FAIL. Implement with `Dialog`, labelled inputs, and `aria-describedby` for error text. Run again: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/components/workspace/client-detail
git commit -m "feat(reports): correct items, add missing items and mark items not disputing"
```

---

### Task 8: Next-round rules, store and routes

**Files:**
- Create: `src/lib/next-round.ts`, `src/lib/__tests__/next-round.test.ts`
- Create: `src/lib/next-round-store.ts`
- Create: `src/app/api/workspace/clients/[id]/next-round/route.ts` (GET, POST, DELETE)
- Create: `src/__tests__/api/admin/next-round.test.ts`
- Modify: `src/lib/dispute-cycle-workflow.ts` (validate entries with the schema)
- Modify: `src/app/api/workspace/dispute-cycles/route.ts` (return 409 when a draft already exists for the engagement)
- Modify: `src/lib/report-view/corrections-store.ts` (`IN_NEXT_ROUND` check in `setDisposition`)

**Interfaces:**
- Produces:

```ts
// next-round.ts (pure)
export const selectionEntrySchema: z.ZodType<SelectionEntry>;
export interface SelectionEntry { negativeItemId: string; bureaus: SpecificBureau[]; reasonCode: string; reasonText: string; evidenceDocumentIds: string[]; addedById: string; addedAt: string }
export function parseSelection(json: string): SelectionEntry[];   // invalid entries are dropped
export const OPEN_DISPUTE_STATUSES = ['draft', 'ready', 'sent', 'in_progress'] as const;
export function decideAddToRound(input: {
  item: { id: string; disposition: 'disputable' | 'not_disputing'; onTransunion: boolean; onExperian: boolean; onEquifax: boolean };
  bureaus: SpecificBureau[];
  reasonCode: string; reasonText: string; evidenceDocumentIds: string[];
  existingSelection: SelectionEntry[];
  openDisputes: Array<{ negativeItemId: string; bureau: string; status: string }>;
  actorUserId: string; now: Date;
}):
  | { ok: true; selection: SelectionEntry[]; added: SpecificBureau[]; refused: Array<{ bureau: SpecificBureau; code: 'NO_BUREAUS' | 'ALREADY_IN_ROUND' | 'OPEN_DISPUTE' }> }
  | { ok: false; code: 'NOT_DISPUTABLE' | 'NO_BUREAUS' | 'ALREADY_IN_ROUND' | 'OPEN_DISPUTE'; error: string; refused: Array<{ bureau: SpecificBureau; code: string }> };
export function removeFromRound(selection: SelectionEntry[], negativeItemId: string, bureaus: SpecificBureau[] | null): SelectionEntry[];
export function trayCounts(selection: SelectionEntry[]): { items: number; letters: number };

// next-round-store.ts
export async function loadDraftCycle(engagementId: string): Promise<{ id: string; cycleNumber: number; selection: SelectionEntry[] } | null>;
export async function addToNextRound(input: { clientId; negativeItemId; bureaus; reasonCode; reasonText; evidenceDocumentIds; actorUserId; now }): Promise<{ result: 'added'; cycleId: string; added: SpecificBureau[]; refused: Array<{ bureau; code }> } | { result: 'rejected'; status: 400 | 404 | 409; code: string; error: string; refused?: Array<{ bureau; code }> }>;
export async function removeFromNextRound(input: { clientId; negativeItemId; bureaus: SpecificBureau[] | null; actorUserId; now }): Promise<{ result: 'removed'; cycleId: string } | { result: 'rejected'; status: 404; code: 'NOT_FOUND'; error: string }>;
export async function markCycleReady(cycleId: string, now: Date): Promise<void>;
export async function markCycleSentIfComplete(cycleId: string, now: Date): Promise<void>;
```

- [ ] **Step 1: Write the failing rule tests**

```ts
import { describe, expect, it } from 'vitest';
import { decideAddToRound, parseSelection, removeFromRound, trayCounts, type SelectionEntry } from '@/lib/next-round';

const now = new Date('2026-12-01T12:00:00Z');
const item = { id: 'n-1', disposition: 'disputable' as const, onTransunion: true, onExperian: true, onEquifax: false };
const base = { item, bureaus: ['transunion', 'experian'] as const, reasonCode: 'not_mine', reasonText: 'Not my account', evidenceDocumentIds: [], existingSelection: [] as SelectionEntry[], openDisputes: [], actorUserId: 'u-1', now };
const entry = (negativeItemId: string, bureaus: SelectionEntry['bureaus']): SelectionEntry => ({ negativeItemId, bureaus, reasonCode: 'x', reasonText: 'x', evidenceDocumentIds: [], addedById: 'u-1', addedAt: now.toISOString() });

describe('decideAddToRound', () => {
  it('adds the item for each requested bureau', () => {
    const result = decideAddToRound({ ...base, bureaus: [...base.bureaus] });
    expect(result).toMatchObject({ ok: true, added: ['transunion', 'experian'], refused: [] });
    if (result.ok) expect(result.selection).toEqual([expect.objectContaining({ negativeItemId: 'n-1', bureaus: ['transunion', 'experian'], addedAt: now.toISOString() })]);
  });

  it('refuses a not-disputing item', () => {
    expect(decideAddToRound({ ...base, bureaus: [...base.bureaus], item: { ...item, disposition: 'not_disputing' } })).toMatchObject({ ok: false, code: 'NOT_DISPUTABLE' });
  });

  it('refuses when no bureau is chosen or none reports the item', () => {
    expect(decideAddToRound({ ...base, bureaus: [] })).toMatchObject({ ok: false, code: 'NO_BUREAUS' });
    expect(decideAddToRound({ ...base, bureaus: ['equifax'] })).toMatchObject({ ok: false, code: 'NO_BUREAUS' });
  });

  it('adds the allowed bureaus and reports the refused ones', () => {
    const result = decideAddToRound({
      ...base,
      bureaus: ['transunion', 'experian', 'equifax'],
      openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'sent' }],
    });
    expect(result).toMatchObject({ ok: true, added: ['experian'], refused: [{ bureau: 'transunion', code: 'OPEN_DISPUTE' }, { bureau: 'equifax', code: 'NO_BUREAUS' }] });
  });

  it('does not count closed disputes as open', () => {
    const result = decideAddToRound({ ...base, bureaus: ['transunion'], openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'responded' }] });
    expect(result).toMatchObject({ ok: true, added: ['transunion'] });
  });

  it('refuses bureaus already in the round, and merges new bureaus into the existing entry', () => {
    expect(decideAddToRound({ ...base, bureaus: ['transunion'], existingSelection: [entry('n-1', ['transunion'])] })).toMatchObject({ ok: false, code: 'ALREADY_IN_ROUND' });
    const merged = decideAddToRound({ ...base, bureaus: ['transunion', 'experian'], existingSelection: [entry('n-1', ['transunion'])] });
    expect(merged.ok && merged.selection).toEqual([expect.objectContaining({ negativeItemId: 'n-1', bureaus: ['transunion', 'experian'] })]);
  });

  it('reports the single refusal code when everything is refused for one reason', () => {
    const result = decideAddToRound({ ...base, bureaus: ['transunion'], openDisputes: [{ negativeItemId: 'n-1', bureau: 'transunion', status: 'in_progress' }] });
    expect(result).toMatchObject({ ok: false, code: 'OPEN_DISPUTE' });
  });
});

describe('selection helpers', () => {
  it('drops invalid stored entries', () => {
    expect(parseSelection(JSON.stringify([entry('n-1', ['experian']), { nope: true }]))).toHaveLength(1);
    expect(parseSelection('not json')).toEqual([]);
  });
  it('removes one bureau or the whole item', () => {
    const selection = [entry('n-1', ['transunion', 'experian']), entry('n-2', ['equifax'])];
    expect(removeFromRound(selection, 'n-1', ['experian'])).toEqual([entry('n-1', ['transunion']), entry('n-2', ['equifax'])]);
    expect(removeFromRound(selection, 'n-1', null)).toEqual([entry('n-2', ['equifax'])]);
    expect(removeFromRound([entry('n-1', ['experian'])], 'n-1', ['experian'])).toEqual([]);
  });
  it('counts items and distinct bureau letters', () => {
    expect(trayCounts([entry('n-1', ['transunion', 'experian']), entry('n-2', ['experian'])])).toEqual({ items: 2, letters: 2 });
  });
});
```

When some bureaus are refused for different reasons and none are added, return `ok: false` with the first refusal's code in bureau order and the full `refused` list.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/__tests__/next-round.test.ts` and confirm FAIL.

```ts
import { z } from 'zod';
import type { SpecificBureau } from '@/lib/tradeline-matching';

const BUREAUS = ['transunion', 'experian', 'equifax'] as const;
export const OPEN_DISPUTE_STATUSES = ['draft', 'ready', 'sent', 'in_progress'] as const;

export const selectionEntrySchema = z.object({
  negativeItemId: z.string().min(1),
  bureaus: z.array(z.enum(BUREAUS)).min(1),
  reasonCode: z.string().min(1),
  reasonText: z.string().min(1).max(2000),
  evidenceDocumentIds: z.array(z.string()),
  addedById: z.string().min(1),
  addedAt: z.string().datetime(),
});
export type SelectionEntry = z.infer<typeof selectionEntrySchema>;

export function parseSelection(json: string): SelectionEntry[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value) => {
      const result = selectionEntrySchema.safeParse(value);
      return result.success ? [result.data] : [];
    });
  } catch {
    return [];
  }
}

const reports = (item: { onTransunion: boolean; onExperian: boolean; onEquifax: boolean }, bureau: SpecificBureau) =>
  bureau === 'transunion' ? item.onTransunion : bureau === 'experian' ? item.onExperian : item.onEquifax;

const MESSAGES = {
  NOT_DISPUTABLE: 'This item is marked not disputing',
  NO_BUREAUS: 'Choose a bureau that reports this item',
  ALREADY_IN_ROUND: 'This item is already in the round for that bureau',
  OPEN_DISPUTE: 'This item already has an open dispute with that bureau',
} as const;

export type AddToRoundInput = {
  item: { id: string; disposition: 'disputable' | 'not_disputing'; onTransunion: boolean; onExperian: boolean; onEquifax: boolean };
  bureaus: SpecificBureau[];
  reasonCode: string; reasonText: string; evidenceDocumentIds: string[];
  existingSelection: SelectionEntry[];
  openDisputes: Array<{ negativeItemId: string; bureau: string; status: string }>;
  actorUserId: string; now: Date;
};
type Refusal = { bureau: SpecificBureau; code: 'NO_BUREAUS' | 'ALREADY_IN_ROUND' | 'OPEN_DISPUTE' };
export type AddToRoundResult =
  | { ok: true; selection: SelectionEntry[]; added: SpecificBureau[]; refused: Refusal[] }
  | { ok: false; code: 'NOT_DISPUTABLE' | Refusal['code']; error: string; refused: Refusal[] };

export function decideAddToRound(input: AddToRoundInput): AddToRoundResult {
  if (input.item.disposition === 'not_disputing') return { ok: false, code: 'NOT_DISPUTABLE', error: MESSAGES.NOT_DISPUTABLE, refused: [] };
  const requested = BUREAUS.filter((bureau) => input.bureaus.includes(bureau));
  if (requested.length === 0) return { ok: false, code: 'NO_BUREAUS', error: MESSAGES.NO_BUREAUS, refused: [] };

  const existing = input.existingSelection.find((entry) => entry.negativeItemId === input.item.id);
  const added: SpecificBureau[] = [];
  const refused: Array<{ bureau: SpecificBureau; code: 'NO_BUREAUS' | 'ALREADY_IN_ROUND' | 'OPEN_DISPUTE' }> = [];
  for (const bureau of requested) {
    if (!reports(input.item, bureau)) refused.push({ bureau, code: 'NO_BUREAUS' });
    else if (existing?.bureaus.includes(bureau)) refused.push({ bureau, code: 'ALREADY_IN_ROUND' });
    else if (input.openDisputes.some((d) => d.negativeItemId === input.item.id && d.bureau === bureau && (OPEN_DISPUTE_STATUSES as readonly string[]).includes(d.status))) refused.push({ bureau, code: 'OPEN_DISPUTE' });
    else added.push(bureau);
  }
  if (added.length === 0) {
    const code = refused[0].code;
    return { ok: false, code, error: MESSAGES[code], refused };
  }

  const at = input.now.toISOString();
  const selection = existing
    ? input.existingSelection.map((entry) => entry === existing ? { ...entry, bureaus: BUREAUS.filter((b) => entry.bureaus.includes(b) || added.includes(b)) } : entry)
    : [...input.existingSelection, { negativeItemId: input.item.id, bureaus: added, reasonCode: input.reasonCode, reasonText: input.reasonText, evidenceDocumentIds: input.evidenceDocumentIds, addedById: input.actorUserId, addedAt: at }];
  return { ok: true, selection, added, refused };
}
```

`removeFromRound` and `trayCounts` follow the tests directly.

Run again: PASS.

- [ ] **Step 3: Store**

`addToNextRound`, in one transaction:
1. Load the negative item for the client (404) with its report's engagement (`credit_reports.client_id` → the client's newest active Credit Restoration engagement; 409 `NO_ENGAGEMENT` if none).
2. `loadDraftCycle(engagementId)` with `SELECT ... FOR UPDATE` (`.for('update')`); if none, insert one with `cycleNumber` = highest `disputes.round` for the engagement + 1 (or 1) and `status: 'draft'`. If the insert hits `dispute_cycles_one_draft_per_engagement`, reload the existing draft.
3. Load open disputes for the item; get effective bureau flags through `loadEffectiveNegativeItems({ ids: [id] }, { includeNotDisputing: true })` so a staff correction of `on_experian` counts.
4. `decideAddToRound`; on success update `itemSelection` and `updatedAt`, record activity `next_round.item_added` with `{ cycleId, negativeItemId, added }`.
5. Refusals map: `NO_BUREAUS` → 400; others → 409. Return `refused` with the response.

`removeFromNextRound`: same lock, `removeFromRound`, activity `next_round.item_removed`. Removing the last entry keeps the empty draft (it is reused next time).

`markCycleReady(cycleId)`: `UPDATE dispute_cycles SET status = 'ready' WHERE id = ? AND status = 'draft'`. `markCycleSentIfComplete(cycleId)`: when every dispute with `dispute_cycle_id = cycleId` has `sentAt` set, `UPDATE ... SET status = 'sent' WHERE id = ? AND status = 'ready'`. Both are idempotent and are wired in Task 10.

Add the `IN_NEXT_ROUND` check to `setDisposition` (Task 3) with a store test.

`evaluateDisputeCycleDraft` validates each entry with `selectionEntrySchema` and returns `{ allowed: false, code: 'DISPUTE_CYCLE_ITEM_SELECTION_INVALID', reason: 'A selected item is missing its bureaus or reason' }` on the first invalid one; add that case to its existing test. The POST in `dispute-cycles/route.ts` returns 409 `DISPUTE_CYCLE_DRAFT_EXISTS` with the existing id when a draft already exists for the engagement.

- [ ] **Step 4: Route and tests**

`next-round/route.ts`:
- GET (`disputes:read`): `{ cycle_id, cycle_number, items: [...selection joined to creditor names], counts: trayCounts(...) }`, or `{ cycle_id: null, items: [], counts: { items: 0, letters: 0 } }`.
- POST (`disputes:write`): body `{ negative_item_id, bureaus, reason_code, reason_text, evidence_document_ids? }`. Each evidence id must be an `accepted` document of this client (400 `INVALID_VALUE` otherwise).
- DELETE (`disputes:write`): body `{ negative_item_id, bureaus? }`.

Route tests (store mocked): capability refusal; 400 on a bad body; 409 with `refused` passed through; 201 with `added` and `refused` for a partial add.

- [ ] **Step 5: Run, validate, commit**

Run: `npx vitest run src/lib/__tests__/next-round.test.ts src/lib/report-view src/__tests__/api/admin/next-round.test.ts src/lib/__tests__/dispute-cycle-workflow.test.ts` then `npm run validate`.
Expected: PASS.

```bash
git add src/lib/next-round.ts src/lib/next-round-store.ts src/lib/__tests__ src/lib/dispute-cycle-workflow.ts src/lib/report-view src/app/api/workspace/clients/[id]/next-round src/app/api/workspace/dispute-cycles src/__tests__/api/admin/next-round.test.ts
git commit -m "feat(disputes): build the next-round list from report rows"
```

---

### Task 9: "Dispute this" panel and tray

**Files:**
- Create: `src/components/workspace/client-detail/DisputeThisPanel.tsx`, `NextRoundTray.tsx`, and tests
- Modify: `BureauGrid.tsx` (open the panel), `src/app/workspace/clients/[id]/reports/page.tsx` and `disputes/page.tsx` (load next-round GET data on the server; render the tray)
- Modify: `src/lib/report-view/bureau-grid.ts` loader (pass the draft selection now that Task 8 exists)

**Interfaces:**
- Consumes: next-round routes (Task 8); `decideDisputePolicy` (`src/lib/dispute-policy-decision.ts`) and the reason codes list the wizard fetches (find the route with `rg -n "fetchReasonCodes" src/components/workspace/dispute-wizard`).

- [ ] **Step 1: Write the failing tests**

`DisputeThisPanel`:
- Bureaus are pre-ticked where the item appears and no open dispute exists; a bureau with an open dispute is unticked and shows "Open dispute (round 2)".
- The reason select defaults to the suggested reason passed in and lists the wizard's reasons.
- Accepted documents appear as checkboxes; pending or rejected ones do not.
- "Add to round" posts the chosen values; a response with `refused` lists each refused bureau with its message; success calls `router.refresh()`.
- When the item is already in the round, the panel shows "Remove from round".

`NextRoundTray`:
- Hidden when `counts.items` is 0.
- Shows "Round 3 · 2 items · 2 letters" and a link to `/workspace/disputes/wizard?client=c-1&cycle=cy-1` labelled "Review and generate letters".
- Sticks to the bottom (`sticky bottom-0`), and on phones stays within the 16px gutter without horizontal scroll.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/components/workspace/client-detail/__tests__/DisputeThisPanel.test.tsx src/components/workspace/client-detail/__tests__/NextRoundTray.test.tsx` and confirm FAIL.

The suggested reason is computed on the server for each negative item in `loadBureauGrid`: call the same deterministic helper the wizard's triage step uses for one item (`getItemStrategy` in `src/lib/dispute-triage.ts`; read it to see which field gives the reason code), and add `suggestedReasonCode` to each `negativeItems` entry of `BureauGridAccount`. Update the Task 5 builder test fixture for the new field. The panel is a `Dialog` (size `md`).

Run again: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/components/workspace/client-detail src/app/workspace/clients/[id] src/lib/report-view
git commit -m "feat(disputes): add items to the next round from the report and show the round tray"
```

---

### Task 10: Wizard prefill and cycle status

**Files:**
- Modify: `src/components/workspace/dispute-wizard/hooks/useWizardInitialLoad.ts`, its test
- Modify: `src/components/workspace/dispute-wizard/WizardContext.tsx` (action to preselect items with reasons and evidence)
- Modify: `src/app/workspace/disputes/wizard/page.tsx` (pass `useSearchParams` values; wrap in `Suspense` if not already)
- Modify: `src/components/workspace/dispute-wizard/hooks/useLetterGeneration.ts` (send `dispute_cycle_id`)
- Modify: `src/app/api/workspace/disputes/generate-letter/route.ts` (store `disputeCycleId` on created disputes; `markCycleReady`)
- Modify: `src/app/api/workspace/disputes/[id]/route.ts:210-225` (after marking sent, `markCycleSentIfComplete`)
- Create: `src/app/api/workspace/dispute-cycles/[id]/route.ts` (GET one cycle with items)

**Interfaces:**
- Consumes: `markCycleReady`, `markCycleSentIfComplete`, `parseSelection` (Task 8).
- Produces: `useWizardInitialLoad({ fetchClients, fetchReasonCodes, fetchMethodologies, prefill?: { clientId: string; cycleId: string } | null, applyPrefill?: (cycle: PrefillCycle) => void, onPrefillUnavailable?: (message: string) => void })`, with `PrefillCycle = { id; status; clientId; items: Array<{ negativeItemId; bureaus; reasonCode; reasonText; evidenceDocumentIds }> }`.

- [ ] **Step 1: Write the failing hook test**

```tsx
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useWizardInitialLoad } from '@/components/workspace/dispute-wizard/hooks/useWizardInitialLoad';

const loaders = () => ({ fetchClients: vi.fn(), fetchReasonCodes: vi.fn(), fetchMethodologies: vi.fn() });

describe('useWizardInitialLoad prefill', () => {
  it('loads the cycle and applies it when it is still a draft', async () => {
    const cycle = { id: 'cy-1', status: 'draft', clientId: 'c-1', items: [{ negativeItemId: 'n-1', bureaus: ['experian'], reasonCode: 'not_mine', reasonText: 'Not mine', evidenceDocumentIds: [] }] };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => cycle }) as never;
    const applyPrefill = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable: vi.fn() }));
    await waitFor(() => expect(applyPrefill).toHaveBeenCalledWith(cycle));
    expect(global.fetch).toHaveBeenCalledWith('/api/workspace/dispute-cycles/cy-1');
  });

  it('reports an already used round list and does not apply it', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cy-1', status: 'ready', clientId: 'c-1', items: [] }) }) as never;
    const applyPrefill = vi.fn();
    const onPrefillUnavailable = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill, onPrefillUnavailable }));
    await waitFor(() => expect(onPrefillUnavailable).toHaveBeenCalledWith('This round list was already used'));
    expect(applyPrefill).not.toHaveBeenCalled();
  });

  it('refuses a cycle that belongs to another client', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'cy-1', status: 'draft', clientId: 'c-2', items: [] }) }) as never;
    const onPrefillUnavailable = vi.fn();
    renderHook(() => useWizardInitialLoad({ ...loaders(), prefill: { clientId: 'c-1', cycleId: 'cy-1' }, applyPrefill: vi.fn(), onPrefillUnavailable }));
    await waitFor(() => expect(onPrefillUnavailable).toHaveBeenCalledWith('That round list belongs to a different client'));
  });
});
```

Restore `global.fetch` in `afterEach`, matching how other wizard hook tests mock fetch.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/components/workspace/dispute-wizard` and confirm the new cases FAIL.

The hook keeps its existing effect and adds a second effect for `prefill` that fetches the cycle once. `applyPrefill` (provided by the wizard page) calls a new `WizardContext` action `preselectFromCycle(cycle, client)` that sets `selectedClient`, `selectedItems` (with each item's bureaus, reason and evidence), records `disputeCycleId` in context, and sets `currentStep` to the configure step (read `WizardContext.tsx` for the step name). The wizard then runs its normal fetches for the client's items and every existing validation and policy gate. `onPrefillUnavailable` shows a dismissible notice at the top of the wizard.

`GET /api/workspace/dispute-cycles/[id]` (`disputes:read`) returns `{ id, status, clientId, items: parseSelection(itemSelection) }`, 404 when missing.

Run again: PASS.

- [ ] **Step 3: Generation and sending move the cycle**

- `useLetterGeneration` adds `dispute_cycle_id` to the payload when context has one (extend `buildLetterGenerationPayload` and its test).
- `generate-letter` route: accept optional `dispute_cycle_id` (zod string); when given, verify the cycle belongs to the client and is `draft` or `ready` (409 `DISPUTE_CYCLE_NOT_OPEN` otherwise), set `disputeCycleId` on each created dispute, and after the disputes are created call `markCycleReady`. Add route test cases for both.
- `disputes/[id]` PATCH: after a successful update that sets `sentAt` or status `sent`, call `markCycleSentIfComplete(dispute.disputeCycleId)` when the dispute has one. Add a test.

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/components/workspace/dispute-wizard src/__tests__/api` and `npm run typecheck`.
Expected: PASS.

```bash
git add src/components/workspace/dispute-wizard src/app/workspace/disputes/wizard src/app/api/workspace/disputes src/app/api/workspace/dispute-cycles src/__tests__
git commit -m "feat(disputes): open the wizard prefilled from the round list and track the cycle status"
```

---

### Task 11: Credit report connectors

**Files:**
- Create: `src/lib/credit-report-connectors/types.ts`, `file-upload.ts`, `registry.ts`, `import.ts`
- Create: `src/lib/credit-report-connectors/__tests__/file-upload.test.ts`, `registry.test.ts`, `import.test.ts`
- Modify: `src/app/api/workspace/credit-reports/upload/route.ts` (thin)

**Interfaces:**
- Produces: `CreditReportFile`, `CreditReportConnector` exactly as in the spec, plus:

```ts
export class ConnectorInputError extends Error { constructor(message: string, readonly status: 400 = 400) { super(message); } }
export const fileUploadConnector: CreditReportConnector;
export function getConnector(id: string): CreditReportConnector | null;
export function listConnectors(): Array<{ id: string; label: string; capabilities: { upload: boolean; pull: boolean } }>;
export async function importCreditReport(input: { clientId: string; engagementId: string | null; connectorId: string; file: CreditReportFile; now: Date }): Promise<{ id: string; fileName: string; fileType: string; fileSize: number; bureau: string; parseStatus: 'pending'; uploadedAt: Date }>;
```

The spec says `importCreditReport` "starts analysis exactly as the route does now". The upload route today does not start analysis: it stores the file and inserts a `pending` row, and parsing is started separately. `importCreditReport` keeps exactly that behaviour and does not start parsing.

- [ ] **Step 1: Write the failing tests**

`file-upload.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { ConnectorInputError } from '@/lib/credit-report-connectors/types';
import { fileUploadConnector } from '@/lib/credit-report-connectors/file-upload';

const file = (type: string, size = 100, name = 'report.pdf') => new File([new Uint8Array(size)], name, { type });

describe('fileUploadConnector.ingestUpload', () => {
  it('maps the MIME type to the stored file type', async () => {
    await expect(fileUploadConnector.ingestUpload!({ file: file('application/pdf'), bureau: null, reportDate: null })).resolves.toMatchObject({ fileType: 'pdf', bureau: 'combined', reportDate: null, fileName: 'report.pdf' });
    await expect(fileUploadConnector.ingestUpload!({ file: file('text/html', 100, 'r.html'), bureau: 'experian', reportDate: '2026-11-01' })).resolves.toMatchObject({ fileType: 'html', bureau: 'experian' });
    await expect(fileUploadConnector.ingestUpload!({ file: file('text/plain', 100, 'r.txt'), bureau: null, reportDate: null })).resolves.toMatchObject({ fileType: 'txt' });
  });

  it('keeps the existing error messages', async () => {
    await expect(fileUploadConnector.ingestUpload!({ file: file('image/png'), bureau: null, reportDate: null })).rejects.toThrow(new ConnectorInputError('Invalid file type. Please upload PDF, HTML, or TXT.'));
    await expect(fileUploadConnector.ingestUpload!({ file: file('application/pdf', 10 * 1024 * 1024 + 1), bureau: null, reportDate: null })).rejects.toThrow('File too large. Maximum size is 10MB.');
  });

  it('declares upload but not pull', () => {
    expect(fileUploadConnector.capabilities).toEqual({ upload: true, pull: false });
    expect(fileUploadConnector.pull).toBeUndefined();
  });
});
```

`registry.test.ts`: `getConnector('file_upload')` returns the connector; `getConnector('identityiq')` returns null; `listConnectors()` returns one entry without functions.

`import.test.ts` (mock `@/lib/r2-storage` and `@/db/client`): uploads to `credit-reports/<clientId>`, inserts a row with `connectorId: 'file_upload'`, `sourceProvider` from the file, `parseStatus: 'pending'`, `fileUrl` = the R2 key; refuses an unknown connector id with `ConnectorInputError('Unknown report source')`.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/credit-report-connectors` and confirm FAIL.

`file-upload.ts` moves the route's checks (allowed types, 10 MB limit, file type mapping, `bureau || 'combined'`, `reportDate ? new Date(reportDate) : null`) into `ingestUpload`, throwing `ConnectorInputError` with the same messages. `sourceProvider` is set from the existing source detection when it applies cheaply to the uploaded bytes: check `src/lib/parsers` for the detect-source function (`rg -n "export function detect" src/lib/parsers`). If it needs parsed text, leave `sourceProvider: null` here; detection still happens at parse time.

`import.ts`:

```ts
import { randomUUID } from 'crypto';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { uploadToR2 } from '@/lib/r2-storage';
import { getConnector } from '@/lib/credit-report-connectors/registry';
import { ConnectorInputError, type CreditReportFile } from '@/lib/credit-report-connectors/types';

const MIME: Record<CreditReportFile['fileType'], string> = { pdf: 'application/pdf', html: 'text/html', txt: 'text/plain' };

export async function importCreditReport(input: { clientId: string; engagementId: string | null; connectorId: string; file: CreditReportFile; now: Date }) {
  if (!getConnector(input.connectorId)) throw new ConnectorInputError('Unknown report source');
  const upload = await uploadToR2(input.file.buffer, input.file.fileName, MIME[input.file.fileType], `credit-reports/${input.clientId}`);
  const id = randomUUID();
  const bureau = input.file.bureau ?? 'combined';
  await db.insert(creditReports).values({
    id,
    clientId: input.clientId,
    fileName: input.file.fileName,
    fileType: input.file.fileType,
    fileUrl: upload.key,
    fileSize: upload.size,
    bureau,
    reportDate: input.file.reportDate,
    parseStatus: 'pending',
    connectorId: input.connectorId,
    sourceProvider: input.file.sourceProvider,
    uploadedAt: input.now,
    createdAt: input.now,
  });
  return { id, fileName: input.file.fileName, fileType: input.file.fileType, fileSize: upload.size, bureau, parseStatus: 'pending' as const, uploadedAt: input.now };
}
```

The upload route keeps its capability check, rate limit, `client_id` and file presence checks, and client lookup; then calls `fileUploadConnector.ingestUpload`, then `importCreditReport`, and returns the same JSON and status. A `ConnectorInputError` maps to 400 with its message. `engagementId` is passed as the client's newest active engagement id when one exists, or null; it is unused by the insert today and reserved for connectors that pull per engagement.

Run again: PASS.

- [ ] **Step 3: Regression**

Run: `npx vitest run src/__tests__ -t "upload"` and the full upload route test file (find it with `rg -l "credit-reports/upload" src/__tests__`).
Expected: the existing upload tests pass unchanged. If a test asserted on the exact `uploadToR2` call, it still passes because the arguments are the same.

- [ ] **Step 4: Commit**

```bash
git add src/lib/credit-report-connectors src/app/api/workspace/credit-reports/upload
git commit -m "refactor(reports): import credit reports through a connector interface"
```

---

### Task 12: ADR, glossary, browser check, validation

**Files:**
- Create: `docs/adr/0007-credit-report-connectors.md`
- Modify: `CONTEXT.md`

- [ ] **Step 1: ADR 0007**

Follow the format of the existing ADRs in `docs/adr/`. Content:
- **Context:** reports arrive only as uploaded files; the owner wants one-click import from a credit-data provider later, with no provider chosen yet.
- **Decision:** a `CreditReportConnector` interface (`ingestUpload`, `pull`) with a registry; file upload is the first and only connector; every import goes through `importCreditReport`, and `credit_reports` records `connector_id` and `source_provider`.
- **Consequences:** a provider connector is one new module and one registry line; parsing, review and billing do not change. Storing client credentials for any provider needs its own ADR, must use the existing field encryption and a dedicated capability, and must never log credentials.

- [ ] **Step 2: Glossary**

Add to `CONTEXT.md`: **Item Correction** (a staff fix to one field of a parsed item, stored beside the parsed value with who, when and why; the parsed value never changes), **Effective Value** (the parsed value with any live correction applied; what staff, letters and the wizard see), **Manual Item** (a negative item staff added because the parser missed it), **Not Disputing** (a staff decision, with a reason, to leave an item out of disputes), **Next-Round List** (the items and bureaus chosen for the coming round, held on the engagement's draft Dispute Cycle), **Credit Report Connector** (a way reports enter the system; today only file upload). Add one line under the billing terms: deletion matching and billing proof always use original values, never Effective Values.

- [ ] **Step 3: Browser check**

Run `npm run dev` against a local database with a client that has a three-bureau report including at least 130 accounts (duplicate fixture rows locally if needed). At 375px and 1280px:
- The grid pages by 60; filters and search work across all rows; "differs" and "corrected" labels show.
- Expanding a row shows history, findings, disputes and corrections.
- Correct a creditor name and see the corrected marker and original; revert it.
- Add a manual item; mark an item not disputing and confirm it cannot be added to the round.
- Add items to the round; the tray counts are right; "Review and generate letters" opens the wizard on the configure step with the items, bureaus and reasons selected; generating letters moves the cycle to `ready` (check the database); reopening the old wizard link shows "This round list was already used".
- Upload a report through the Reports tab and confirm it appears as before.
- No horizontal page scroll; no console errors.

- [ ] **Step 4: Validate and commit**

Run: `npm run validate`
Expected: all pass.

```bash
git add docs/adr/0007-credit-report-connectors.md CONTEXT.md
git commit -m "docs: record the credit report connector decision and Phase 4 terms"
```

## Release checklist (for the owner)

1. Run `scripts/enum-precheck.ts` read-only against production; resolve any unknown `dispute_cycles.status` value or engagement with several draft cycles.
2. Back up, then apply this phase's migrations.
3. Spot-check one client's Reports tab and one round end to end after release.
