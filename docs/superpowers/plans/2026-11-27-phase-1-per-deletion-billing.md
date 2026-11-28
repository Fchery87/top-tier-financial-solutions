# Phase 1: Per-Deletion Billing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bill each verified deletion per bureau at the client's frozen per-item-type price, on one invoice per dispute round, with reinsertion credits and a separately billed, release-gated credit audit fee.

**Architecture:** Pure decision modules (`fee-terms`, `deletion-matching`, `deletion-charge-status`, `round-invoice`, `reinsertion-window`, `billing-readiness`) hold every rule and are unit-tested without a database. Thin stores (`*-store.ts`, `deletion-detection.ts`, `reinsertion-check.ts`) load facts, call the pure modules, and write inside transactions with audit-log rows, following `src/lib/billing-store.ts`. Route handlers authorize with `requireCapability` and call one store function each.

**Tech Stack:** Next.js 16 route handlers, Drizzle ORM 0.45 on Neon Postgres, zod 4, Vitest + Testing Library, Cloudflare R2 (`src/lib/r2-storage.ts`).

**Spec:** `docs/superpowers/specs/2026-11-27-per-deletion-billing-design.md` (read it in full, including "Implementation notes", before starting any task).

## Global Constraints

- All money is integer cents. Never use floats for money.
- JSON columns are `text` holding JSON, validated with zod on read and write. The schema does not use `jsonb`.
- Ids are `randomUUID()` text. New tables have `created_at` and `updated_at` (`defaultNow().notNull()`).
- Every billing state change writes a `payment_audit_log` row in the same transaction.
- Store functions return typed results: `{ result: 'created' | 'updated' | ... }` or `{ result: 'rejected'; status; code; error }`, as `billing-store.ts` does. They never throw for expected refusals.
- Routes use `requireCapability` + `capabilityDeniedResponse`. Capabilities: `billing:system` for fee schedules; `billing:client` for client fee terms, deletion charges, round invoices and reinsertion; `disputes:write` for parser review; `clients:write` for releasing audit reports.
- Matching and proof always read parsed values from `credit_accounts` / `negative_items`, never staff-edited values (Phase 4 adds corrections as a separate layer).
- Migrations are generated with `npm run db:generate`, then hand-edited where this plan says. Apply them only to a local or development database with `npm run db:migrate`. **Never run a migration or a write script against production.**
- Item types: `late_payment`, `collection`, `charge_off`, `repossession`, `foreclosure`, `bankruptcy`, `judgment`, `tax_lien`, `inquiry`, `other`.
- Bureaus for charges: `transunion`, `experian`, `equifax` only.
- Reinsertion window: 6 calendar months from the invoice's issue date, using `addCalendarMonths` from `src/lib/billing-readiness.ts`.
- Invoice line description format: `<Creditor>, <item type label>, <Bureau name>`, for example `Midland Credit, Collection, Experian`.
- Run the touched test files after every step that changes code, and `npm run typecheck && npm run lint` before every commit. Run `npm run validate` at the end of Tasks 6, 12 and 18.
- Conventional Commits. End every commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## File map

| File | Responsibility |
|---|---|
| `db/schema.ts` | New enums and tables; column type changes |
| `drizzle/0055_billing_enums.sql` | Enum conversion with an in-migration guard against unknown values |
| `drizzle/0056_per_deletion_billing.sql` | New tables, columns, indexes, backfills |
| `scripts/billing-enum-precheck.ts` | Lists out-of-enum values in a database before migrating |
| `src/lib/enum-precheck.ts` | Pure helper used by the script |
| `src/lib/fee-terms.ts` | Price JSON schema, price lookup, agreement price table |
| `src/lib/fee-schedule-store.ts` | Fee schedule draft / edit / activate |
| `src/lib/client-fee-terms-store.ts` | Client terms draft / edit / attach to agreement / lock |
| `src/lib/deletion-matching.ts` | Pure matcher and classification |
| `src/lib/deletion-charge-status.ts` | Pure status transition rules |
| `src/lib/deletion-detection.ts` | Loads facts, runs the matcher, writes charges |
| `src/lib/deletion-charge-store.ts` | Verify / reject / letter proof |
| `src/lib/round-invoice.ts` | Pure line composition with credits |
| `src/lib/round-invoice-store.ts` | Draft, issue, and void release for round invoices |
| `src/lib/reinsertion-window.ts` | Pure 6-month window rule |
| `src/lib/reinsertion-check.ts` | Flags reinserted charges; confirm / dismiss / settle |
| `src/lib/post-import-billing.ts` | One entry point run after a report is approved |
| `src/lib/billing-readiness.ts` | Line-based pay-per-delete rule |
| `src/lib/billing-facts.ts` | Engagement-type qualifying event; invoice line facts |
| `src/lib/billing-store.ts` | Audit invoice line; void releases charges |
| API routes | Listed in each task |
| `src/components/workspace/client-detail/billing/*` | Staff billing panels |
| `src/components/admin/FeeScheduleEditor.tsx` | Settings editor |
| `src/components/portal/PortalInvoices.tsx` | Client invoice view |
| `docs/adr/0006-bill-deletions-per-bureau.md`, `CONTEXT.md` | Decision record and glossary |

---

### Task 1: Convert the status columns billing depends on to enums

**Files:**
- Create: `src/lib/enum-precheck.ts`, `src/lib/__tests__/enum-precheck.test.ts`, `scripts/billing-enum-precheck.ts`
- Modify: `db/schema.ts` (`negative_items.item_type`, `dispute_outcomes.outcome`, `client_billing_profiles.billing_status`)
- Create: `drizzle/0055_billing_enums.sql` (generated, then edited)

**Interfaces:**
- Produces: `negativeItemTypeEnum`, `disputeOutcomeEnum`, `billingStatusEnum` exported from `db/schema.ts`; type `NegativeItemType = (typeof negativeItemTypeEnum.enumValues)[number]`, also exported from `db/schema.ts`.
- Produces: `findOutOfEnumValues(values: Array<string | null>, allowed: readonly string[]): string[]`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest';
import { findOutOfEnumValues } from '@/lib/enum-precheck';

describe('findOutOfEnumValues', () => {
  it('returns each unknown value once, sorted, ignoring nulls', () => {
    expect(findOutOfEnumValues(['collection', 'medical', null, 'medical', 'Charge Off'], ['collection', 'charge_off']))
      .toEqual(['Charge Off', 'medical']);
  });

  it('returns an empty list when every value is allowed', () => {
    expect(findOutOfEnumValues(['active', 'paused'], ['active', 'paused', 'cancelled'])).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/enum-precheck.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement the helper and the script**

`src/lib/enum-precheck.ts`:

```ts
export function findOutOfEnumValues(values: Array<string | null>, allowed: readonly string[]): string[] {
  const allowedSet = new Set(allowed);
  const unknown = new Set<string>();
  for (const value of values) {
    if (value !== null && !allowedSet.has(value)) unknown.add(value);
  }
  return [...unknown].sort();
}
```

`scripts/billing-enum-precheck.ts` (read-only; prints a report, exits 1 when anything is unknown):

```ts
import { sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { findOutOfEnumValues } from '@/lib/enum-precheck';

const CHECKS = [
  { table: 'negative_items', column: 'item_type', allowed: ['late_payment', 'collection', 'charge_off', 'repossession', 'foreclosure', 'bankruptcy', 'judgment', 'tax_lien', 'inquiry', 'other'] },
  { table: 'dispute_outcomes', column: 'outcome', allowed: ['deleted', 'verified', 'updated', 'no_response', 'frivolous'] },
  { table: 'client_billing_profiles', column: 'billing_status', allowed: ['active', 'paused', 'cancelled'] },
] as const;

async function main() {
  let failed = false;
  for (const check of CHECKS) {
    const result = await db.execute(sql.raw(`SELECT DISTINCT ${check.column} AS value FROM ${check.table}`));
    const values = (result.rows as Array<{ value: string | null }>).map((row) => row.value);
    const unknown = findOutOfEnumValues(values, check.allowed);
    console.log(`${check.table}.${check.column}: ${unknown.length === 0 ? 'ok' : `UNKNOWN ${JSON.stringify(unknown)}`}`);
    if (unknown.length > 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

void main();
```

Before writing the script, check how other `scripts/*.ts` files load env and call `db.execute` (for example `scripts/audit-deprecated-letter-templates.ts`), and match that. If `db.execute` returns rows directly rather than `{ rows }`, adjust.

- [ ] **Step 4: Run the test**

Run: `npx vitest run src/lib/__tests__/enum-precheck.test.ts`
Expected: PASS.

- [ ] **Step 5: Change the schema**

In `db/schema.ts`, next to the other enums:

```ts
export const negativeItemTypeEnum = pgEnum('negative_item_type', [
  'late_payment', 'collection', 'charge_off', 'repossession', 'foreclosure',
  'bankruptcy', 'judgment', 'tax_lien', 'inquiry', 'other',
]);
export type NegativeItemType = (typeof negativeItemTypeEnum.enumValues)[number];
export const disputeOutcomeEnum = pgEnum('dispute_outcome', ['deleted', 'verified', 'updated', 'no_response', 'frivolous']);
export const billingStatusEnum = pgEnum('billing_status', ['active', 'paused', 'cancelled']);
```

Then change the three columns:

```ts
itemType: negativeItemTypeEnum('item_type').notNull(),          // negative_items
outcome: disputeOutcomeEnum('outcome').notNull(),               // dispute_outcomes
billingStatus: billingStatusEnum('billing_status').default('active'), // client_billing_profiles
```

- [ ] **Step 6: Fix every write site the typecheck reports**

Run: `npm run typecheck`
Expected: errors where parsers and routes write strings into these columns. At each one, narrow the value. For parser output, add `toNegativeItemType(value: string): NegativeItemType` in `src/lib/enum-precheck.ts`, which returns the value when it is in `negativeItemTypeEnum.enumValues` and `'other'` otherwise, with a unit test for both cases. For route input, validate with `z.enum(disputeOutcomeEnum.enumValues)` and return 400 on failure. Repeat until typecheck passes.

- [ ] **Step 7: Generate and edit the migration**

Run: `npm run db:generate` and rename the new file to `drizzle/0055_billing_enums.sql`, keeping `drizzle/meta/_journal.json` in step (if the repo's `db:repair-migrations` script documents a renaming procedure, follow it instead). Then edit the SQL so each column conversion is guarded and cast:

```sql
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM negative_items WHERE item_type NOT IN ('late_payment','collection','charge_off','repossession','foreclosure','bankruptcy','judgment','tax_lien','inquiry','other')) THEN
    RAISE EXCEPTION 'negative_items.item_type has values outside negative_item_type; run scripts/billing-enum-precheck.ts';
  END IF;
  IF EXISTS (SELECT 1 FROM dispute_outcomes WHERE outcome NOT IN ('deleted','verified','updated','no_response','frivolous')) THEN
    RAISE EXCEPTION 'dispute_outcomes.outcome has values outside dispute_outcome; run scripts/billing-enum-precheck.ts';
  END IF;
  IF EXISTS (SELECT 1 FROM client_billing_profiles WHERE billing_status IS NOT NULL AND billing_status NOT IN ('active','paused','cancelled')) THEN
    RAISE EXCEPTION 'client_billing_profiles.billing_status has values outside billing_status; run scripts/billing-enum-precheck.ts';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "negative_items" ALTER COLUMN "item_type" SET DATA TYPE "public"."negative_item_type" USING "item_type"::"public"."negative_item_type";
--> statement-breakpoint
ALTER TABLE "dispute_outcomes" ALTER COLUMN "outcome" SET DATA TYPE "public"."dispute_outcome" USING "outcome"::"public"."dispute_outcome";
--> statement-breakpoint
ALTER TABLE "client_billing_profiles" ALTER COLUMN "billing_status" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "client_billing_profiles" ALTER COLUMN "billing_status" SET DATA TYPE "public"."billing_status" USING "billing_status"::"public"."billing_status";
--> statement-breakpoint
ALTER TABLE "client_billing_profiles" ALTER COLUMN "billing_status" SET DEFAULT 'active';
```

Keep the `CREATE TYPE` statements drizzle generated, above the `DO` block.

- [ ] **Step 8: Run the precheck and migration locally**

Run (local/dev database only): `npx tsx scripts/billing-enum-precheck.ts`
Expected: `ok` for all three. If any value is unknown, stop and report the values to the owner. Do not add a mapping without their decision.
Then: `npm run db:migrate`
Expected: migration applies.

- [ ] **Step 9: Run the test suite parts that touch these tables and commit**

Run: `npx vitest run src/lib src/__tests__/api/admin` then `npm run typecheck && npm run lint`
Expected: PASS.

```bash
git add db/schema.ts drizzle src/lib/enum-precheck.ts src/lib/__tests__/enum-precheck.test.ts scripts/billing-enum-precheck.ts
git add -u src
git commit -m "feat(billing): convert item type, dispute outcome and billing status to enums"
```

---

### Task 2: Billing tables, columns and backfills

**Files:**
- Modify: `db/schema.ts`
- Create: `drizzle/0056_per_deletion_billing.sql` (generated, then edited)
- Create: `src/__tests__/db/per-deletion-billing-schema.test.ts`

**Interfaces:**
- Produces tables: `feeSchedules`, `feeScheduleItems`, `clientFeeTerms`, `deletionCharges`, `invoiceLineItems`; enums `specificBureauEnum`, `feeChargeKindEnum`, `deletionChargeStatusEnum`, `deletionProofKindEnum`, `invoiceLineKindEnum`, `feeScheduleStatusEnum`, `clientFeeTermsStatusEnum`, `auditReleaseStatusEnum`; types `DeletionChargeStatus`, `InvoiceLineKind`, `SpecificBureau` (re-export the existing `SpecificBureau` type from `src/lib/tradeline-matching.ts` rather than defining a second one).
- Produces columns: `invoices.disputeRound`, `invoices.issuedAt`; `auditReports.serviceEngagementId`, `releaseStatus`, `releasedById`, `releasedAt`.

- [ ] **Step 1: Write the failing schema test**

This test pins the names later tasks rely on and the index names the stores catch:

```ts
import { describe, expect, it } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { clientFeeTerms, deletionCharges, feeScheduleItems, feeSchedules, invoiceLineItems, invoices, auditReports } from '@/db/schema';

const indexNames = (table: Parameters<typeof getTableConfig>[0]) => getTableConfig(table).indexes.map((index) => index.config.name);

describe('per-deletion billing schema', () => {
  it('names the uniqueness rules the stores rely on', () => {
    expect(indexNames(deletionCharges)).toContain('deletion_charges_one_live_per_tradeline');
    expect(indexNames(invoices)).toContain('invoices_one_live_per_round');
    expect(indexNames(feeSchedules)).toContain('fee_schedules_one_active');
    expect(indexNames(feeScheduleItems)).toContain('fee_schedule_items_unique_price');
    expect(indexNames(clientFeeTerms)).toContain('client_fee_terms_one_current_per_engagement');
  });

  it('has the columns later tasks read', () => {
    const columns = (table: Parameters<typeof getTableConfig>[0]) => getTableConfig(table).columns.map((column) => column.name);
    expect(columns(deletionCharges)).toEqual(expect.arrayContaining([
      'tradeline_identity', 'status', 'proof_kind', 'baseline_report_id', 'proof_report_id', 'proof_document_url',
      'match_confidence', 'match_signals', 'invoice_line_item_id', 'reinsertion_flagged_at', 'credit_line_item_id', 'refund_payment_id',
    ]));
    expect(columns(invoiceLineItems)).toEqual(expect.arrayContaining(['invoice_id', 'kind', 'amount_cents', 'deletion_charge_id']));
    expect(columns(invoices)).toEqual(expect.arrayContaining(['dispute_round', 'issued_at']));
    expect(columns(auditReports)).toEqual(expect.arrayContaining(['service_engagement_id', 'release_status', 'released_at']));
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/__tests__/db/per-deletion-billing-schema.test.ts`
Expected: FAIL, exports missing.

- [ ] **Step 3: Add the schema**

In `db/schema.ts`, after the billing tables (after `paymentAuditLog`). `invoiceLineItems` and `deletionCharges` reference each other, so use `(): AnyPgColumn =>` on one side as the file already does for `resultsVerificationReportId`.

```ts
export const specificBureauEnum = pgEnum('specific_bureau', ['transunion', 'experian', 'equifax']);
export const feeChargeKindEnum = pgEnum('fee_charge_kind', ['deletion', 'credit_audit']);
export const feeScheduleStatusEnum = pgEnum('fee_schedule_status', ['draft', 'active', 'retired']);
export const clientFeeTermsStatusEnum = pgEnum('client_fee_terms_status', ['draft', 'locked', 'superseded']);
export const deletionChargeStatusEnum = pgEnum('deletion_charge_status', ['detected', 'needs_review', 'verified', 'rejected', 'invoiced', 'reversed', 'waived']);
export type DeletionChargeStatus = (typeof deletionChargeStatusEnum.enumValues)[number];
export const deletionProofKindEnum = pgEnum('deletion_proof_kind', ['report_absence', 'bureau_letter']);
export const invoiceLineKindEnum = pgEnum('invoice_line_kind', ['deletion', 'credit_audit', 'reinsertion_credit', 'legacy']);
export type InvoiceLineKind = (typeof invoiceLineKindEnum.enumValues)[number];
export const auditReleaseStatusEnum = pgEnum('audit_release_status', ['draft', 'released']);

export const feeSchedules = pgTable('fee_schedules', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  version: integer('version').notNull(),
  status: feeScheduleStatusEnum('status').default('draft').notNull(),
  activatedAt: timestamp('activated_at'),
  createdById: text('created_by_id').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('fee_schedules_one_active').on(table.status).where(sql`${table.status} = 'active'`),
  uniqueIndex('fee_schedules_version_unique').on(table.version),
]);

export const feeScheduleItems = pgTable('fee_schedule_items', {
  id: text('id').primaryKey(),
  feeScheduleId: text('fee_schedule_id').notNull().references(() => feeSchedules.id, { onDelete: 'cascade' }),
  chargeKind: feeChargeKindEnum('charge_kind').notNull(),
  itemType: negativeItemTypeEnum('item_type'),
  amountCents: integer('amount_cents').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  uniqueIndex('fee_schedule_items_unique_price').on(table.feeScheduleId, table.chargeKind, table.itemType),
  check('fee_schedule_items_amount_positive', sql`${table.amountCents} > 0`),
  check('fee_schedule_items_item_type_matches_kind', sql`(${table.chargeKind} = 'deletion') = (${table.itemType} IS NOT NULL)`),
]);

export const clientFeeTerms = pgTable('client_fee_terms', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  serviceEngagementId: text('service_engagement_id').notNull().references(() => serviceEngagements.id, { onDelete: 'cascade' }),
  sourceFeeScheduleId: text('source_fee_schedule_id').references(() => feeSchedules.id, { onDelete: 'set null' }),
  sourceFeeScheduleVersion: integer('source_fee_schedule_version'),
  prices: text('prices').notNull(),
  status: clientFeeTermsStatusEnum('status').default('draft').notNull(),
  lockedAt: timestamp('locked_at'),
  clientAgreementId: text('client_agreement_id').references(() => clientAgreements.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('client_fee_terms_clientId_idx').on(table.clientId),
  uniqueIndex('client_fee_terms_one_current_per_engagement').on(table.serviceEngagementId).where(sql`${table.status} <> 'superseded'`),
]);

export const invoiceLineItems = pgTable('invoice_line_items', {
  id: text('id').primaryKey(),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'restrict' }),
  kind: invoiceLineKindEnum('kind').notNull(),
  description: text('description').notNull(),
  amountCents: integer('amount_cents').notNull(),
  deletionChargeId: text('deletion_charge_id').references((): AnyPgColumn => deletionCharges.id, { onDelete: 'restrict' }),
  servicesRenderedEventId: text('services_rendered_event_id').references(() => servicesRenderedEvents.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('invoice_line_items_invoiceId_idx').on(table.invoiceId),
  check('invoice_line_items_sign', sql`(${table.kind} = 'reinsertion_credit' AND ${table.amountCents} < 0) OR (${table.kind} <> 'reinsertion_credit' AND ${table.amountCents} > 0)`),
]);

export const deletionCharges = pgTable('deletion_charges', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'restrict' }),
  serviceEngagementId: text('service_engagement_id').notNull().references(() => serviceEngagements.id, { onDelete: 'restrict' }),
  negativeItemId: text('negative_item_id').references(() => negativeItems.id, { onDelete: 'set null' }),
  bureau: specificBureauEnum('bureau').notNull(),
  tradelineIdentity: text('tradeline_identity').notNull(),
  disputeId: text('dispute_id').references(() => disputes.id, { onDelete: 'set null' }),
  disputeRound: integer('dispute_round').notNull(),
  itemType: negativeItemTypeEnum('item_type').notNull(),
  creditorName: text('creditor_name').notNull(),
  accountNumberMasked: text('account_number_masked'),
  amountCents: integer('amount_cents').notNull(),
  status: deletionChargeStatusEnum('status').notNull(),
  proofKind: deletionProofKindEnum('proof_kind').notNull(),
  baselineReportId: text('baseline_report_id').references(() => creditReports.id, { onDelete: 'set null' }),
  proofReportId: text('proof_report_id').references(() => creditReports.id, { onDelete: 'set null' }),
  proofDocumentUrl: text('proof_document_url'),
  proofDocumentName: text('proof_document_name'),
  matchConfidence: integer('match_confidence'),
  matchSignals: text('match_signals'),
  detectedAt: timestamp('detected_at').notNull(),
  verifiedById: text('verified_by_id').references(() => user.id, { onDelete: 'set null' }),
  verifiedAt: timestamp('verified_at'),
  rejectedById: text('rejected_by_id').references(() => user.id, { onDelete: 'set null' }),
  rejectionReason: text('rejection_reason'),
  invoiceLineItemId: text('invoice_line_item_id').references((): AnyPgColumn => invoiceLineItems.id, { onDelete: 'set null' }),
  reinsertionFlaggedAt: timestamp('reinsertion_flagged_at'),
  reinsertionReportId: text('reinsertion_report_id').references(() => creditReports.id, { onDelete: 'set null' }),
  reversedById: text('reversed_by_id').references(() => user.id, { onDelete: 'set null' }),
  reversedAt: timestamp('reversed_at'),
  reversalReason: text('reversal_reason'),
  creditLineItemId: text('credit_line_item_id').references((): AnyPgColumn => invoiceLineItems.id, { onDelete: 'set null' }),
  refundPaymentId: text('refund_payment_id').references(() => invoicePayments.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('deletion_charges_clientId_idx').on(table.clientId),
  index('deletion_charges_engagement_status_idx').on(table.serviceEngagementId, table.status),
  uniqueIndex('deletion_charges_one_live_per_tradeline')
    .on(table.serviceEngagementId, table.tradelineIdentity)
    .where(sql`${table.status} <> 'rejected'`),
  check('deletion_charges_amount_positive', sql`${table.amountCents} > 0`),
]);
```

`deletion_charges` uses `onDelete: 'restrict'` for client and engagement: a billing record must not vanish with a cascade.

Add to `invoices`:

```ts
disputeRound: integer('dispute_round'),
issuedAt: timestamp('issued_at'),
```

and to its index list:

```ts
uniqueIndex('invoices_one_live_per_round')
  .on(table.serviceEngagementId, table.disputeRound)
  .where(sql`${table.disputeRound} IS NOT NULL AND ${table.status} <> 'void'`),
```

Add to `auditReports`:

```ts
serviceEngagementId: text('service_engagement_id').references(() => serviceEngagements.id, { onDelete: 'set null' }),
releaseStatus: auditReleaseStatusEnum('release_status').default('draft').notNull(),
releasedById: text('released_by_id').references(() => user.id, { onDelete: 'set null' }),
releasedAt: timestamp('released_at'),
```

- [ ] **Step 4: Run the schema test**

Run: `npx vitest run src/__tests__/db/per-deletion-billing-schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Generate and edit the migration**

Run `npm run db:generate`, name the file `drizzle/0056_per_deletion_billing.sql`. Append the backfills:

```sql
--> statement-breakpoint
UPDATE "audit_reports" SET "release_status" = 'released', "released_at" = COALESCE("generated_at", "created_at", now());
--> statement-breakpoint
UPDATE "invoices" SET "issued_at" = "created_at" WHERE "status" <> 'draft' AND "issued_at" IS NULL;
--> statement-breakpoint
INSERT INTO "invoice_line_items" ("id", "invoice_id", "kind", "description", "amount_cents", "services_rendered_event_id", "created_at")
SELECT gen_random_uuid()::text, i."id", 'legacy', COALESCE(NULLIF(i."description", ''), 'Services rendered'), i."amount", i."services_rendered_event_id", COALESCE(i."created_at", now())
FROM "invoices" i
WHERE i."amount" > 0
  AND NOT EXISTS (SELECT 1 FROM "invoice_line_items" l WHERE l."invoice_id" = i."id");
```

The `release_status` default is `'draft'`, so existing rows get `draft` before the `UPDATE` releases them. That matches the spec: existing reports are already visible to clients.

- [ ] **Step 6: Apply locally and commit**

Run (local/dev only): `npm run db:migrate`, then `npm run typecheck && npm run lint`.

```bash
git add db/schema.ts drizzle src/__tests__/db/per-deletion-billing-schema.test.ts
git commit -m "feat(billing): add fee schedules, client fee terms, deletion charges and invoice lines"
```

---

### Task 3: Fee terms module

**Files:**
- Create: `src/lib/fee-terms.ts`, `src/lib/__tests__/fee-terms.test.ts`

**Interfaces:**
- Consumes: `NegativeItemType`, `negativeItemTypeEnum` from `@/db/schema`.
- Produces:
  - `feePricesSchema` (zod) and type `FeePrices = { deletion: Partial<Record<NegativeItemType, number>> & { other: number }; credit_audit?: number }`
  - `parseFeePrices(json: string): FeePrices` (throws `FeeTermsError` on invalid JSON or shape)
  - `deletionPriceFor(prices: FeePrices, itemType: NegativeItemType): number`
  - `flatDeletionPrices(amountCents: number): FeePrices`
  - `ITEM_TYPE_LABEL: Record<NegativeItemType, string>`
  - `renderPriceTable(prices: FeePrices): string[]` (plain-text lines for `fee_terms_snapshot`)
  - `priceTableHtml(prices: FeePrices): string`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest';
import { deletionPriceFor, flatDeletionPrices, parseFeePrices, priceTableHtml, renderPriceTable } from '@/lib/fee-terms';

const prices = { deletion: { collection: 15000, charge_off: 20000, other: 10000 }, credit_audit: 9900 };

describe('fee terms', () => {
  it('parses valid prices and rejects bad ones', () => {
    expect(parseFeePrices(JSON.stringify(prices))).toEqual(prices);
    expect(() => parseFeePrices('{"deletion":{"collection":150}}')).toThrow(/other/);
    expect(() => parseFeePrices('{"deletion":{"other":-1}}')).toThrow();
    expect(() => parseFeePrices('{"deletion":{"other":10.5}}')).toThrow();
    expect(() => parseFeePrices('{"deletion":{"other":100,"medical":5}}')).toThrow();
    expect(() => parseFeePrices('not json')).toThrow();
  });

  it('prices an item by type and falls back to other', () => {
    expect(deletionPriceFor(prices, 'charge_off')).toBe(20000);
    expect(deletionPriceFor(prices, 'repossession')).toBe(10000);
  });

  it('builds flat prices for legacy single-amount agreements', () => {
    expect(flatDeletionPrices(12500)).toEqual({ deletion: { other: 12500 } });
  });

  it('renders a readable table with the fallback last and the audit fee', () => {
    expect(renderPriceTable(prices)).toEqual([
      'Collection deletion, per bureau: $150.00',
      'Charge-off deletion, per bureau: $200.00',
      'Any other item deletion, per bureau: $100.00',
      'Credit audit: $99.00',
    ]);
  });

  it('escapes nothing it does not need to and returns a table', () => {
    expect(priceTableHtml(prices)).toContain('<table');
    expect(priceTableHtml(prices)).toContain('$150.00');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/fee-terms.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

```ts
import { z } from 'zod';
import { negativeItemTypeEnum, type NegativeItemType } from '@/db/schema';

const cents = z.number().int().positive();
const SPECIFIC_TYPES = negativeItemTypeEnum.enumValues.filter((type) => type !== 'other');

export const feePricesSchema = z.object({
  deletion: z.object({
    ...Object.fromEntries(SPECIFIC_TYPES.map((type) => [type, cents.optional()])),
    other: cents,
  }).strict(),
  credit_audit: cents.optional(),
}).strict();

export type FeePrices = {
  deletion: Partial<Record<NegativeItemType, number>> & { other: number };
  credit_audit?: number;
};

export class FeeTermsError extends Error {}

export function parseFeePrices(json: string): FeePrices {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new FeeTermsError('Fee prices are not valid JSON');
  }
  const parsed = feePricesSchema.safeParse(raw);
  if (!parsed.success) throw new FeeTermsError(`Fee prices are invalid: ${parsed.error.message}`);
  return parsed.data as FeePrices;
}

export function deletionPriceFor(prices: FeePrices, itemType: NegativeItemType): number {
  return prices.deletion[itemType] ?? prices.deletion.other;
}

export function flatDeletionPrices(amountCents: number): FeePrices {
  return { deletion: { other: amountCents } };
}

export const ITEM_TYPE_LABEL: Record<NegativeItemType, string> = {
  late_payment: 'Late payment',
  collection: 'Collection',
  charge_off: 'Charge-off',
  repossession: 'Repossession',
  foreclosure: 'Foreclosure',
  bankruptcy: 'Bankruptcy',
  judgment: 'Judgment',
  tax_lien: 'Tax lien',
  inquiry: 'Inquiry',
  other: 'Other',
};

function money(amountCents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amountCents / 100);
}

export function renderPriceTable(prices: FeePrices): string[] {
  const lines = SPECIFIC_TYPES
    .filter((type) => prices.deletion[type] !== undefined)
    .map((type) => `${ITEM_TYPE_LABEL[type]} deletion, per bureau: ${money(prices.deletion[type]!)}`);
  lines.push(`Any other item deletion, per bureau: ${money(prices.deletion.other)}`);
  if (prices.credit_audit !== undefined) lines.push(`Credit audit: ${money(prices.credit_audit)}`);
  return lines;
}

export function priceTableHtml(prices: FeePrices): string {
  const rows = renderPriceTable(prices).map((line) => {
    const index = line.lastIndexOf(': ');
    return `<tr><td>${line.slice(0, index)}</td><td style="text-align:right">${line.slice(index + 2)}</td></tr>`;
  });
  return `<table style="width:100%;border-collapse:collapse">${rows.join('')}</table>`;
}
```

Labels contain no HTML, so no escaping is needed. If a label is ever made editable, escape it with `escapeHtml` from `src/lib/agreement-content.ts`.

- [ ] **Step 4: Run the test**

Run: `npx vitest run src/lib/__tests__/fee-terms.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/fee-terms.ts src/lib/__tests__/fee-terms.test.ts
git commit -m "feat(billing): add per-item fee terms parsing, lookup and rendering"
```

---

### Task 4: Fee schedule store and routes

**Files:**
- Create: `src/lib/fee-schedule-store.ts`, `src/lib/__tests__/fee-schedule-store.test.ts`
- Create: `src/app/api/workspace/billing/fee-schedules/route.ts` (GET, POST)
- Create: `src/app/api/workspace/billing/fee-schedules/[id]/route.ts` (PUT prices, POST activate)
- Create: `src/__tests__/api/admin/fee-schedules.test.ts`

**Interfaces:**
- Consumes: `FeePrices`, `feePricesSchema` (Task 3).
- Produces:
  - `listFeeSchedules(): Promise<Array<{ id; name; version; status; activatedAt; prices: FeePrices }>>`
  - `createDraftSchedule(input: { name: string; prices: FeePrices; actorUserId: string; now: Date }): Promise<{ result: 'created'; id: string; version: number }>`
  - `updateDraftPrices(input: { id: string; prices: FeePrices; now: Date }): Promise<{ result: 'updated' } | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'NOT_DRAFT'; error: string }>`
  - `activateSchedule(input: { id: string; actorUserId: string; now: Date }): Promise<{ result: 'activated' } | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'NOT_DRAFT'; error: string }>`
  - `loadActiveSchedule(): Promise<{ id: string; version: number; prices: FeePrices } | null>`
  - Pure helper `pricesToItems(prices: FeePrices): Array<{ chargeKind: 'deletion' | 'credit_audit'; itemType: NegativeItemType | null; amountCents: number }>` and its inverse `itemsToPrices(items): FeePrices`.

- [ ] **Step 1: Write the failing tests**

Store test, pure helpers only (the DB-touching functions are covered by route tests with a mocked store):

```ts
import { describe, expect, it } from 'vitest';
import { itemsToPrices, pricesToItems } from '@/lib/fee-schedule-store';

describe('fee schedule item mapping', () => {
  it('round-trips prices through rows', () => {
    const prices = { deletion: { collection: 15000, other: 10000 }, credit_audit: 9900 };
    const items = pricesToItems(prices);
    expect(items).toEqual(expect.arrayContaining([
      { chargeKind: 'deletion', itemType: 'collection', amountCents: 15000 },
      { chargeKind: 'deletion', itemType: 'other', amountCents: 10000 },
      { chargeKind: 'credit_audit', itemType: null, amountCents: 9900 },
    ]));
    expect(itemsToPrices(items)).toEqual(prices);
  });
});
```

Route test:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { adminUser } from '@/__tests__/fixtures/capability';

const requireCapabilityMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => ({
  listFeeSchedules: vi.fn(), createDraftSchedule: vi.fn(), updateDraftPrices: vi.fn(), activateSchedule: vi.fn(),
}));

vi.mock('@/lib/admin-session', () => ({ requireCapability: requireCapabilityMock }));
vi.mock('@/lib/fee-schedule-store', () => storeMock);
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }));

describe('fee schedule routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    requireCapabilityMock.mockResolvedValue(adminUser);
  });

  it('refuses without billing:system', async () => {
    requireCapabilityMock.mockResolvedValue(null);
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/route');
    const response = await POST(new NextRequest('http://localhost/x', { method: 'POST', body: '{}' }));
    expect(requireCapabilityMock).toHaveBeenCalledWith('billing:system');
    expect(response.status).toBe(403);
    expect(storeMock.createDraftSchedule).not.toHaveBeenCalled();
  });

  it('rejects prices without an other price', async () => {
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ name: 'Standard', prices: { deletion: { collection: 15000 } } }),
    }));
    expect(response.status).toBe(400);
    expect(storeMock.createDraftSchedule).not.toHaveBeenCalled();
  });

  it('creates a draft', async () => {
    storeMock.createDraftSchedule.mockResolvedValue({ result: 'created', id: 's-1', version: 2 });
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/route');
    const response = await POST(new NextRequest('http://localhost/x', {
      method: 'POST',
      body: JSON.stringify({ name: 'Standard', prices: { deletion: { other: 10000 } } }),
    }));
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: 's-1', version: 2 });
  });

  it('maps NOT_DRAFT to 409 on activate', async () => {
    storeMock.activateSchedule.mockResolvedValue({ result: 'rejected', status: 409, code: 'NOT_DRAFT', error: 'Only a draft can be activated' });
    const { POST } = await import('@/app/api/workspace/billing/fee-schedules/[id]/route');
    const response = await POST(
      new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ action: 'activate' }) }),
      { params: Promise.resolve({ id: 's-1' }) },
    );
    expect(response.status).toBe(409);
  });
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/lib/__tests__/fee-schedule-store.test.ts src/__tests__/api/admin/fee-schedules.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the store**

```ts
import { randomUUID } from 'crypto';
import { and, desc, eq, max } from 'drizzle-orm';
import { db } from '@/db/client';
import { feeScheduleItems, feeSchedules, type NegativeItemType } from '@/db/schema';
import type { FeePrices } from '@/lib/fee-terms';

type ItemRow = { chargeKind: 'deletion' | 'credit_audit'; itemType: NegativeItemType | null; amountCents: number };

export function pricesToItems(prices: FeePrices): ItemRow[] {
  const rows: ItemRow[] = Object.entries(prices.deletion).map(([itemType, amountCents]) => ({
    chargeKind: 'deletion', itemType: itemType as NegativeItemType, amountCents: amountCents as number,
  }));
  if (prices.credit_audit !== undefined) rows.push({ chargeKind: 'credit_audit', itemType: null, amountCents: prices.credit_audit });
  return rows;
}

export function itemsToPrices(items: ItemRow[]): FeePrices {
  const deletion: Record<string, number> = {};
  let creditAudit: number | undefined;
  for (const item of items) {
    if (item.chargeKind === 'credit_audit') creditAudit = item.amountCents;
    else if (item.itemType) deletion[item.itemType] = item.amountCents;
  }
  return { deletion: deletion as FeePrices['deletion'], ...(creditAudit !== undefined ? { credit_audit: creditAudit } : {}) };
}

async function itemsFor(scheduleId: string): Promise<ItemRow[]> {
  return db
    .select({ chargeKind: feeScheduleItems.chargeKind, itemType: feeScheduleItems.itemType, amountCents: feeScheduleItems.amountCents })
    .from(feeScheduleItems)
    .where(eq(feeScheduleItems.feeScheduleId, scheduleId));
}

export async function listFeeSchedules() {
  const schedules = await db.select().from(feeSchedules).orderBy(desc(feeSchedules.version));
  return Promise.all(schedules.map(async (schedule) => ({
    id: schedule.id,
    name: schedule.name,
    version: schedule.version,
    status: schedule.status,
    activatedAt: schedule.activatedAt,
    prices: itemsToPrices(await itemsFor(schedule.id)),
  })));
}

export async function loadActiveSchedule() {
  const [schedule] = await db.select().from(feeSchedules).where(eq(feeSchedules.status, 'active')).limit(1);
  if (!schedule) return null;
  return { id: schedule.id, version: schedule.version, prices: itemsToPrices(await itemsFor(schedule.id)) };
}

export async function createDraftSchedule(input: { name: string; prices: FeePrices; actorUserId: string; now: Date }) {
  return db.transaction(async (tx) => {
    const [{ value }] = await tx.select({ value: max(feeSchedules.version) }).from(feeSchedules);
    const version = (value ?? 0) + 1;
    const id = randomUUID();
    await tx.insert(feeSchedules).values({ id, name: input.name, version, status: 'draft', createdById: input.actorUserId, createdAt: input.now, updatedAt: input.now });
    await tx.insert(feeScheduleItems).values(pricesToItems(input.prices).map((item) => ({ id: randomUUID(), feeScheduleId: id, ...item, createdAt: input.now, updatedAt: input.now })));
    return { result: 'created' as const, id, version };
  });
}

export async function updateDraftPrices(input: { id: string; prices: FeePrices; now: Date }) {
  return db.transaction(async (tx) => {
    const [schedule] = await tx.select().from(feeSchedules).where(eq(feeSchedules.id, input.id)).limit(1).for('update');
    if (!schedule) return { result: 'rejected' as const, status: 404 as const, code: 'NOT_FOUND' as const, error: 'Fee schedule not found' };
    if (schedule.status !== 'draft') return { result: 'rejected' as const, status: 409 as const, code: 'NOT_DRAFT' as const, error: 'Only a draft fee schedule can be edited' };
    await tx.delete(feeScheduleItems).where(eq(feeScheduleItems.feeScheduleId, input.id));
    await tx.insert(feeScheduleItems).values(pricesToItems(input.prices).map((item) => ({ id: randomUUID(), feeScheduleId: input.id, ...item, createdAt: input.now, updatedAt: input.now })));
    await tx.update(feeSchedules).set({ updatedAt: input.now }).where(eq(feeSchedules.id, input.id));
    return { result: 'updated' as const };
  });
}

export async function activateSchedule(input: { id: string; actorUserId: string; now: Date }) {
  return db.transaction(async (tx) => {
    const [schedule] = await tx.select().from(feeSchedules).where(eq(feeSchedules.id, input.id)).limit(1).for('update');
    if (!schedule) return { result: 'rejected' as const, status: 404 as const, code: 'NOT_FOUND' as const, error: 'Fee schedule not found' };
    if (schedule.status !== 'draft') return { result: 'rejected' as const, status: 409 as const, code: 'NOT_DRAFT' as const, error: 'Only a draft fee schedule can be activated' };
    await tx.update(feeSchedules).set({ status: 'retired', updatedAt: input.now }).where(and(eq(feeSchedules.status, 'active')));
    await tx.update(feeSchedules).set({ status: 'active', activatedAt: input.now, updatedAt: input.now }).where(eq(feeSchedules.id, input.id));
    return { result: 'activated' as const };
  });
}
```

Check that `db` from `@/db/client` supports `transaction` (it is used in `billing-store.ts`, so it does). Record activation in admin activity with `recordAdminActivity` from `src/lib/admin-activity.ts`, matching how `billing-store.ts` calls it.

- [ ] **Step 4: Implement the routes**

`fee-schedules/route.ts`:

```ts
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { feePricesSchema, type FeePrices } from '@/lib/fee-terms';
import { createDraftSchedule, listFeeSchedules } from '@/lib/fee-schedule-store';

const forbidden = () => capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
const createSchema = z.object({ name: z.string().trim().min(1).max(120), prices: feePricesSchema });

export async function GET() {
  if (!await requireCapability('billing:system')) return forbidden();
  return NextResponse.json({ schedules: await listFeeSchedules() });
}

export async function POST(request: NextRequest) {
  const user = await requireCapability('billing:system');
  if (!user) return forbidden();
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid fee schedule', issues: parsed.error.issues }, { status: 400 });
  const created = await createDraftSchedule({ name: parsed.data.name, prices: parsed.data.prices as FeePrices, actorUserId: user.id, now: new Date() });
  return NextResponse.json({ id: created.id, version: created.version }, { status: 201 });
}
```

`fee-schedules/[id]/route.ts`: PUT `{ prices }` calls `updateDraftPrices`; POST `{ action: 'activate' }` calls `activateSchedule`. A `rejected` result returns `NextResponse.json({ code, error }, { status })`. Success returns 200 `{ ok: true }`.

- [ ] **Step 5: Run the tests**

Run: `npx vitest run src/lib/__tests__/fee-schedule-store.test.ts src/__tests__/api/admin/fee-schedules.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/lib/fee-schedule-store.ts src/lib/__tests__/fee-schedule-store.test.ts src/app/api/workspace/billing/fee-schedules src/__tests__/api/admin/fee-schedules.test.ts
git commit -m "feat(billing): add versioned fee schedules"
```

---

### Task 5: Client fee terms: draft, agreement, lock, legacy backfill

**Files:**
- Create: `src/lib/client-fee-terms-store.ts`, `src/lib/__tests__/client-fee-terms.test.ts`
- Create: `src/app/api/workspace/clients/[id]/fee-terms/route.ts` (GET, POST create draft, PUT edit draft)
- Modify: `src/app/api/workspace/agreements/route.ts` (send: attach terms, render table)
- Modify: `src/app/api/portal/agreement/sign/route.ts:203-216` (lock terms in the same flow)
- Create: `scripts/backfill-legacy-fee-terms.ts`
- Create: `src/__tests__/api/admin/client-fee-terms.test.ts`
- Modify: `src/__tests__/api/admin/agreements-create.test.ts`

**Interfaces:**
- Consumes: `loadActiveSchedule` (Task 4), `FeePrices`, `parseFeePrices`, `renderPriceTable`, `priceTableHtml`, `flatDeletionPrices` (Task 3).
- Produces:
  - `loadCurrentTerms(engagementId: string): Promise<{ id; status: 'draft' | 'locked'; prices: FeePrices; clientAgreementId: string | null } | null>`
  - `loadLockedPrices(engagementId: string): Promise<FeePrices | null>`
  - `createDraftTerms(input: { clientId; engagementId; now }): Promise<{ result: 'created'; id } | { result: 'rejected'; status: 404 | 409; code: 'ENGAGEMENT_NOT_FOUND' | 'NO_ACTIVE_SCHEDULE' | 'TERMS_EXIST'; error }>`
  - `updateDraftTerms(input: { engagementId; prices; now }): Promise<{ result: 'updated' } | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'LOCKED'; error }>`
  - `attachTermsToAgreement(tx, input: { engagementId; agreementId; now }): Promise<FeePrices | null>` (called inside the agreement-send transaction)
  - `lockTermsForAgreement(tx, input: { agreementId; now }): Promise<void>`
  - Pure `describeTermsForAgreement(prices: FeePrices): { text: string; html: string }`

- [ ] **Step 1: Write the failing pure test**

```ts
import { describe, expect, it } from 'vitest';
import { describeTermsForAgreement } from '@/lib/client-fee-terms-store';

describe('describeTermsForAgreement', () => {
  it('produces the snapshot text and the html table', () => {
    const result = describeTermsForAgreement({ deletion: { collection: 15000, other: 10000 } });
    expect(result.text).toBe('Pay-per-deletion fees, charged only after each deletion is verified:\nCollection deletion, per bureau: $150.00\nAny other item deletion, per bureau: $100.00');
    expect(result.html).toContain('<table');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/client-fee-terms.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the store**

Key rules, each a branch in the code:

- `createDraftTerms`: engagement must exist for the client (404 `ENGAGEMENT_NOT_FOUND`). A non-superseded row must not already exist (409 `TERMS_EXIST`). Requires an active schedule (409 `NO_ACTIVE_SCHEDULE`). For a `credit_audit` engagement, copy only `credit_audit` plus the schedule's `deletion.other` (the schema requires `other`; it is unused for audits). For `credit_restoration`, copy the deletion prices and leave out `credit_audit`. Insert with `status: 'draft'`, `prices: JSON.stringify(prices)`, the source schedule id and version.
- `updateDraftTerms`: only when the current row is `draft` (409 `LOCKED` otherwise).
- `attachTermsToAgreement(tx, ...)`: loads the current row for the engagement. If `draft`, sets `clientAgreementId` and returns the prices. If none, returns `null`. If `locked`, it supersedes it: inserts a new draft copy linked to the new agreement and marks the old `superseded` only at signing (keep the old `locked` until then, so a cancelled re-sign does not leave the client without terms).
- `lockTermsForAgreement(tx, ...)`: for the row with `clientAgreementId = agreementId` and `status = 'draft'`: mark any other non-superseded row for the same engagement `superseded`, then set this row `locked`, `lockedAt`.
- `describeTermsForAgreement`: `text` is the heading line `Pay-per-deletion fees, charged only after each deletion is verified:` (use `Credit audit fee, charged after the audit report is delivered:` when there is no deletion price other than the fallback and a `credit_audit` price exists) followed by `renderPriceTable` lines joined with `\n`. `html` is `priceTableHtml`.

The partial unique index `client_fee_terms_one_current_per_engagement` allows only one non-superseded row, so the re-sign path in `attachTermsToAgreement` cannot insert a second draft while the old row is `locked`. Handle this by storing the replacement prices on the agreement instead: when the current row is `locked`, update nothing and return the locked prices. Changing a locked client's prices then requires staff to first call a new store function `supersedeTerms(engagementId, now)`, which marks the locked row `superseded` and creates a new draft copy, exposed as `POST .../fee-terms` with `{ action: 'revise' }`. Write this function and its route branch, with a test that it refuses when the current row is `draft`.

- [ ] **Step 4: Wire agreement sending**

In `agreements/route.ts` POST (send agreement), accept optional `serviceEngagementId` in the body. When the client's fee plan `feeModel` is `pay_per_delete`, or the engagement is `credit_audit`:
- `serviceEngagementId` is required (400 `ENGAGEMENT_REQUIRED`).
- Inside the insert transaction, call `attachTermsToAgreement`. If it returns `null`, respond 409 `FEE_TERMS_REQUIRED` with `"Set this client's fee terms before sending the agreement"`.
- Use `describeTermsForAgreement(prices)` for `fee_terms_snapshot` and the `{{service_package}}` HTML, in place of `renderFeeTerms(plan)`. Other fee models keep `renderFeeTerms`.

Add tests to `agreements-create.test.ts` for both refusals and for the snapshot text.

- [ ] **Step 5: Wire signing**

In `portal/agreement/sign/route.ts`, wrap the `update(clientAgreements)` at line 203 and a call to `lockTermsForAgreement(tx, { agreementId, now: signedAt })` in one `db.transaction`. If the sign route has a test file, add a case asserting the lock call. If not, create `src/__tests__/api/portal/agreement-sign-locks-terms.test.ts` with the mocking pattern from `agreements-create.test.ts`.

- [ ] **Step 6: Routes**

`clients/[id]/fee-terms/route.ts`, capability `billing:client`:
- GET `?engagementId=` returns `{ terms: loadCurrentTerms(...) }`.
- POST `{ engagementId }` creates a draft; POST `{ engagementId, action: 'revise' }` supersedes.
- PUT `{ engagementId, prices }` validates with `feePricesSchema`, then calls `updateDraftTerms`.

Route test: refusal without capability, 400 on invalid prices, 409 mapping for `LOCKED`.

- [ ] **Step 7: Legacy backfill script**

`scripts/backfill-legacy-fee-terms.ts`: for each Credit Restoration engagement whose client's fee plan is `pay_per_delete` and that has a signed, non-cancelled agreement, and no `client_fee_terms` row, insert a `locked` row with `flatDeletionPrices(feePlan.amountCents)`, `clientAgreementId` = that agreement, `lockedAt` = its `signedAt`. It supports `--dry-run` (the default; prints what it would insert) and `--apply`. It refuses to run with `--apply` when `DATABASE_URL` matches the value of a `PRODUCTION_DATABASE_URL` env var if one is set, and always prints the database host first. The pure selection logic lives in an exported function `selectLegacyTermsCandidates(rows)`, with a unit test.

- [ ] **Step 8: Run tests and commit**

Run: `npx vitest run src/lib/__tests__/client-fee-terms.test.ts src/__tests__/api/admin/client-fee-terms.test.ts src/__tests__/api/admin/agreements-create.test.ts src/__tests__/api/portal`
Expected: PASS.

```bash
git add src/lib/client-fee-terms-store.ts src/lib/__tests__/client-fee-terms.test.ts src/app/api/workspace/clients/[id]/fee-terms src/app/api/workspace/agreements/route.ts src/app/api/portal/agreement/sign/route.ts scripts/backfill-legacy-fee-terms.ts src/__tests__
git commit -m "feat(billing): freeze per-item client fee terms into signed agreements"
```

---

### Task 6: Deletion matcher (pure)

**Files:**
- Modify: `src/lib/tradeline-matching.ts` (export `normalizeCreditor`)
- Create: `src/lib/deletion-matching.ts`, `src/lib/__tests__/deletion-matching.test.ts`

**Interfaces:**
- Consumes: `tradelineMatchKey`, `normalizeCreditor`, `SpecificBureau` from `@/lib/tradeline-matching`.
- Produces:

```ts
export interface MatchRow {
  id: string;
  bureau: string | null;
  creditorName: string;
  originalCreditor: string | null;
  accountNumber: string | null;
  accountType: string | null;
  accountStatus: string | null;
  dateOpened: Date | null;
  balance: number | null;
  /** True when this row carries a negative mark (collection, charge-off, late payments...). */
  isNegative: boolean;
}

export type DigitComparison = 'agree' | 'disagree' | 'unavailable';
export function compareMaskedDigits(a: string | null, b: string | null): DigitComparison;

export interface MatchSignals {
  digits: DigitComparison;
  creditor: 'agree' | 'disagree';
  dateOpened: 'agree' | 'disagree' | 'unavailable';
  balanceWithin10Percent: boolean | null;
  score: number;
}
export function scoreCandidate(baseline: MatchRow, candidate: MatchRow): MatchSignals;

export type DeletionClassification =
  | { kind: 'gone'; confidence: number; reason: 'no_candidate' }
  | { kind: 'uncertain'; confidence: number; reason: 'weak_candidate' | 'possible_transfer' | 'no_tradeline_identity'; candidateId: string | null; signals: MatchSignals | null }
  | { kind: 'present'; confidence: number; candidateId: string; signals: MatchSignals; stillNegative: boolean };

export function classifyDeletion(input: { baseline: MatchRow; bureau: SpecificBureau; newRows: MatchRow[] }): DeletionClassification;

export function tradelineIdentity(input: { bureau: SpecificBureau; row: MatchRow; negativeItemId: string }): { identity: string; computed: boolean };

export const MATCH_THRESHOLDS: { present: number; review: number };
```

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest';
import { classifyDeletion, compareMaskedDigits, scoreCandidate, tradelineIdentity, type MatchRow } from '@/lib/deletion-matching';

const base: MatchRow = {
  id: 'old-1', bureau: 'experian', creditorName: 'MIDLAND CREDIT MGMT', originalCreditor: 'CAPITAL ONE',
  accountNumber: '517805XXXXXX1234', accountType: 'collection', accountStatus: 'collection',
  dateOpened: new Date('2021-03-15'), balance: 120000, isNegative: true,
};
const row = (overrides: Partial<MatchRow>): MatchRow => ({ ...base, id: 'new-1', ...overrides });

describe('compareMaskedDigits', () => {
  it('compares only positions both masks reveal, aligned from the right', () => {
    expect(compareMaskedDigits('****1234', 'XXXXXXXX1234')).toBe('agree');
    expect(compareMaskedDigits('****1234', '****9234')).toBe('disagree');
  });
  it('is unavailable when no revealed position overlaps', () => {
    expect(compareMaskedDigits('517805XXXXXX', '******1234')).toBe('unavailable');
    expect(compareMaskedDigits(null, '1234')).toBe('unavailable');
  });
  it('needs at least 4 overlapping digits to agree', () => {
    expect(compareMaskedDigits('**34', '**34')).toBe('unavailable');
  });
});

describe('classifyDeletion', () => {
  it('is gone when nothing on the new report resembles the item', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ creditorName: 'CHASE', accountNumber: '****9999', dateOpened: new Date('2015-01-01'), originalCreditor: null, accountType: 'credit_card', isNegative: false })] });
    expect(result.kind).toBe('gone');
  });

  it('is present when digits, creditor and month opened agree', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1234' })] });
    expect(result).toMatchObject({ kind: 'present', candidateId: 'new-1', stillNegative: true });
  });

  it('reports an update, not a deletion, when the account remains but is no longer negative', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****1234', isNegative: false, accountStatus: 'paid' })] });
    expect(result).toMatchObject({ kind: 'present', stillNegative: false });
  });

  it('never matches a row with disagreeing digits as the same account', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: '****5678' })] });
    expect(result.kind).not.toBe('present');
  });

  it('flags a possible transfer when a new collection shares the original creditor', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ id: 'new-2', creditorName: 'LVNV FUNDING', accountNumber: '****8888', dateOpened: new Date('2023-06-01') })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer', candidateId: 'new-2' });
  });

  it('flags a possible transfer when a new collection balance is within 10%', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ id: 'new-3', creditorName: 'LVNV FUNDING', originalCreditor: null, accountNumber: null, dateOpened: new Date('2023-06-01'), balance: 125000 })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'possible_transfer' });
  });

  it('is uncertain when a candidate matches the creditor but key signals are unavailable', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ accountNumber: null, dateOpened: null, originalCreditor: null, accountType: 'credit_card', balance: null })] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'weak_candidate' });
  });

  it('ignores rows from other bureaus', () => {
    const result = classifyDeletion({ baseline: base, bureau: 'experian', newRows: [row({ bureau: 'equifax', accountNumber: '****1234' })] });
    expect(result.kind).toBe('gone');
  });

  it('is uncertain when the baseline has no tradeline identity', () => {
    const result = classifyDeletion({ baseline: { ...base, dateOpened: null }, bureau: 'experian', newRows: [] });
    expect(result).toMatchObject({ kind: 'uncertain', reason: 'no_tradeline_identity' });
  });
});

describe('tradelineIdentity', () => {
  it('uses the bureau plus tradelineMatchKey', () => {
    expect(tradelineIdentity({ bureau: 'experian', row: base, negativeItemId: 'n-1' })).toEqual({ identity: 'experian|digits:1234|2021-03', computed: true });
  });
  it('falls back to the negative item id without a date opened', () => {
    expect(tradelineIdentity({ bureau: 'experian', row: { ...base, dateOpened: null }, negativeItemId: 'n-1' })).toEqual({ identity: 'experian|item:n-1', computed: false });
  });
});

describe('scoreCandidate', () => {
  it('scores digits highest and records each signal', () => {
    const signals = scoreCandidate(base, row({ accountNumber: '****1234' }));
    expect(signals).toMatchObject({ digits: 'agree', creditor: 'agree', dateOpened: 'agree', balanceWithin10Percent: true });
    expect(signals.score).toBeGreaterThanOrEqual(80);
  });
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/lib/__tests__/deletion-matching.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

Export `normalizeCreditor` from `tradeline-matching.ts` (change `function normalizeCreditor` to `export function normalizeCreditor`).

`src/lib/deletion-matching.ts`:

```ts
import { normalizeCreditor, tradelineMatchKey, type SpecificBureau } from '@/lib/tradeline-matching';

export interface MatchRow {
  id: string;
  bureau: string | null;
  creditorName: string;
  originalCreditor: string | null;
  accountNumber: string | null;
  accountType: string | null;
  accountStatus: string | null;
  dateOpened: Date | null;
  balance: number | null;
  isNegative: boolean;
}

export type DigitComparison = 'agree' | 'disagree' | 'unavailable';

const MIN_OVERLAP = 4;

/** Aligns both masked numbers from the right and compares only positions where both show a digit. */
export function compareMaskedDigits(a: string | null, b: string | null): DigitComparison {
  if (!a || !b) return 'unavailable';
  const left = a.replace(/\s|-/g, '');
  const right = b.replace(/\s|-/g, '');
  let overlap = 0;
  for (let offset = 1; offset <= Math.min(left.length, right.length); offset += 1) {
    const x = left[left.length - offset];
    const y = right[right.length - offset];
    if (!/\d/.test(x) || !/\d/.test(y)) continue;
    if (x !== y) return 'disagree';
    overlap += 1;
  }
  return overlap >= MIN_OVERLAP ? 'agree' : 'unavailable';
}

function monthIndex(date: Date | null): number | null {
  return date && !Number.isNaN(date.getTime()) ? date.getUTCFullYear() * 12 + date.getUTCMonth() : null;
}

function names(row: MatchRow): string[] {
  return [row.creditorName, row.originalCreditor].filter((name): name is string => Boolean(name)).map(normalizeCreditor).filter(Boolean);
}

function creditorAgrees(a: MatchRow, b: MatchRow): boolean {
  const right = names(b);
  return names(a).some((name) => right.includes(name));
}

function balanceClose(a: number | null, b: number | null): boolean | null {
  if (a === null || b === null || a <= 0) return null;
  return Math.abs(a - b) / a <= 0.1;
}

export interface MatchSignals {
  digits: DigitComparison;
  creditor: 'agree' | 'disagree';
  dateOpened: 'agree' | 'disagree' | 'unavailable';
  balanceWithin10Percent: boolean | null;
  score: number;
}

export const MATCH_THRESHOLDS = { present: 70, review: 35 } as const;

export function scoreCandidate(baseline: MatchRow, candidate: MatchRow): MatchSignals {
  const digits = compareMaskedDigits(baseline.accountNumber, candidate.accountNumber);
  const creditor = creditorAgrees(baseline, candidate) ? 'agree' : 'disagree';
  const a = monthIndex(baseline.dateOpened);
  const b = monthIndex(candidate.dateOpened);
  const dateOpened = a === null || b === null ? 'unavailable' : a === b ? 'agree' : 'disagree';
  const balanceWithin10Percent = balanceClose(baseline.balance, candidate.balance);

  let score = 0;
  if (digits === 'agree') score += 45;
  if (creditor === 'agree') score += 25;
  if (dateOpened === 'agree') score += 20;
  if (dateOpened === 'disagree') score -= 20;
  if (balanceWithin10Percent) score += 10;
  if (digits === 'disagree') score = 0;
  return { digits, creditor, dateOpened, balanceWithin10Percent, score: Math.max(0, Math.min(100, score)) };
}

export type DeletionClassification =
  | { kind: 'gone'; confidence: number; reason: 'no_candidate' }
  | { kind: 'uncertain'; confidence: number; reason: 'weak_candidate' | 'possible_transfer' | 'no_tradeline_identity'; candidateId: string | null; signals: MatchSignals | null }
  | { kind: 'present'; confidence: number; candidateId: string; signals: MatchSignals; stillNegative: boolean };

function isCollection(row: MatchRow): boolean {
  return row.accountType === 'collection' || row.accountStatus === 'collection';
}

export function classifyDeletion(input: { baseline: MatchRow; bureau: SpecificBureau; newRows: MatchRow[] }): DeletionClassification {
  if (!tradelineMatchKey({ ...input.baseline, tradelineKey: null })) {
    return { kind: 'uncertain', confidence: 0, reason: 'no_tradeline_identity', candidateId: null, signals: null };
  }

  const sameBureau = input.newRows.filter((row) => row.bureau === input.bureau);
  const scored = sameBureau
    .map((row) => ({ row, signals: scoreCandidate(input.baseline, row) }))
    .sort((x, y) => y.signals.score - x.signals.score);
  const best = scored[0];

  if (best && best.signals.score >= MATCH_THRESHOLDS.present && best.signals.digits !== 'disagree') {
    return { kind: 'present', confidence: best.signals.score, candidateId: best.row.id, signals: best.signals, stillNegative: best.row.isNegative };
  }

  const transfer = sameBureau.find((row) => isCollection(row) && row.id !== best?.row.id
    && (
      (input.baseline.originalCreditor && row.originalCreditor && normalizeCreditor(row.originalCreditor) === normalizeCreditor(input.baseline.originalCreditor))
      || (input.baseline.originalCreditor && normalizeCreditor(row.creditorName) === normalizeCreditor(input.baseline.originalCreditor))
      || balanceClose(input.baseline.balance, row.balance) === true
    ));
  const transferCandidate = transfer ?? (best && isCollection(best.row) && best.signals.creditor === 'disagree' && best.signals.balanceWithin10Percent ? best.row : undefined);
  if (transferCandidate && isCollection(input.baseline)) {
    return { kind: 'uncertain', confidence: 50, reason: 'possible_transfer', candidateId: transferCandidate.id, signals: scoreCandidate(input.baseline, transferCandidate) };
  }

  if (best && best.signals.score >= MATCH_THRESHOLDS.review) {
    return { kind: 'uncertain', confidence: 100 - best.signals.score, reason: 'weak_candidate', candidateId: best.row.id, signals: best.signals };
  }

  return { kind: 'gone', confidence: best ? 100 - best.signals.score : 100, reason: 'no_candidate' };
}

export function tradelineIdentity(input: { bureau: SpecificBureau; row: MatchRow; negativeItemId: string }): { identity: string; computed: boolean } {
  const key = tradelineMatchKey({ ...input.row, tradelineKey: null });
  return key
    ? { identity: `${input.bureau}|${key}`, computed: true }
    : { identity: `${input.bureau}|item:${input.negativeItemId}`, computed: false };
}
```

Run the tests. If a case fails, adjust the scoring weights or thresholds (not the tests), keeping these properties: a digit disagreement never yields `present`; a strong digit + creditor + month match yields `present`; a creditor-only match with nothing else yields `uncertain`. In the `weak_candidate` test, the candidate scores 25 (creditor only), which is below `review` (35). If so, lower `review` to 25 so creditor-only matches go to review, and add a test that a row with nothing in common gives `gone`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run src/lib/__tests__/deletion-matching.test.ts src/lib/__tests__` (the second run confirms the `normalizeCreditor` export broke nothing)
Expected: PASS.

- [ ] **Step 5: Validate and commit**

```bash
npm run validate
git add src/lib/tradeline-matching.ts src/lib/deletion-matching.ts src/lib/__tests__/deletion-matching.test.ts
git commit -m "feat(billing): add masked-digit deletion matcher with transfer detection"
```

---

### Task 7: Deletion charge status rules (pure)

**Files:**
- Create: `src/lib/deletion-charge-status.ts`, `src/lib/__tests__/deletion-charge-status.test.ts`

**Interfaces:**
- Consumes: `DeletionChargeStatus` from `@/db/schema`.
- Produces: `canTransition(from: DeletionChargeStatus, to: DeletionChargeStatus): boolean`, `BILLABLE_STATUSES: readonly DeletionChargeStatus[]` (`['verified', 'invoiced']`).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest';
import { canTransition } from '@/lib/deletion-charge-status';

describe('deletion charge transitions', () => {
  it.each([
    ['detected', 'verified'], ['detected', 'rejected'], ['needs_review', 'verified'], ['needs_review', 'rejected'],
    ['verified', 'invoiced'], ['verified', 'rejected'], ['invoiced', 'verified'], ['invoiced', 'reversed'],
    ['verified', 'waived'], ['detected', 'needs_review'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });

  it.each([
    ['detected', 'invoiced'], ['needs_review', 'invoiced'], ['rejected', 'verified'], ['reversed', 'invoiced'],
    ['invoiced', 'rejected'], ['waived', 'invoiced'], ['reversed', 'verified'],
  ] as const)('refuses %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });
});
```

`invoiced -> verified` is the void path (the invoice is voided and the charge returns to be billed again). `invoiced -> rejected` is refused: an invoiced charge reaches `rejected` only after its invoice is voided (`invoiced -> verified -> rejected`).

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/deletion-charge-status.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

```ts
import type { DeletionChargeStatus } from '@/db/schema';

const ALLOWED: Record<DeletionChargeStatus, readonly DeletionChargeStatus[]> = {
  detected: ['verified', 'rejected', 'needs_review'],
  needs_review: ['verified', 'rejected'],
  verified: ['invoiced', 'rejected', 'waived'],
  invoiced: ['verified', 'reversed'],
  rejected: [],
  reversed: [],
  waived: [],
};

export const BILLABLE_STATUSES: readonly DeletionChargeStatus[] = ['verified', 'invoiced'];

export function canTransition(from: DeletionChargeStatus, to: DeletionChargeStatus): boolean {
  return ALLOWED[from].includes(to);
}
```

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/lib/__tests__/deletion-charge-status.test.ts`
Expected: PASS.

```bash
git add src/lib/deletion-charge-status.ts src/lib/__tests__/deletion-charge-status.test.ts
git commit -m "feat(billing): add deletion charge status transition rules"
```

---

### Task 8: Deletion detection store and parser review approval

**Files:**
- Create: `src/lib/deletion-detection.ts`, `src/lib/__tests__/deletion-detection.test.ts`
- Create: `src/lib/post-import-billing.ts`
- Create: `src/app/api/workspace/credit-reports/[id]/parser-review/route.ts`
- Create: `src/app/api/workspace/clients/[id]/deletion-charges/detect/route.ts`
- Modify: `src/lib/credit-analysis.ts:490-500` (call post-import billing after auto-approval)
- Create: `src/__tests__/api/admin/parser-review.test.ts`

**Interfaces:**
- Consumes: `classifyDeletion`, `tradelineIdentity`, `MatchRow` (Task 6); `loadLockedPrices` (Task 5); `deletionPriceFor` (Task 3); `loadFeePlan` from `@/lib/billing-facts`.
- Produces:
  - Pure `planDetection(input: DetectionFacts): DetectionPlan`, where

```ts
export interface DetectionCandidate {
  negativeItemId: string;
  disputeId: string;
  disputeRound: number;
  bureau: SpecificBureau;
  itemType: NegativeItemType;
  baselineReportId: string;
  baseline: MatchRow;
}
export interface DetectionFacts {
  proofReport: { id: string; bureau: string | null; parseStatus: string | null; parserReviewStatus: string | null };
  proofRows: MatchRow[];
  candidates: DetectionCandidate[];
  existingIdentities: Set<string>;
  prices: FeePrices | null;
}
export type PlannedCharge = DetectionCandidate & {
  tradelineIdentity: string;
  status: 'detected' | 'needs_review';
  amountCents: number;
  matchConfidence: number;
  matchSignals: string;
};
export interface DetectionPlan {
  charges: PlannedCharge[];
  skipped: Array<{ negativeItemId: string; bureau: SpecificBureau; reason: 'bureau_not_covered' | 'report_not_approved' | 'still_present' | 'already_charged' | 'fee_terms_not_locked' }>;
}
```

  - `runDeletionDetection(input: { engagementId: string; proofReportId: string; now: Date }): Promise<{ result: 'ran'; created: number; plan: DetectionPlan } | { result: 'skipped'; reason: 'not_pay_per_delete' | 'engagement_not_found' }>`
  - `runPostImportBilling(input: { reportId: string; now: Date }): Promise<void>` (never throws; logs with `logServerEvent`). Task 12 adds the reinsertion check to it.

- [ ] **Step 1: Write the failing test for `planDetection`**

```ts
import { describe, expect, it } from 'vitest';
import { planDetection, type DetectionFacts } from '@/lib/deletion-detection';

const baseline = {
  id: 'old-1', bureau: 'experian', creditorName: 'MIDLAND', originalCreditor: 'CAPITAL ONE', accountNumber: '****1234',
  accountType: 'collection', accountStatus: 'collection', dateOpened: new Date('2021-03-15'), balance: 120000, isNegative: true,
};
const facts = (overrides: Partial<DetectionFacts> = {}): DetectionFacts => ({
  proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'approved' },
  proofRows: [],
  candidates: [{ negativeItemId: 'n-1', disputeId: 'd-1', disputeRound: 1, bureau: 'experian', itemType: 'collection', baselineReportId: 'r-1', baseline }],
  existingIdentities: new Set(),
  prices: { deletion: { collection: 15000, other: 10000 } },
  ...overrides,
});

describe('planDetection', () => {
  it('plans a detected charge at the frozen collection price', () => {
    const plan = planDetection(facts());
    expect(plan.charges).toHaveLength(1);
    expect(plan.charges[0]).toMatchObject({ status: 'detected', amountCents: 15000, tradelineIdentity: 'experian|digits:1234|2021-03' });
    expect(JSON.parse(plan.charges[0].matchSignals)).toMatchObject({ kind: 'gone' });
  });

  it('skips everything when the report is not approved', () => {
    const plan = planDetection(facts({ proofReport: { id: 'r-2', bureau: 'combined', parseStatus: 'completed', parserReviewStatus: 'needs_review' } }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('report_not_approved');
  });

  it('skips a bureau a single-bureau report does not cover', () => {
    const plan = planDetection(facts({ proofReport: { id: 'r-2', bureau: 'equifax', parseStatus: 'completed', parserReviewStatus: 'approved' } }));
    expect(plan.skipped[0].reason).toBe('bureau_not_covered');
  });

  it('skips a tradeline that already has a live charge', () => {
    const plan = planDetection(facts({ existingIdentities: new Set(['experian|digits:1234|2021-03']) }));
    expect(plan.skipped[0].reason).toBe('already_charged');
  });

  it('skips when the item is still on the report', () => {
    const plan = planDetection(facts({ proofRows: [{ ...baseline, id: 'new-1' }] }));
    expect(plan.skipped[0].reason).toBe('still_present');
  });

  it('plans needs_review for a possible transfer', () => {
    const plan = planDetection(facts({ proofRows: [{ ...baseline, id: 'new-2', creditorName: 'LVNV', accountNumber: '****8888', dateOpened: new Date('2023-01-01') }] }));
    expect(plan.charges[0].status).toBe('needs_review');
  });

  it('creates nothing without locked fee terms', () => {
    const plan = planDetection(facts({ prices: null }));
    expect(plan.charges).toEqual([]);
    expect(plan.skipped[0].reason).toBe('fee_terms_not_locked');
  });

  it('plans needs_review when the baseline has no tradeline identity', () => {
    const plan = planDetection(facts({ candidates: [{ ...facts().candidates[0], baseline: { ...baseline, dateOpened: null } }] }));
    expect(plan.charges[0]).toMatchObject({ status: 'needs_review', tradelineIdentity: 'experian|item:n-1' });
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/deletion-detection.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `planDetection`**

```ts
const SPECIFIC: readonly string[] = ['transunion', 'experian', 'equifax'];

function covers(reportBureau: string | null, bureau: SpecificBureau): boolean {
  return !reportBureau || !SPECIFIC.includes(reportBureau) || reportBureau === bureau;
}

export function planDetection(facts: DetectionFacts): DetectionPlan {
  const plan: DetectionPlan = { charges: [], skipped: [] };
  const approved = facts.proofReport.parseStatus === 'completed' && facts.proofReport.parserReviewStatus === 'approved';

  for (const candidate of facts.candidates) {
    const skip = (reason: DetectionPlan['skipped'][number]['reason']) =>
      plan.skipped.push({ negativeItemId: candidate.negativeItemId, bureau: candidate.bureau, reason });

    if (!approved) { skip('report_not_approved'); continue; }
    if (!covers(facts.proofReport.bureau, candidate.bureau)) { skip('bureau_not_covered'); continue; }
    if (!facts.prices) { skip('fee_terms_not_locked'); continue; }

    const { identity, computed } = tradelineIdentity({ bureau: candidate.bureau, row: candidate.baseline, negativeItemId: candidate.negativeItemId });
    if (facts.existingIdentities.has(identity)) { skip('already_charged'); continue; }

    const result = classifyDeletion({ baseline: candidate.baseline, bureau: candidate.bureau, newRows: facts.proofRows });
    if (result.kind === 'present') { skip('still_present'); continue; }

    plan.charges.push({
      ...candidate,
      tradelineIdentity: identity,
      status: result.kind === 'gone' && computed ? 'detected' : 'needs_review',
      amountCents: deletionPriceFor(facts.prices, candidate.itemType),
      matchConfidence: result.confidence,
      matchSignals: JSON.stringify({ ...result, proofReportId: facts.proofReport.id, accountNumberCompared: candidate.baseline.accountNumber }),
    });
    facts.existingIdentities.add(identity);
  }
  return plan;
}
```

- [ ] **Step 4: Implement `runDeletionDetection` (loader + writer)**

Steps inside the function:
1. Load the engagement (`id`, `clientId`, `serviceType`). Return `skipped/engagement_not_found` if missing. Load `loadFeePlan(clientId)`. Return `skipped/not_pay_per_delete` unless `feeModel === 'pay_per_delete'` and `serviceType === 'credit_restoration'`.
2. Load the proof report (`creditReports` by id; `bureau`, `parseStatus`, `parserReviewStatus`, `clientId` must equal the engagement's client).
3. Load candidates: `disputes` where `serviceEngagementId = engagementId`, `bureau in (transunion, experian, equifax)`, `status in ('sent','in_progress','responded','resolved','escalated')`, `negativeItemId is not null`, joined to `negativeItems` (`creditReportId` is the baseline report, `itemType`). For each, find the baseline `creditAccounts` row: in the baseline report, the row with `bureau = dispute.bureau` and either `id = negativeItems.creditAccountId` or the same non-null `tradelineKey` as that row. Skip a dispute whose baseline row cannot be found (log it). Map rows to `MatchRow`, with `isNegative` from the shared `isNegativeAccountRow(row)` helper (create it in `src/lib/deletion-detection.ts`: true when `accountStatus` is `collection` or `charge_off`, or `accountType` is `collection`, or the payment status contains a late code). When two disputes point to the same tradeline and bureau, keep the earliest round.
4. Load proof rows: `creditAccounts` where `creditReportId = proofReportId`, mapped to `MatchRow`.
5. Load `existingIdentities`: `deletionCharges.tradelineIdentity` for the engagement where `status <> 'rejected'`.
6. Load `prices = await loadLockedPrices(engagementId)`.
7. `const plan = planDetection(facts)`. Insert each planned charge with `onConflictDoNothing()` (the partial unique index protects against concurrent runs), plus one `payment_audit_log` row with action `deletion_charge_detected` and details `{ deletion_charge_id, tradeline_identity, status, amount_cents }`, in one transaction.

Store `creditorName` and `accountNumberMasked` from the baseline row on the charge.

- [ ] **Step 5: Parser review route and detect route**

`credit-reports/[id]/parser-review/route.ts`, POST `{ decision: 'approve' | 'reject' }`, capability `disputes:write`. It sets `parserReviewStatus`. On `approve`, it calls `await runPostImportBilling({ reportId, now })`. Returns `{ parser_review_status }`.

`clients/[id]/deletion-charges/detect/route.ts`, POST `{ engagementId, reportId }`, capability `billing:client`. It confirms both belong to the client, calls `runDeletionDetection`, and returns `{ created, skipped }`.

`src/lib/post-import-billing.ts`:

```ts
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { creditReports } from '@/db/schema';
import { runDeletionDetection } from '@/lib/deletion-detection';
import { logServerEvent } from '@/lib/server-logger';

export async function runPostImportBilling(input: { reportId: string; now: Date }): Promise<void> {
  try {
    const [report] = await db
      .select({ engagementId: creditReports.serviceEngagementId, reviewStatus: creditReports.parserReviewStatus })
      .from(creditReports)
      .where(eq(creditReports.id, input.reportId))
      .limit(1);
    if (!report?.engagementId || report.reviewStatus !== 'approved') return;
    await runDeletionDetection({ engagementId: report.engagementId, proofReportId: input.reportId, now: input.now });
  } catch (error) {
    logServerEvent('error', 'post_import_billing_failed', { reportId: input.reportId, error: error instanceof Error ? error.message : String(error) });
  }
}
```

Check `logServerEvent`'s real signature in `src/lib/server-logger.ts` and match it.

In `credit-analysis.ts`, right after the update that sets `parserReviewStatus: 'approved'` (line ~497) succeeds, add `await runPostImportBilling({ reportId, now: new Date() });`. It never throws, so the import result is unaffected.

- [ ] **Step 6: Route test**

`parser-review.test.ts`: refusal without `disputes:write`; 400 for an unknown decision; `approve` calls `runPostImportBilling` (mock `@/lib/post-import-billing`); `reject` does not.

- [ ] **Step 7: Run tests and commit**

Run: `npx vitest run src/lib/__tests__/deletion-detection.test.ts src/__tests__/api/admin/parser-review.test.ts` then `npx vitest run src/lib/__tests__` (credit-analysis tests).
Expected: PASS.

```bash
git add src/lib/deletion-detection.ts src/lib/post-import-billing.ts src/lib/credit-analysis.ts src/lib/__tests__/deletion-detection.test.ts src/app/api/workspace/credit-reports/[id]/parser-review src/app/api/workspace/clients/[id]/deletion-charges/detect src/__tests__/api/admin/parser-review.test.ts
git commit -m "feat(billing): detect deletions from approved reports and add parser review approval"
```

---

### Task 9: Charge review and bureau letter proof

**Files:**
- Create: `src/lib/deletion-charge-store.ts`, `src/lib/__tests__/deletion-charge-store.test.ts`
- Create: `src/app/api/workspace/clients/[id]/deletion-charges/route.ts` (GET list)
- Create: `src/app/api/workspace/clients/[id]/deletion-charges/letter/route.ts` (POST multipart)
- Create: `src/app/api/workspace/deletion-charges/[id]/route.ts` (PATCH verify / reject)
- Create: `src/__tests__/api/admin/deletion-charges.test.ts`

**Interfaces:**
- Consumes: `canTransition` (Task 7); `classifyDeletion`, `tradelineIdentity` (Task 6); `loadLockedPrices` (Task 5); `uploadToR2` from `@/lib/r2-storage`.
- Produces:
  - Pure `decideReview(input: { status: DeletionChargeStatus; action: 'verify' | 'reject'; reason: string | null; acknowledgedFlag: boolean }): { ok: true; next: DeletionChargeStatus } | { ok: false; code: 'INVALID_TRANSITION' | 'REASON_REQUIRED' | 'ACKNOWLEDGEMENT_REQUIRED'; error: string }`
  - `reviewCharge(input: { chargeId; clientId; action; reason; acknowledgedFlag; actorUserId; ipAddress; now }): Promise<{ result: 'updated'; status: DeletionChargeStatus; roundReady: boolean } | { result: 'rejected'; status: 404 | 409 | 400; code; error }>`
  - `listCharges(clientId: string): Promise<ChargeView[]>` with `ChargeView = { id; bureau; creditorName; accountNumberMasked; itemType; amountCents; status; disputeRound; proofKind; matchConfidence; matchSignals: unknown; baselineReportId; proofReportId; proofDocumentName; reinsertionFlaggedAt; invoiceLineItemId }`
  - `recordLetterProof(input: { clientId; engagementId; file: { buffer: Buffer; name: string; type: string }; items: Array<{ disputeId: string }>; actorUserId; ipAddress; now }): Promise<{ result: 'created'; created: number; needsReview: number } | { result: 'rejected'; ... }>`

- [ ] **Step 1: Write the failing `decideReview` test**

```ts
import { describe, expect, it } from 'vitest';
import { decideReview } from '@/lib/deletion-charge-store';

describe('decideReview', () => {
  it('verifies a detected charge', () => {
    expect(decideReview({ status: 'detected', action: 'verify', reason: null, acknowledgedFlag: false })).toEqual({ ok: true, next: 'verified' });
  });
  it('requires acknowledging the flag on a needs_review charge', () => {
    expect(decideReview({ status: 'needs_review', action: 'verify', reason: null, acknowledgedFlag: false })).toMatchObject({ ok: false, code: 'ACKNOWLEDGEMENT_REQUIRED' });
    expect(decideReview({ status: 'needs_review', action: 'verify', reason: null, acknowledgedFlag: true })).toEqual({ ok: true, next: 'verified' });
  });
  it('requires a reason to reject', () => {
    expect(decideReview({ status: 'detected', action: 'reject', reason: '  ', acknowledgedFlag: false })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
    expect(decideReview({ status: 'detected', action: 'reject', reason: 'Creditor renamed', acknowledgedFlag: false })).toEqual({ ok: true, next: 'rejected' });
  });
  it('refuses to review an invoiced charge', () => {
    expect(decideReview({ status: 'invoiced', action: 'verify', reason: null, acknowledgedFlag: false })).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/deletion-charge-store.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`decideReview`:

```ts
export function decideReview(input: { status: DeletionChargeStatus; action: 'verify' | 'reject'; reason: string | null; acknowledgedFlag: boolean }) {
  const next: DeletionChargeStatus = input.action === 'verify' ? 'verified' : 'rejected';
  if (!['detected', 'needs_review'].includes(input.status) || !canTransition(input.status, next)) {
    return { ok: false as const, code: 'INVALID_TRANSITION' as const, error: `A ${input.status} charge cannot be ${input.action === 'verify' ? 'verified' : 'rejected'}` };
  }
  if (input.action === 'reject' && !input.reason?.trim()) {
    return { ok: false as const, code: 'REASON_REQUIRED' as const, error: 'Give a reason for rejecting this deletion' };
  }
  if (input.action === 'verify' && input.status === 'needs_review' && !input.acknowledgedFlag) {
    return { ok: false as const, code: 'ACKNOWLEDGEMENT_REQUIRED' as const, error: 'Confirm you checked the flagged signal before verifying' };
  }
  return { ok: true as const, next };
}
```

`reviewCharge`: in a transaction, lock the charge row `for('update')`, confirm `clientId`, call `decideReview`, update status and the verify/reject fields, write `payment_audit_log` (`deletion_charge_verified` / `deletion_charge_rejected`). After commit, compute `roundReady`: true when the round has no `detected`/`needs_review` charges left and at least one `verified` charge without `invoiceLineItemId`, and every dispute in that engagement and round has `responseReceivedAt`. Task 11 uses `roundReady` to create the draft automatically.

`recordLetterProof`: upload with `uploadToR2(buffer, name, type, \`deletion-proof/${clientId}\`)`. For each `disputeId`, load the same candidate facts as detection (reuse the loader from Task 8 by exporting `loadDetectionCandidate(disputeId)` from `deletion-detection.ts`). Find the newest approved report for the engagement covering the bureau. If `classifyDeletion` against it says `present`, status is `needs_review` with `matchSignals.reason = 'letter_contradicted_by_report'`; otherwise `detected`. Insert with `proofKind: 'bureau_letter'`, `proofDocumentUrl`, `proofDocumentName`, `onConflictDoNothing()`. Accept only PDF, PNG and JPEG under 10 MB (reuse `requiredFile` from `src/lib/request-validation.ts` the way `clients/documents/route.ts` does).

Routes (all `billing:client`): GET list; PATCH `{ action, reason?, acknowledgedFlag? }` maps rejected codes to statuses (`INVALID_TRANSITION` 409, `REASON_REQUIRED` 400, `ACKNOWLEDGEMENT_REQUIRED` 400); POST letter uses `readFormData` with `items` as a JSON string field validated by zod (`z.array(z.object({ disputeId: z.string().min(1) })).min(1)`).

- [ ] **Step 4: Route tests**

`deletion-charges.test.ts`: capability refusal on each route; PATCH maps each code to its status; letter POST rejects a missing file and an empty items list before calling the store (mock `@/lib/deletion-charge-store`).

- [ ] **Step 5: Run tests and commit**

Run: `npx vitest run src/lib/__tests__/deletion-charge-store.test.ts src/__tests__/api/admin/deletion-charges.test.ts`
Expected: PASS.

```bash
git add src/lib/deletion-charge-store.ts src/lib/deletion-detection.ts src/lib/__tests__/deletion-charge-store.test.ts src/app/api/workspace/clients/[id]/deletion-charges src/app/api/workspace/deletion-charges src/__tests__/api/admin/deletion-charges.test.ts
git commit -m "feat(billing): verify or reject deletion charges and accept bureau letter proof"
```

---

### Task 10: Line-based pay-per-delete rule and engagement-type qualifying event

**Files:**
- Modify: `src/lib/billing-readiness.ts`
- Modify: `src/lib/__tests__/billing-readiness.test.ts`
- Modify: `src/lib/billing-facts.ts`
- Modify: `src/lib/billing-store.ts:58-205` (`createInvoice` uses the engagement's qualifying event; audit invoices get a `credit_audit` line; legacy invoices get a `legacy` line)
- Modify: `src/__tests__/api/admin/billing-payable-gate.test.ts`, `src/__tests__/api/admin/credit-audit-billing.test.ts`, `src/__tests__/api/admin/engagement-billing-facts.test.ts` as needed

**Interfaces:**
- Produces in `billing-readiness.ts`:
  - `PayableFacts.invoiceLines: Array<{ kind: InvoiceLineKind; chargeStatus: DeletionChargeStatus | null }> | null` (null when deciding without a specific invoice)
  - New blocker `{ kind: 'pay_per_delete_line_unverified' }`
- Produces in `billing-facts.ts`:
  - `qualifyingEventFor(serviceType: 'credit_audit' | 'credit_restoration'): 'credit_audit_delivered' | 'first_dispute_package_submitted'`
  - `loadPayableFacts(engagementId: string, now: Date, invoiceId?: string)` fills `invoiceLines` when `invoiceId` is given.
- `QUALIFYING_SERVICES_RENDERED_EVENT` is removed; every import of it moves to `qualifyingEventFor`.

- [ ] **Step 1: Write failing tests in `billing-readiness.test.ts`**

Add, reusing the file's existing facts builder (read the file first; it builds a ready `PayableFacts`. Below it is called `readyFacts()`, so rename to match):

```ts
describe('pay-per-delete with invoice lines', () => {
  const ppd = (invoiceLines: PayableFacts['invoiceLines']) => ({ ...readyFacts(), feeModel: 'pay_per_delete' as const, invoiceLines, engagement: { ...readyFacts().engagement, resultsVerifiedAt: null, resultsVerificationReportDate: null } });

  it('is payable when every deletion line is verified or invoiced, without the engagement-level date', () => {
    expect(decideInvoicePayable(ppd([{ kind: 'deletion', chargeStatus: 'verified' }, { kind: 'deletion', chargeStatus: 'invoiced' }]))).toEqual({ payable: true });
  });

  it('blocks when any deletion line points to an unverified charge', () => {
    const decision = decideInvoicePayable(ppd([{ kind: 'deletion', chargeStatus: 'verified' }, { kind: 'deletion', chargeStatus: 'detected' }]));
    expect(decision).toEqual({ payable: false, blockers: [{ kind: 'pay_per_delete_line_unverified' }] });
  });

  it('blocks a line invoice with no deletion line', () => {
    const decision = decideInvoicePayable(ppd([{ kind: 'reinsertion_credit', chargeStatus: 'reversed' }]));
    expect(decision).toMatchObject({ payable: false, blockers: [{ kind: 'pay_per_delete_line_unverified' }] });
  });

  it('keeps the engagement-level check for legacy-only invoices', () => {
    const decision = decideInvoicePayable(ppd([{ kind: 'legacy', chargeStatus: null }]));
    expect(decision).toMatchObject({ payable: false, blockers: [{ kind: 'pay_per_delete_results_unverified' }] });
  });

  it('keeps the engagement-level check when no invoice is given', () => {
    expect(decideInvoicePayable(ppd(null))).toMatchObject({ payable: false, blockers: [{ kind: 'pay_per_delete_results_unverified' }] });
  });
});
```

Update the builder so existing tests pass `invoiceLines: null`.

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/billing-readiness.test.ts`
Expected: FAIL, type error / new blocker missing.

- [ ] **Step 3: Implement the rule**

In `billing-readiness.ts`, add `invoiceLines` to `PayableFacts`, add the blocker to the `Blocker` union, and replace the pay-per-delete branch:

```ts
if (facts.feeModel === 'pay_per_delete') {
  const lines = facts.invoiceLines;
  const lineBased = lines !== null && lines.some((line) => line.kind !== 'legacy');
  if (lineBased) {
    const deletionLines = lines.filter((line) => line.kind === 'deletion');
    const allBillable = deletionLines.length > 0 && deletionLines.every((line) => line.chargeStatus === 'verified' || line.chargeStatus === 'invoiced');
    if (!allBillable) blockers.push({ kind: 'pay_per_delete_line_unverified' });
  } else if (!facts.engagement.resultsVerifiedAt || !facts.engagement.resultsVerificationReportDate) {
    blockers.push({ kind: 'pay_per_delete_results_unverified' });
  }
}
```

Add to `describeBlocker`:

```ts
case 'pay_per_delete_line_unverified':
  return 'Every deletion on this invoice must be verified by staff before it can be charged.';
```

Import the types with `import type { DeletionChargeStatus, InvoiceLineKind } from '@/db/schema';`. If `billing-readiness.ts` must stay free of schema imports (check whether it is used in client components; `src/components` imports it if `rg -n "billing-readiness" src/components` matches), declare the two union types locally instead and add a type-level test that they equal the schema enums.

- [ ] **Step 4: Implement facts and the qualifying event**

In `billing-facts.ts`:

```ts
export function qualifyingEventFor(serviceType: 'credit_audit' | 'credit_restoration') {
  return serviceType === 'credit_audit' ? 'credit_audit_delivered' as const : 'first_dispute_package_submitted' as const;
}
```

`loadPayableFacts` selects `serviceType` and uses `qualifyingEventFor(serviceType)` for the event lookup. When `invoiceId` is passed, it loads `invoiceLineItems` left-joined to `deletionCharges` for that invoice and sets `invoiceLines`; otherwise `invoiceLines: null`.

In `billing-store.ts`:
- `createInvoice` uses `qualifyingEventFor(engagement.serviceType)`.
- For a `credit_audit` engagement, the amount defaults to `loadLockedPrices(engagementId)?.credit_audit` (falling back to the fee plan amount for legacy audit engagements without terms), and the transaction also inserts one `credit_audit` line for the full amount.
- For other engagements, it inserts one `legacy` line for the full amount, so every invoice has lines.
- `applyLedgerCommand` passes `input.invoiceId` to `loadPayableFacts`.

`services-rendered-events/route.ts:44` allows only `first_dispute_package_submitted`. Leave that: `credit_audit_delivered` is recorded only by the release flow in Task 14, never typed in by staff.

- [ ] **Step 5: Update the route tests**

`credit-audit-billing.test.ts` and `billing-payable-gate.test.ts`: update mocks for the new select shapes (engagement `serviceType`, lines). Add a test that a credit audit invoice is refused with `SERVICES_RENDERED_EVENT_REQUIRED` when only `first_dispute_package_submitted` exists, and created when `credit_audit_delivered` exists, inserting a `credit_audit` line.

- [ ] **Step 6: Run and commit**

Run: `npx vitest run src/lib/__tests__/billing-readiness.test.ts src/__tests__/api/admin/billing-payable-gate.test.ts src/__tests__/api/admin/credit-audit-billing.test.ts src/__tests__/api/admin/engagement-billing-facts.test.ts`
Expected: PASS.

```bash
git add src/lib/billing-readiness.ts src/lib/billing-facts.ts src/lib/billing-store.ts src/lib/__tests__/billing-readiness.test.ts src/__tests__/api/admin
git commit -m "feat(billing): gate pay-per-delete invoices on verified deletion lines"
```

---

### Task 11: Round invoices

**Files:**
- Create: `src/lib/round-invoice.ts`, `src/lib/__tests__/round-invoice.test.ts`
- Create: `src/lib/round-invoice-store.ts`
- Create: `src/app/api/workspace/clients/[id]/round-invoices/route.ts` (GET list drafts and issued; POST `{ engagementId, round }` creates the draft)
- Create: `src/app/api/workspace/billing/invoices/[id]/issue/route.ts` (POST)
- Modify: `src/lib/billing-store.ts` (void releases charges; export `generateInvoiceNumber`)
- Modify: `src/app/api/workspace/deletion-charges/[id]/route.ts` (auto-draft when `roundReady`)
- Modify: `src/lib/email-service.ts` (add trigger `invoice_issued`)
- Create: `src/__tests__/api/admin/round-invoices.test.ts`

**Interfaces:**
- Produces (pure):

```ts
export interface BillableCharge { id: string; creditorName: string; itemType: NegativeItemType; bureau: SpecificBureau; amountCents: number }
export interface OpenCredit { chargeId: string; creditorName: string; bureau: SpecificBureau; amountCents: number }
export interface ComposedLine { kind: 'deletion' | 'reinsertion_credit'; description: string; amountCents: number; deletionChargeId: string }
export function composeRoundLines(charges: BillableCharge[], credits: OpenCredit[]): { lines: ComposedLine[]; totalCents: number; appliedCreditChargeIds: string[] };
export function lineDescription(charge: { creditorName: string; itemType: NegativeItemType; bureau: SpecificBureau }): string;
```

- Produces (store):
  - `createRoundDraft(input: { clientId; engagementId; round: number; actorUserId; ipAddress; now }): Promise<{ result: 'created'; invoiceId; totalCents } | { result: 'rejected'; status: 404 | 409; code: 'ENGAGEMENT_NOT_FOUND' | 'NOTHING_TO_BILL' | 'ROUND_ALREADY_INVOICED'; error }>`
  - `issueRoundInvoice(input: { invoiceId; actorUserId; ipAddress; now }): Promise<{ result: 'issued' } | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'NOT_DRAFT' | 'INVOICE_NOT_PAYABLE' | 'TOTAL_MISMATCH'; error; blockers? }>`
  - `releaseChargesForVoidedInvoice(tx, invoiceId: string, now: Date): Promise<void>`

- [ ] **Step 1: Write the failing pure test**

```ts
import { describe, expect, it } from 'vitest';
import { composeRoundLines, lineDescription } from '@/lib/round-invoice';

const charge = (id: string, amountCents: number) => ({ id, creditorName: 'Midland Credit', itemType: 'collection' as const, bureau: 'experian' as const, amountCents });
const credit = (chargeId: string, amountCents: number) => ({ chargeId, creditorName: 'LVNV Funding', bureau: 'equifax' as const, amountCents });

describe('composeRoundLines', () => {
  it('lists each charge and totals them', () => {
    const result = composeRoundLines([charge('c-1', 15000), charge('c-2', 20000)], []);
    expect(result.totalCents).toBe(35000);
    expect(result.lines.map((line) => line.amountCents)).toEqual([15000, 20000]);
  });

  it('applies credits only while the total stays above zero', () => {
    const result = composeRoundLines([charge('c-1', 15000)], [credit('r-1', 10000), credit('r-2', 10000)]);
    expect(result.appliedCreditChargeIds).toEqual(['r-1']);
    expect(result.totalCents).toBe(5000);
    expect(result.lines.at(-1)).toMatchObject({ kind: 'reinsertion_credit', amountCents: -10000 });
  });

  it('never applies a credit equal to the total', () => {
    const result = composeRoundLines([charge('c-1', 10000)], [credit('r-1', 10000)]);
    expect(result.appliedCreditChargeIds).toEqual([]);
    expect(result.totalCents).toBe(10000);
  });

  it('formats line descriptions', () => {
    expect(lineDescription({ creditorName: 'Midland Credit', itemType: 'charge_off', bureau: 'transunion' })).toBe('Midland Credit, Charge-off, TransUnion');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/round-invoice.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the pure module**

```ts
import type { NegativeItemType } from '@/db/schema';
import { ITEM_TYPE_LABEL } from '@/lib/fee-terms';
import { bureauName } from '@/lib/item-timeline';
import type { SpecificBureau } from '@/lib/tradeline-matching';

// interfaces as in the Interfaces block

export function lineDescription(charge: { creditorName: string; itemType: NegativeItemType; bureau: SpecificBureau }): string {
  return `${charge.creditorName}, ${ITEM_TYPE_LABEL[charge.itemType]}, ${bureauName(charge.bureau)}`;
}

export function composeRoundLines(charges: BillableCharge[], credits: OpenCredit[]) {
  const lines: ComposedLine[] = charges.map((charge) => ({ kind: 'deletion', description: lineDescription(charge), amountCents: charge.amountCents, deletionChargeId: charge.id }));
  let totalCents = charges.reduce((sum, charge) => sum + charge.amountCents, 0);
  const appliedCreditChargeIds: string[] = [];
  for (const credit of credits) {
    if (totalCents - credit.amountCents <= 0) continue;
    totalCents -= credit.amountCents;
    appliedCreditChargeIds.push(credit.chargeId);
    lines.push({ kind: 'reinsertion_credit', description: `Credit: ${credit.creditorName} reappeared on ${bureauName(credit.bureau)}`, amountCents: -credit.amountCents, deletionChargeId: credit.chargeId });
  }
  return { lines, totalCents, appliedCreditChargeIds };
}
```

- [ ] **Step 4: Implement the store**

`createRoundDraft`, in one transaction:
1. Lock the engagement row `for('update')` to serialise drafts for one engagement.
2. Load `verified` charges for the engagement and round with `invoiceLineItemId IS NULL`. Load open credits: charges with `status = 'reversed'`, `creditLineItemId IS NULL` and `refundPaymentId IS NULL`.
3. `composeRoundLines`. If there are no deletion lines, return `NOTHING_TO_BILL`.
4. Insert the invoice: `status: 'draft'`, `disputeRound: round`, `amount: totalCents`, `invoiceNumber` from `generateInvoiceNumber`, `servicesRenderedEventId: null`, with `servicesRendered: JSON.stringify({ round, deletion_charge_ids })`. Catch the `invoices_one_live_per_round` unique violation (`uniqueViolationConstraint`, also exported from `billing-store.ts`) as `ROUND_ALREADY_INVOICED`.
5. Insert lines. Set `invoiceLineItemId` on each deletion charge and `creditLineItemId` on each applied credit.
6. Re-read the lines' sum and compare with `amount`. On mismatch, throw so the transaction rolls back (a programming error, not a refusal).
7. Audit log `round_invoice_drafted`.

`issueRoundInvoice`:
1. Load the invoice. It must be `draft` with `disputeRound` not null (`NOT_DRAFT` otherwise).
2. Check the line sum equals `amount` (`TOTAL_MISMATCH`).
3. `loadPayableFacts(engagementId, now, invoiceId)` then `decideInvoicePayable`. Not payable returns `INVOICE_NOT_PAYABLE` with blockers.
4. In a transaction, lock the invoice, set `status: 'pending'`, `issuedAt: now`, move each deletion line's charge `verified -> invoiced` (assert `canTransition`), and write audit log `round_invoice_issued`.
5. After commit, `triggerAutomation('invoice_issued', clientId, { invoice_number, amount })`. `email_trigger_type` is a Postgres enum (`db/schema.ts`, `emailTriggerTypeEnum`), used by `email_automation_rules` and `email_send_log`. Add `'invoice_issued'` to `emailTriggerTypeEnum`, run `npm run db:generate`, and check the generated migration is a single `ALTER TYPE "public"."email_trigger_type" ADD VALUE 'invoice_issued';` (name it `drizzle/0057_invoice_issued_trigger.sql`, apply locally only). Add `'invoice_issued'` to `EmailTriggerType` too, and a default template case next to `payment_received` in `email-service.ts`: subject "Your invoice <number> is ready", body linking to the portal. Read how `payment_received` is defined and mirror it. Use or add an `EmailVariables` field for the invoice number and amount.

`releaseChargesForVoidedInvoice(tx, invoiceId, now)`: for deletion lines on the invoice, set the charge `invoiceLineItemId: null`, and `status: 'verified'` where it was `invoiced`. For credit lines, set `creditLineItemId: null` on the credited charge. In `applyLedgerCommand`, when `input.command.type === 'void'` and the decision is ok, call it inside the same transaction.

Add the auto-draft in `deletion-charges/[id]/route.ts`: when `reviewCharge` returns `roundReady: true`, call `createRoundDraft` and ignore `NOTHING_TO_BILL` and `ROUND_ALREADY_INVOICED`. Return `{ status, draft_invoice_id }`.

- [ ] **Step 5: Route tests**

`round-invoices.test.ts` (mock the store): capability refusal on both routes; POST round maps `NOTHING_TO_BILL` to 409; issue maps `INVOICE_NOT_PAYABLE` to 409 with `blockers` and their `describeBlocker` text under `messages`.

Add a store-level test in `src/lib/__tests__/round-invoice-store.test.ts` for `releaseChargesForVoidedInvoice`, using a mocked `tx` that records `update(...).set(...)` calls (`queryChain` from `src/__tests__/fixtures/compliance-gate.ts` shows the chain style). Assert that it sets `status: 'verified'` and `invoiceLineItemId: null`.

- [ ] **Step 6: Run and commit**

Run: `npx vitest run src/lib/__tests__/round-invoice.test.ts src/lib/__tests__/round-invoice-store.test.ts src/__tests__/api/admin/round-invoices.test.ts src/__tests__/api/admin/billing-payable-gate.test.ts`
Expected: PASS.

```bash
git add src/lib/round-invoice.ts src/lib/round-invoice-store.ts src/lib/billing-store.ts src/lib/email-service.ts src/lib/__tests__ src/app/api/workspace/clients/[id]/round-invoices src/app/api/workspace/billing/invoices/[id]/issue src/app/api/workspace/deletion-charges src/__tests__/api/admin/round-invoices.test.ts
git commit -m "feat(billing): invoice verified deletions once per dispute round"
```

---

### Task 12: Reinsertion window (pure) and check

**Files:**
- Create: `src/lib/reinsertion-window.ts`, `src/lib/__tests__/reinsertion-window.test.ts`
- Create: `src/lib/reinsertion-check.ts`, `src/lib/__tests__/reinsertion-check.test.ts`
- Modify: `src/lib/post-import-billing.ts`
- Create: `src/app/api/workspace/deletion-charges/[id]/reinsertion/route.ts` (POST `confirm` | `dismiss` | `settle_by_refund`)
- Create: `src/__tests__/api/admin/reinsertion.test.ts`

**Interfaces:**
- Consumes: `addCalendarMonths` from `@/lib/billing-readiness`; `classifyDeletion` (Task 6).
- Produces:
  - `REINSERTION_WINDOW_MONTHS = 6`
  - `isWithinReinsertionWindow(issuedAt: Date, reappearedOn: Date): boolean`
  - Pure `planReinsertionFlags(input: { charges: Array<{ id; bureau; baseline: MatchRow; issuedAt: Date }>; report: { id; bureau; reportDate: Date; approved: boolean }; rows: MatchRow[] }): string[]` (charge ids to flag)
  - `runReinsertionCheck(input: { engagementId; reportId; now }): Promise<{ flagged: number }>`
  - `resolveReinsertion(input: { chargeId; clientId; action: 'confirm' | 'dismiss' | 'settle_by_refund'; refundPaymentId?: string; reason?: string; actorUserId; ipAddress; now }): Promise<{ result: 'updated'; status: DeletionChargeStatus } | { result: 'rejected'; status: 400 | 404 | 409; code: 'NOT_FLAGGED' | 'INVOICE_UNPAID_VOID_FIRST' | 'REFUND_NOT_FOUND' | 'NOT_REVERSED'; error; invoiceId? }>`

- [ ] **Step 1: Write the failing window test**

```ts
import { describe, expect, it } from 'vitest';
import { isWithinReinsertionWindow } from '@/lib/reinsertion-window';

describe('isWithinReinsertionWindow', () => {
  const issued = new Date('2026-01-31T15:00:00Z');
  it('includes the last day of the window', () => {
    expect(isWithinReinsertionWindow(issued, new Date('2026-07-31T23:00:00Z'))).toBe(true);
  });
  it('excludes the day after', () => {
    expect(isWithinReinsertionWindow(issued, new Date('2026-08-01T00:00:00Z'))).toBe(false);
  });
  it('clamps to month end', () => {
    expect(isWithinReinsertionWindow(new Date('2026-08-31T00:00:00Z'), new Date('2027-02-28T12:00:00Z'))).toBe(true);
    expect(isWithinReinsertionWindow(new Date('2026-08-31T00:00:00Z'), new Date('2027-03-01T00:00:00Z'))).toBe(false);
  });
  it('excludes dates before issue', () => {
    expect(isWithinReinsertionWindow(issued, new Date('2026-01-30T00:00:00Z'))).toBe(false);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/reinsertion-window.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the window**

```ts
import { addCalendarMonths } from '@/lib/billing-readiness';

export const REINSERTION_WINDOW_MONTHS = 6;

function utcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function isWithinReinsertionWindow(issuedAt: Date, reappearedOn: Date): boolean {
  const end = addCalendarMonths(issuedAt, REINSERTION_WINDOW_MONTHS).getTime();
  const day = utcDay(reappearedOn);
  return day >= utcDay(issuedAt) && day <= end;
}
```

- [ ] **Step 4: Test and implement `planReinsertionFlags`**

Test cases (in `reinsertion-check.test.ts`): flags a charge when the report covers its bureau, is approved, falls within the window, and `classifyDeletion` returns `present`; does not flag when outside the window, when the bureau is not covered, when the report is not approved, or when the match is only `uncertain`.

Implementation: for each charge, skip unless `report.approved`, the report covers the bureau (same `covers` rule as Task 8: move `covers` into `src/lib/tradeline-matching.ts` as `reportCoversBureau(reportBureau, bureau)` and use it in both places), and `isWithinReinsertionWindow(charge.issuedAt, report.reportDate)`. Then flag when `classifyDeletion({ baseline, bureau, newRows: rows }).kind === 'present'`.

`runReinsertionCheck` loads only `invoiced` charges with `reinsertionFlaggedAt IS NULL`, joined through their deletion line to the invoice's `issuedAt`. Load the baseline rows as in Task 8. Set `reinsertionFlaggedAt = now` and `reinsertionReportId` on flagged charges, with audit log `deletion_charge_reinsertion_flagged`. Call it from `runPostImportBilling` after detection, inside the same try/catch.

- [ ] **Step 5: Implement `resolveReinsertion` and the route**

- `dismiss`: requires a flag; clears `reinsertionFlaggedAt` and `reinsertionReportId`, with audit `reason`.
- `confirm`: requires a flag. Load the charge's invoice through its deletion line. If the invoice status is `draft` or `pending` with nothing paid (`summarizeInvoice(...).netPaidCents === 0`), return `INVOICE_UNPAID_VOID_FIRST` with `invoiceId`. After staff void it, the charge is back at `verified` (Task 11); move it to `rejected` with `rejectionReason: 'reinserted'`. Allow `confirm` on a `verified` charge with a flag for that path. If the invoice is paid, set `reversed`, `reversedAt`, `reversedById`, `reversalReason`. In both cases, create a task for staff with the `tasks` table insert pattern from `src/app/api/workspace/tasks/route.ts`: title `Re-dispute reinserted item: <creditor> (<Bureau>)`, linked to the client, not visible to the client.
- `settle_by_refund`: the charge must be `reversed` with `creditLineItemId IS NULL`. `refundPaymentId` must be an `invoice_payments` row of kind `refund` for the same client (`REFUND_NOT_FOUND`). Sets `refundPaymentId`.

Partial payment edge: if the invoice is partly paid, treat it as paid (reverse and credit). That keeps issued invoices immutable.

Route, capability `billing:client`: maps codes `NOT_FLAGGED` 409, `INVOICE_UNPAID_VOID_FIRST` 409 (body includes `invoice_id`), `REFUND_NOT_FOUND` 400, `NOT_REVERSED` 409.

- [ ] **Step 6: Run, validate, commit**

Run: `npx vitest run src/lib/__tests__/reinsertion-window.test.ts src/lib/__tests__/reinsertion-check.test.ts src/__tests__/api/admin/reinsertion.test.ts`
Expected: PASS. Then `npm run validate`.

```bash
git add src/lib/reinsertion-window.ts src/lib/reinsertion-check.ts src/lib/post-import-billing.ts src/lib/tradeline-matching.ts src/lib/deletion-detection.ts src/lib/__tests__ src/app/api/workspace/deletion-charges src/__tests__/api/admin/reinsertion.test.ts
git commit -m "feat(billing): flag and settle reinserted deletions within six months"
```

---

### Task 13: Audit report release and the audit fee event

**Files:**
- Create: `src/app/api/workspace/audit-reports/[id]/release/route.ts`
- Create: `src/lib/audit-report-release.ts`, `src/lib/__tests__/audit-report-release.test.ts`
- Modify: `src/app/api/workspace/clients/[id]/audit-report/route.ts:247-345` (POST saves as `draft` with an optional `serviceEngagementId`)
- Modify: `src/app/api/portal/audit-report/route.ts:55-60` and `src/app/api/portal/audit-report/view/route.ts` (only `released`)
- Create: `src/__tests__/api/portal/audit-report-release.test.ts`, `src/__tests__/api/admin/audit-report-release.test.ts`

**Interfaces:**
- Produces: `releaseAuditReport(input: { reportId; actorUserId; ipAddress; now }): Promise<{ result: 'released'; servicesRenderedEventId: string | null } | { result: 'rejected'; status: 404 | 409; code: 'NOT_FOUND' | 'ALREADY_RELEASED'; error }>`

- [ ] **Step 1: Write the failing portal test**

Mock `@/db/client` with `queryChain`. Assert the audit report query includes the `release_status = 'released'` condition. The simplest robust assertion is behavioural: the mocked `where` receives a condition, and the route returns `has_report: false` (or the route's real field name, which you should read first) when the only report is a draft. Make the mock return rows according to the condition by checking whether the SQL text of the condition contains `release_status`. If that proves brittle, extract the query into `loadReleasedAuditReport(clientId)` in `src/lib/audit-report-release.ts`, mock that in the route test, and test the function's condition with a drizzle `PgDialect().sqlToQuery(...)` assertion:

```ts
import { PgDialect } from 'drizzle-orm/pg-core';
import { releasedAuditReportCondition } from '@/lib/audit-report-release';

it('only selects released reports for the client', () => {
  const query = new PgDialect().sqlToQuery(releasedAuditReportCondition('client-1'));
  expect(query.sql).toContain('"release_status" = $');
  expect(query.params).toEqual(expect.arrayContaining(['client-1', 'released']));
});
```

Use this second form.

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/audit-report-release.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`src/lib/audit-report-release.ts`:

```ts
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { auditReports, paymentAuditLog, serviceEngagements, servicesRenderedEvents } from '@/db/schema';

export function releasedAuditReportCondition(clientId: string) {
  return and(eq(auditReports.clientId, clientId), eq(auditReports.releaseStatus, 'released'))!;
}

export async function releaseAuditReport(input: { reportId: string; actorUserId: string; ipAddress: string | null; now: Date }) {
  return db.transaction(async (tx) => {
    const [report] = await tx.select().from(auditReports).where(eq(auditReports.id, input.reportId)).limit(1).for('update');
    if (!report) return { result: 'rejected' as const, status: 404 as const, code: 'NOT_FOUND' as const, error: 'Audit report not found' };
    if (report.releaseStatus === 'released') return { result: 'rejected' as const, status: 409 as const, code: 'ALREADY_RELEASED' as const, error: 'This audit report is already released' };

    await tx.update(auditReports).set({ releaseStatus: 'released', releasedAt: input.now, releasedById: input.actorUserId }).where(eq(auditReports.id, report.id));

    let servicesRenderedEventId: string | null = null;
    if (report.serviceEngagementId) {
      const [engagement] = await tx.select({ serviceType: serviceEngagements.serviceType }).from(serviceEngagements).where(eq(serviceEngagements.id, report.serviceEngagementId)).limit(1);
      if (engagement?.serviceType === 'credit_audit') {
        servicesRenderedEventId = randomUUID();
        await tx.insert(servicesRenderedEvents).values({
          id: servicesRenderedEventId,
          clientId: report.clientId,
          serviceEngagementId: report.serviceEngagementId,
          eventType: 'credit_audit_delivered',
          occurredAt: input.now,
          recordedById: input.actorUserId,
          notes: `Audit report ${report.id} released to client`,
          createdAt: input.now,
        });
      }
    }

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: report.clientId,
      action: 'audit_report_released',
      details: JSON.stringify({ audit_report_id: report.id, services_rendered_event_id: servicesRenderedEventId }),
      performedById: input.actorUserId,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });

    return { result: 'released' as const, servicesRenderedEventId };
  });
}
```

Check the `servicesRenderedEvents` insert fields against `services-rendered-events/route.ts:96` and match them.

Portal routes: replace `.where(eq(auditReports.clientId, client.id))` with `.where(releasedAuditReportCondition(client.id))`.

Workspace audit-report POST: accept optional `service_engagement_id` (validated to belong to the client), and insert with `releaseStatus: 'draft'`. If the route currently emails the report to the client (`sentViaEmail`), email it only on release instead: move that call into the release route after `releaseAuditReport` succeeds.

Release route: POST, capability `clients:write`. Map rejected codes to statuses.

- [ ] **Step 4: Route tests**

Admin: capability refusal; 409 for `ALREADY_RELEASED`. Portal: the route uses `releasedAuditReportCondition` (mock the module and assert it was called with the client id).

- [ ] **Step 5: Run and commit**

Run: `npx vitest run src/lib/__tests__/audit-report-release.test.ts src/__tests__/api/admin/audit-report-release.test.ts src/__tests__/api/portal`
Expected: PASS.

```bash
git add src/lib/audit-report-release.ts src/lib/__tests__/audit-report-release.test.ts src/app/api/workspace/audit-reports src/app/api/workspace/clients/[id]/audit-report/route.ts src/app/api/portal/audit-report src/__tests__
git commit -m "feat(audit): require release approval before clients see audit reports"
```

---

### Task 14: Staff billing panels

**Files:**
- Create: `src/components/workspace/client-detail/billing/FeeTermsPanel.tsx`
- Create: `src/components/workspace/client-detail/billing/DeletionChargesPanel.tsx`
- Create: `src/components/workspace/client-detail/billing/DeletionEvidenceDialog.tsx`
- Create: `src/components/workspace/client-detail/billing/BureauLetterUploadDialog.tsx`
- Create: `src/components/workspace/client-detail/billing/RoundInvoicesPanel.tsx`
- Create: `src/components/workspace/client-detail/billing/api.ts` (typed fetch helpers)
- Modify: `src/components/workspace/client-detail/BillingTab.tsx` (render the panels above the existing invoice list)
- Create: `src/components/workspace/client-detail/billing/__tests__/DeletionChargesPanel.test.tsx`, `RoundInvoicesPanel.test.tsx`, `FeeTermsPanel.test.tsx`

**Interfaces:**
- Consumes: routes from Tasks 5, 8, 9, 11 and 12; `ITEM_TYPE_LABEL` (Task 3); `bureauName` from `@/lib/item-timeline`.

Before writing, read `BillingTab.tsx` fully and reuse its `Card`, `Button`, `Modal`, toast and formatting conventions. Follow `src/components/AGENTS.md`. Use the existing `Modal` in `BillingTab.tsx`; if it lacks focus trapping and Escape handling, extract it to `billing/Dialog.tsx` and add both (Phase 3 makes it the shared dialog).

- [ ] **Step 1: Write the failing component tests**

`DeletionChargesPanel.test.tsx`:

```tsx
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { DeletionChargesPanel } from '@/components/workspace/client-detail/billing/DeletionChargesPanel';

const charges = [
  { id: 'c-1', bureau: 'experian', creditorName: 'Midland Credit', accountNumberMasked: '****1234', itemType: 'collection', amountCents: 15000, status: 'detected', disputeRound: 1, proofKind: 'report_absence', matchConfidence: 100, matchSignals: { kind: 'gone' }, baselineReportId: 'r-1', proofReportId: 'r-2', proofDocumentName: null, reinsertionFlaggedAt: null, invoiceLineItemId: null },
  { id: 'c-2', bureau: 'equifax', creditorName: 'LVNV Funding', accountNumberMasked: null, itemType: 'charge_off', amountCents: 20000, status: 'needs_review', disputeRound: 1, proofKind: 'report_absence', matchConfidence: 50, matchSignals: { kind: 'uncertain', reason: 'possible_transfer' }, baselineReportId: 'r-1', proofReportId: 'r-2', proofDocumentName: null, reinsertionFlaggedAt: null, invoiceLineItemId: null },
];

describe('DeletionChargesPanel', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'verified' }), { status: 200 })) as never;
  });

  it('groups charges by status with the review count first', () => {
    render(<DeletionChargesPanel clientId="client-1" charges={charges as never} onChanged={vi.fn()} />);
    expect(screen.getByRole('tab', { name: /Needs review \(1\)/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Detected \(1\)/ })).toBeInTheDocument();
  });

  it('shows the transfer warning and requires the acknowledgement before verifying', async () => {
    render(<DeletionChargesPanel clientId="client-1" charges={charges as never} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('tab', { name: /Needs review/ }));
    await userEvent.click(screen.getByRole('button', { name: /Review LVNV Funding/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/may have been sold or transferred/i)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Verify deletion' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /I checked/ }));
    expect(within(dialog).getByRole('button', { name: 'Verify deletion' })).toBeEnabled();
  });

  it('requires a reason to reject', async () => {
    render(<DeletionChargesPanel clientId="client-1" charges={charges as never} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Review Midland Credit/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(within(dialog).getByRole('button', { name: 'Confirm rejection' })).toBeDisabled();
  });
});
```

`RoundInvoicesPanel.test.tsx`: shows one "Bill round N" button per round with verified, unbilled charges; a draft invoice shows its lines and total and an "Issue invoice" button; a 409 response with `messages` shows each message (the plain-language blockers).

`FeeTermsPanel.test.tsx`: draft terms show editable price inputs in dollars and save cents; locked terms show a "Locked at signing" badge, no inputs, and a "Revise prices (new agreement)" button.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/components/workspace/client-detail/billing`
Expected: FAIL.

- [ ] **Step 3: Implement the panels**

Behaviour to implement (copy uses plain words; no internal codes are shown to staff):

- **FeeTermsPanel**: title "Fee terms". Shows the price table: item type label, price per bureau, then "Credit audit" when present. Draft: inputs in dollars (convert with `Math.round(Number(value) * 100)`; reject anything that isn't a positive amount with up to 2 decimals), and "Save prices". No terms: "Create from standard price list" (POST). Locked: badge "Locked at signing on <date>".
- **DeletionChargesPanel**: tabs Needs review / Detected / Verified / Invoiced / Reversed, each with a count. Rows show creditor, masked account, item type, bureau, round, price, and a "Review <creditor>" button for detected and needs-review rows. A warning row appears at the top when the API reported fee terms not locked: "Fee terms are not locked for this engagement. Deletions can't be priced until the agreement is signed." Buttons: "Upload bureau letter", "Re-check latest report".
- **DeletionEvidenceDialog**: two columns, "Before" (baseline report date, creditor, masked account, date opened, balance) and "After" (proof report date and "Not found on this report", or the matched candidate's fields; or the letter file name with a download link). For `needs_review`, a warning matching the reason: `possible_transfer` gives "A new collection on this bureau may be this debt sold or transferred. Check before verifying."; `weak_candidate` gives "Something similar is still on the report."; `no_tradeline_identity` gives "This item has no date opened, so it can't be matched automatically."; `letter_contradicted_by_report` gives "A newer report still shows this item." The checkbox "I checked this and the item is deleted" gates Verify. Reject opens a reason textarea, and "Confirm rejection" stays disabled while it is empty. Reinsertion-flagged invoiced charges show "This item is back on <Bureau> (report <date>)" with "Confirm reinsertion" and "Dismiss". A 409 `INVOICE_UNPAID_VOID_FIRST` response shows "Void invoice <number> first, then confirm again."
- **BureauLetterUploadDialog**: file input (PDF, PNG, JPEG), then a checklist of disputes that have no live charge, grouped by round, each showing creditor and bureau. Submit posts multipart.
- **RoundInvoicesPanel**: per round, verified unbilled count and total, "Bill round N". Drafts list their lines (credit lines in green with a minus sign), the total, and "Issue invoice". A refusal lists the `messages`.

Fetch helpers in `api.ts` return `{ ok: true, data } | { ok: false, status, body }` and never throw on HTTP errors.

- [ ] **Step 4: Wire into BillingTab**

`BillingTab` loads fee terms, charges and round invoices for the client's active engagement (it already loads engagements; reuse that) and renders `FeeTermsPanel`, `DeletionChargesPanel` and `RoundInvoicesPanel` above the existing invoice list, only when the engagement is Credit Restoration on pay-per-delete. For Credit Audit engagements it renders `FeeTermsPanel` only. Each panel's `onChanged` reloads all three.

- [ ] **Step 5: Run tests and check in the browser**

Run: `npx vitest run src/components/workspace/client-detail`
Expected: PASS.

Then start `npm run dev`, open a client with seeded data on a local database, and check the panels at desktop and 375px widths: no horizontal scroll, dialogs open and close with Escape, and no console errors. (Use the `run` skill if available.)

- [ ] **Step 6: Commit**

```bash
git add src/components/workspace/client-detail
git commit -m "feat(billing): add fee terms, deletion review and round invoice panels"
```

---

### Task 15: Fee schedule editor, parser review button, audit release button

**Files:**
- Create: `src/components/admin/FeeScheduleEditor.tsx`, `src/components/admin/__tests__/FeeScheduleEditor.test.tsx`
- Modify: `src/app/admin/settings/page.tsx` (add a "Billing prices" section with the editor, visible to roles with `billing:system`; read how the page gates other sections and match it)
- Modify: `src/components/workspace/client-detail/ReportsTab.tsx` (per report: "Approve parse" / "Reject parse" when `parser_review_status` is `needs_review`)
- Modify: `src/app/workspace/clients/[id]/audit-report/page.tsx` (the "Save" action asks for the engagement when the client has a Credit Audit engagement; saved drafts show "Release to client")
- Modify: `src/app/workspace/clients/[id]/page.tsx:120-130` (the save-to-history call sends `service_engagement_id` when one Credit Audit engagement exists)

- [ ] **Step 1: Write the failing editor test**

The test covers: lists versions with status badges; "New version" opens prefilled with the active version's prices; the save button is disabled until "Any other item" has a price; "Activate" asks for confirmation in an in-page dialog (not `window.confirm`) stating "Clients who already signed keep their prices."

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/components/admin/__tests__/FeeScheduleEditor.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement the editor and the two buttons**

The editor uses the Task 4 routes. The parser review buttons POST to the Task 8 route, then call `onDataChanged`; on approve, show a toast "Report approved. Deletions were checked." The release button POSTs to the Task 13 route and shows "Released to client".

Add a test to `ReportsTab`'s existing test file (create `src/components/workspace/client-detail/__tests__/ReportsTab.test.tsx` if none exists): the buttons appear only for `needs_review` reports.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run src/components/admin src/components/workspace/client-detail`
Expected: PASS.

```bash
git add src/components/admin src/app/admin/settings/page.tsx src/components/workspace/client-detail src/app/workspace/clients
git commit -m "feat(billing): add fee schedule editor, parse approval and audit release actions"
```

---

### Task 16: Client portal invoices

**Files:**
- Create: `src/app/api/portal/invoices/route.ts`
- Create: `src/lib/portal-invoices.ts`, `src/lib/__tests__/portal-invoices.test.ts`
- Create: `src/components/portal/PortalInvoices.tsx`, `src/components/portal/__tests__/PortalInvoices.test.tsx`
- Modify: `src/app/portal/page.tsx` (render `PortalInvoices`)

**Interfaces:**
- Produces: pure `toPortalInvoice(invoice, lines, charges, reports): PortalInvoice`, where

```ts
export interface PortalInvoice {
  id: string; invoiceNumber: string; status: 'pending' | 'paid' | 'refunded'; issuedAt: string; totalCents: number; balanceCents: number;
  lines: Array<{ description: string; amountCents: number; proof: null | { kind: 'report_absence'; beforeReportDate: string | null; afterReportDate: string | null } | { kind: 'bureau_letter'; letterName: string | null }; accountNumberMasked: string | null }>;
}
```

- [ ] **Step 1: Write the failing pure test**

Covers: draft and void invoices are excluded; each deletion line carries its proof dates; credit lines have no proof; `balanceCents` comes from `summarizeInvoice`. No internal ids for reports or charges, and no `matchSignals`, appear in the output (assert with `expect(JSON.stringify(result)).not.toContain('r-1')`).

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/__tests__/portal-invoices.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

The route authenticates like the other portal routes (read `src/app/api/portal/audit-report/route.ts` lines 20-40 and copy its session-to-client lookup). It loads only that client's invoices with `status in ('pending','paid','refunded')`, their lines, the charges behind deletion lines, and the reports' `reportDate` (or `uploadedAt` when null), then maps with `toPortalInvoice`.

`PortalInvoices` shows each invoice with number, issue date, status, total and balance, and expandable lines. Deletion lines show "Before: on your report dated <date> · After: not on your report dated <date>", or "Proof: bureau letter <name>". It shows nothing when there are no invoices.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run src/lib/__tests__/portal-invoices.test.ts src/components/portal/__tests__/PortalInvoices.test.tsx`
Expected: PASS.

```bash
git add src/app/api/portal/invoices src/lib/portal-invoices.ts src/lib/__tests__/portal-invoices.test.ts src/components/portal src/app/portal/page.tsx
git commit -m "feat(portal): show issued invoices with deletion proof"
```

---

### Task 17: Backfill review for past deletions

**Files:**
- Create: `src/app/api/workspace/clients/[id]/deletion-charges/backfill/route.ts`
- Modify: `src/lib/deletion-detection.ts` (export `runBackfillDetection`)
- Modify: `src/components/workspace/client-detail/billing/DeletionChargesPanel.tsx` (a "Review past deletions" button)
- Create: tests next to the Task 8 and Task 14 tests

**Interfaces:**
- Produces: `runBackfillDetection(input: { engagementId; now }): Promise<{ created: number }>`: for disputes whose recorded outcome is `deleted`, it runs `planDetection` against the newest approved report after the dispute's `responseReceivedAt`. If there is none, it creates a `needs_review` charge with `matchSignals.reason = 'backfill_without_report'` and no proof report. Every backfilled charge is created as `needs_review`, never `detected`, so each one needs staff verification as the spec requires.

- [ ] **Step 1: Write the failing test**

In `deletion-detection.test.ts`, add a test for a pure `planBackfill(facts)` that wraps `planDetection` and forces `status: 'needs_review'` on every planned charge.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/__tests__/deletion-detection.test.ts` and confirm FAIL. Implement `planBackfill` and `runBackfillDetection`, and the POST route (capability `billing:client`). Run again and confirm PASS.

- [ ] **Step 3: Commit**

```bash
git add src/lib/deletion-detection.ts src/app/api/workspace/clients/[id]/deletion-charges/backfill src/components/workspace/client-detail/billing src/lib/__tests__/deletion-detection.test.ts
git commit -m "feat(billing): let staff review past deletions for billing"
```

---

### Task 18: ADR, glossary, final validation

**Files:**
- Create: `docs/adr/0006-bill-deletions-per-bureau.md`
- Modify: `CONTEXT.md` (glossary)
- Modify: `docs/adr/0002-gate-billing-by-services-rendered.md` (add "Amended by ADR 0006" under Status)

- [ ] **Step 1: Write ADR 0006**

Match the section headings of ADR 0002 (Status, Context, Decision, Consequences). Decision bullets:
- The billable unit is one Deletion of one tradeline from one bureau.
- Proof is a newer approved report without the item, or an uploaded bureau letter. Staff verify every charge.
- Charges are priced from Client Fee Terms frozen at signing.
- Verified charges are invoiced once per dispute round.
- A reinsertion within 6 calendar months of the invoice's issue date reverses the charge, settled by credit or refund.
- The engagement-level Results-Verified Billing Lock still applies to invoices with only legacy lines.

- [ ] **Step 2: Add glossary entries to `CONTEXT.md`**

Under the Glossary, after "Closed": Deletion Charge, Fee Schedule, Client Fee Terms, Round Invoice, Reinsertion Credit, each defined in one or two sentences consistent with the spec. Update "Payment Collection" to say invoices are composed of lines, and that live collection is still deferred to Phase 2.

- [ ] **Step 3: Full validation**

Run: `npm run validate`
Expected: lint, typecheck, all tests and build pass. Record the test count in the commit message body.

Run: `rg -n "QUALIFYING_SERVICES_RENDERED_EVENT|TODO|TBD" src db docs/adr`
Expected: no matches introduced by this plan.

- [ ] **Step 4: Commit**

```bash
git add docs/adr CONTEXT.md
git commit -m "docs: record per-bureau deletion billing decision and glossary"
```

## Release checklist (for the owner, not the agent)

1. Run `scripts/billing-enum-precheck.ts` against production read-only and review any unknown values.
2. Back up production, then apply migrations `0055` and `0056`.
3. Run `scripts/backfill-legacy-fee-terms.ts` in dry-run mode, review the output, then `--apply`.
4. Create and activate the first fee schedule in Settings → Billing prices.
5. For each active pay-per-delete client, check the Billing tab for the "fee terms are not locked" warning.
