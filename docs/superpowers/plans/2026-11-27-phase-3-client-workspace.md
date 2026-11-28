# Phase 3: Client Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the staff client page as one route per tab with a sticky sidebar and stage stepper, add a Documents tab with review, client requests with automatic email reminders (including re-import requests), manual score entry, and a Messages tab with a communications feed.

**Architecture:** A server `layout.tsx` under `src/app/workspace/clients/[id]/` loads a small `ClientSummary` and renders the sidebar, stepper and tab navigation. Each tab is a server `page.tsx` that calls a loader in `src/lib/client-workspace/` and passes the result to the existing client components. Rules (stage grouping, next action, reminder schedule, re-import timing, feed merging) are pure functions with unit tests. Requests and reminders are stored in a new `client_requests` table and driven by a daily cron route.

**Tech Stack:** Next.js 16 App Router (server components, `loading.tsx`, `error.tsx`), Drizzle ORM 0.45, zod 4, Vitest + Testing Library, Recharts (existing), Cloudflare R2.

**Spec:** `docs/superpowers/specs/2026-11-27-client-workspace-design.md` (read it in full before starting).

## Global Constraints

- Branch: `feat/client-workspace`, created from `main` after Phase 1 merges. Phase 3 uses `src/lib/enum-precheck.ts` from Phase 1 Task 1; if Phase 1 has not merged, create that helper first as Phase 1 Task 1 steps 1 to 4 describe.
- Every server page and loader authorizes with `requireCapability` (`clients:read` to view; `clients:write` for staff document uploads, reviews and manual scores; `messages:write` to send messages). A refused page calls `redirect('/workspace')`.
- Any loader that returns decrypted client contact data calls `recordSensitiveRead(db, { kind: 'client_record', actorUserId, clientId, route, requestId })` once per request, as `src/app/api/workspace/clients/[id]/route.ts:77` does. `requestId` comes from the `x-request-id` header (`headers()`), falling back to `'unavailable'`.
- Wrap loaders shared between `layout.tsx` and `page.tsx` in React `cache()` so one request loads them once and records one sensitive read.
- Names and contact fields are decrypted with `decryptClientName` / `decryptClientData`. Encrypted values are never sent to the browser.
- JSON columns are `text` holding JSON, validated with zod.
- Migrations: `npm run db:generate`, hand-edit where told, apply locally only with `npm run db:migrate`. Never touch production.
- New email trigger types need both the TypeScript union `EmailTriggerType` in `src/lib/email-service.ts` and the Postgres enum `emailTriggerTypeEnum` in `db/schema.ts` (`ALTER TYPE ... ADD VALUE`).
- Reminder days: 2, 5, 10 after `requested_at`; escalate 3 days after the third reminder; clients with `email_enabled = false` escalate on day 2. Re-import request opens 35 days after a round is first sent, or when every dispute in the round has a response.
- UI: Tailwind utility classes only, existing `src/components/ui` primitives, 16px side gutter at 375px, no horizontal page scroll, no colour-only status. Follow `src/components/AGENTS.md` and `src/app/workspace/AGENTS.md`.
- Run touched tests after every code step; `npm run typecheck && npm run lint` before every commit; `npm run validate` at the end of Tasks 5, 10 and 15.
- Conventional Commits, each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## File map

| File | Responsibility |
|---|---|
| `src/lib/client-workspace/stages.ts` | Lifecycle enum values, `stageGroupFor`, `setEngagementStage` |
| `src/lib/client-workspace/next-action.ts` | Pure `deriveNextAction` |
| `src/lib/client-workspace/loaders.ts` | `loadClientCore`, `loadClientCreditData`, `loadClientSummary` (cached) |
| `src/lib/client-workspace/stage-steps.ts` | Per-stage internal steps derived from data |
| `src/lib/client-requests/rules.ts` | Pure `decideReminder`, `decideReimportRequest` |
| `src/lib/client-requests/store.ts` | Open, fulfil, cancel, escalate requests |
| `src/lib/client-requests/hooks.ts` | Called from agreement, document, report and stage code paths |
| `src/lib/client-documents/store.ts` | Upload, list, review documents |
| `src/lib/client-documents/legacy-mapping.ts` | Pure mapping of legacy `client_documents` types |
| `src/lib/communications-feed.ts` | Feed loader and pure merge |
| `src/app/api/cron/client-reminders/route.ts` | Daily reminders, escalations, re-import requests |
| `src/app/workspace/clients/[id]/layout.tsx` and tab folders | Route-per-tab UI |
| `src/components/ui/Dialog.tsx` | Shared accessible dialog |
| `src/components/workspace/client-detail/ClientSidebar.tsx`, `StageStepper.tsx`, `ClientTabNav.tsx` | Layout pieces |
| `src/components/workspace/client-detail/DocumentsTab.tsx`, `ScoresTab.tsx`, `MessagesTab.tsx`, `CommunicationsFeed.tsx`, `ChecklistCards.tsx` | New tab content |

---

### Task 1: Engagement lifecycle enum and stage grouping

**Files:**
- Create: `src/lib/client-workspace/stages.ts`, `src/lib/client-workspace/__tests__/stages.test.ts`
- Modify: `db/schema.ts` (`engagementLifecycleStageEnum`; `serviceEngagements.lifecycleStage`)
- Modify: `scripts/billing-enum-precheck.ts` (add the lifecycle check; rename the file to `scripts/enum-precheck.ts` and update its header comment)
- Modify: `src/app/api/workspace/service-engagements/route.ts:100-160` (write through `setEngagementStage`)
- Create: `drizzle/<next>_engagement_lifecycle_enum.sql`

**Interfaces:**
- Produces:

```ts
export const ENGAGEMENT_LIFECYCLE_STAGES = [
  'lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window',
  'onboarding_documents_required', 'ready_for_first_work', 'active_dispute_cycle', 'awaiting_response',
  'results_review', 'next_round_or_completed', 'maintenance_monitoring', 'closed',
] as const;
export type EngagementLifecycleStage = (typeof ENGAGEMENT_LIFECYCLE_STAGES)[number];
export type StageGroup = 'lead' | 'consultation' | 'agreement' | 'onboarding' | 'active' | 'completed';
export const STAGE_GROUPS: readonly StageGroup[];
export function stageGroupFor(stage: EngagementLifecycleStage): StageGroup;
export function stageCaption(stage: EngagementLifecycleStage): string; // "Cancellation window"
export async function setEngagementStage(input: { engagementId: string; stage: EngagementLifecycleStage; now: Date }): Promise<{ result: 'updated' } | { result: 'not_found' }>;
```

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest';
import { ENGAGEMENT_LIFECYCLE_STAGES, STAGE_GROUPS, stageCaption, stageGroupFor } from '@/lib/client-workspace/stages';

describe('stage grouping', () => {
  it('maps every canonical stage to one of the six groups', () => {
    const expected: Record<string, string> = {
      lead: 'lead', consultation_scheduled: 'consultation', qualified: 'consultation',
      agreement_sent: 'agreement', agreement_signed: 'agreement', cancellation_window: 'agreement',
      onboarding_documents_required: 'onboarding', ready_for_first_work: 'onboarding',
      active_dispute_cycle: 'active', awaiting_response: 'active', results_review: 'active', next_round_or_completed: 'active',
      maintenance_monitoring: 'completed', closed: 'completed',
    };
    for (const stage of ENGAGEMENT_LIFECYCLE_STAGES) expect(stageGroupFor(stage)).toBe(expected[stage]);
    expect(STAGE_GROUPS).toEqual(['lead', 'consultation', 'agreement', 'onboarding', 'active', 'completed']);
  });

  it('captions stages in plain words', () => {
    expect(stageCaption('cancellation_window')).toBe('Cancellation window');
    expect(stageCaption('next_round_or_completed')).toBe('Next round or completed');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/client-workspace/__tests__/stages.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

```ts
import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { clients, serviceEngagements } from '@/db/schema';

export const ENGAGEMENT_LIFECYCLE_STAGES = [
  'lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window',
  'onboarding_documents_required', 'ready_for_first_work', 'active_dispute_cycle', 'awaiting_response',
  'results_review', 'next_round_or_completed', 'maintenance_monitoring', 'closed',
] as const; // Step 4 replaces this literal with engagementLifecycleStageEnum.enumValues
export type EngagementLifecycleStage = (typeof ENGAGEMENT_LIFECYCLE_STAGES)[number];
export type StageGroup = 'lead' | 'consultation' | 'agreement' | 'onboarding' | 'active' | 'completed';
export const STAGE_GROUPS: readonly StageGroup[] = ['lead', 'consultation', 'agreement', 'onboarding', 'active', 'completed'];

const GROUP: Record<EngagementLifecycleStage, StageGroup> = {
  lead: 'lead',
  consultation_scheduled: 'consultation', qualified: 'consultation',
  agreement_sent: 'agreement', agreement_signed: 'agreement', cancellation_window: 'agreement',
  onboarding_documents_required: 'onboarding', ready_for_first_work: 'onboarding',
  active_dispute_cycle: 'active', awaiting_response: 'active', results_review: 'active', next_round_or_completed: 'active',
  maintenance_monitoring: 'completed', closed: 'completed',
};

export function stageGroupFor(stage: EngagementLifecycleStage): StageGroup {
  return GROUP[stage];
}

export function stageCaption(stage: EngagementLifecycleStage): string {
  const words = stage.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export async function setEngagementStage(input: { engagementId: string; stage: EngagementLifecycleStage; now: Date }) {
  return db.transaction(async (tx) => {
    const [engagement] = await tx
      .update(serviceEngagements)
      .set({ lifecycleStage: input.stage, updatedAt: input.now })
      .where(eq(serviceEngagements.id, input.engagementId))
      .returning({ clientId: serviceEngagements.clientId });
    if (!engagement) return { result: 'not_found' as const };
    await tx.update(clients).set({ stage: stageGroupFor(input.stage), updatedAt: input.now }).where(eq(clients.id, engagement.clientId));
    return { result: 'updated' as const };
  });
}
```

`clients.stage` uses `clientStageEnum` (`lead`, `consultation`, `agreement`, `onboarding`, `active`, `completed`), which is exactly `StageGroup`. Add a type test: `const check: StageGroup[] = clientStageEnum.enumValues;` compiles only if they match.

- [ ] **Step 4: Schema, precheck, migration**

`db/schema.ts`:

```ts
export const engagementLifecycleStageEnum = pgEnum('engagement_lifecycle_stage', [
  'lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window',
  'onboarding_documents_required', 'ready_for_first_work', 'active_dispute_cycle', 'awaiting_response',
  'results_review', 'next_round_or_completed', 'maintenance_monitoring', 'closed',
]);
// serviceEngagements:
lifecycleStage: engagementLifecycleStageEnum('lifecycle_stage').default('lead').notNull(),
```

Make `ENGAGEMENT_LIFECYCLE_STAGES` in `stages.ts` equal `engagementLifecycleStageEnum.enumValues` (import it) instead of repeating the list, and keep the test.

Add to the precheck script's `CHECKS`: `{ table: 'service_engagements', column: 'lifecycle_stage', allowed: <the 14 values> }`. Generate the migration and add the same guarded `DO $$ ... RAISE EXCEPTION ... $$` block and `USING "lifecycle_stage"::"public"."engagement_lifecycle_stage"` cast as Phase 1 Task 1 Step 7, dropping and restoring the default around the type change.

Run the precheck locally. If any value is unknown, stop and report it to the owner.

- [ ] **Step 5: Route through `setEngagementStage`**

In `service-engagements/route.ts`, validate `lifecycle_stage` with `z.enum(engagementLifecycleStageEnum.enumValues)` (400 on failure) and replace the direct `update(serviceEngagements).set({ lifecycleStage })` with `setEngagementStage`. Keep the existing `ready_for_first_work` gate at line 143 before the call. Run `rg -n "lifecycleStage:" src` and route every other write through `setEngagementStage`.

- [ ] **Step 6: Run and commit**

Run: `npx vitest run src/lib/client-workspace src/__tests__/api/admin` then `npm run typecheck && npm run lint`
Expected: PASS.

```bash
git add db/schema.ts drizzle scripts src/lib/client-workspace src/app/api/workspace/service-engagements
git commit -m "feat(clients): make the engagement lifecycle an enum and sync the client stage group"
```

---

### Task 2: Shared accessible Dialog

**Files:**
- Create: `src/components/ui/Dialog.tsx`, `src/components/ui/__tests__/Dialog.test.tsx`

**Interfaces:**
- Produces: `<Dialog open onClose title description? footer? size?="sm"|"md"|"lg">{children}</Dialog>`

- [ ] **Step 1: Write the failing test**

```tsx
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from '@/components/ui/Dialog';

function Harness({ onClose = vi.fn() }: { onClose?: () => void }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <Dialog open={open} onClose={() => { setOpen(false); onClose(); }} title="Upload report">
        <button>First</button>
        <button>Last</button>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it('is a labelled modal dialog that focuses inside on open', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByText('Open'));
    const dialog = screen.getByRole('dialog', { name: 'Upload report' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('traps Tab inside the dialog', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByText('Open'));
    screen.getByText('Last').focus();
    await userEvent.tab();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    await userEvent.click(screen.getByText('Open'));
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByText('Open'));
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/components/ui/__tests__/Dialog.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement**

```tsx
'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

const FOCUSABLE = 'a[href],button:not([disabled]),textarea,input:not([disabled]),select,[tabindex]:not([tabindex="-1"])';
const SIZES = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-3xl' } as const;

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  footer?: React.ReactNode;
  size?: keyof typeof SIZES;
  children: React.ReactNode;
}

export function Dialog({ open, onClose, title, description, footer, size = 'sm', children }: DialogProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  React.useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const panel = panelRef.current;
    (panel?.querySelector<HTMLElement>(FOCUSABLE) ?? panel)?.focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); onCloseRef.current(); return; }
      if (event.key !== 'Tab' || !panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) { event.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      trigger?.focus();
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={`surface-panel w-full ${SIZES[size]} max-h-[90vh] overflow-y-auto rounded-lg border border-border bg-card shadow-xl focus:outline-none`}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border p-4">
          <div>
            <h2 id={titleId} className="text-base font-semibold">{title}</h2>
            {description && <p id={descriptionId} className="mt-1 text-sm text-muted-foreground">{description}</p>}
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:bg-muted" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="p-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-border p-4">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
```

Callers often pass a new `onClose` on every render, which would re-run the effect and move focus. Avoid that: keep `const onCloseRef = React.useRef(onClose); onCloseRef.current = onClose;`, call `onCloseRef.current()` inside the effect and the backdrop handler, and make the effect depend on `[open]` only.

- [ ] **Step 4: Run, replace the client page's modals, commit**

Run: `npx vitest run src/components/ui/__tests__/Dialog.test.tsx`
Expected: PASS.

Replace the two hand-built modals in `src/app/workspace/clients/[id]/page.tsx` (upload and audit report) and, if Phase 1 extracted `billing/Dialog.tsx`, make it re-export this component.

```bash
git add src/components/ui/Dialog.tsx src/components/ui/__tests__/Dialog.test.tsx src/app/workspace/clients src/components/workspace/client-detail
git commit -m "feat(ui): add an accessible shared dialog"
```

---

### Task 3: Client workspace loaders and next action

**Files:**
- Create: `src/lib/client-workspace/next-action.ts`, `src/lib/client-workspace/__tests__/next-action.test.ts`
- Create: `src/lib/client-workspace/loaders.ts`, `src/lib/client-workspace/__tests__/loaders.test.ts`
- Modify: `src/app/api/workspace/clients/[id]/route.ts` (GET calls the loaders, response unchanged)

**Interfaces:**
- Produces:

```ts
// next-action.ts
export interface NextActionFacts {
  clientId: string;
  agreementUnsigned: boolean;
  openDocumentRequests: number;
  rejectedDocuments: number;
  reimportDue: boolean;
  deletionChargesNeedingReview: number;
  draftRoundInvoices: number;
}
export function deriveNextAction(facts: NextActionFacts): { label: string; href: string } | null;

// loaders.ts
export const loadClientCore: (clientId: string) => Promise<ClientCore | null>;           // cached
export const loadClientCreditData: (clientId: string) => Promise<ClientCreditData>;      // cached
export const loadClientSummary: (clientId: string) => Promise<ClientSummary | null>;     // cached
```

`ClientCore` is the existing GET response's `client`, `readiness`, `credit_reports`, `latest_analysis` and `score_history`. `ClientCreditData` is `credit_accounts`, `negative_items`, `negative_items_count`, `disputes`, plus personal-info and inquiry disputes. Both keep the snake_case shapes in `src/components/workspace/client-detail/types.ts`, so existing components take them unchanged. `ClientSummary` is defined in the spec.

- [ ] **Step 1: Write the failing `deriveNextAction` test**

```ts
import { describe, expect, it } from 'vitest';
import { deriveNextAction, type NextActionFacts } from '@/lib/client-workspace/next-action';

const none: NextActionFacts = { clientId: 'c-1', agreementUnsigned: false, openDocumentRequests: 0, rejectedDocuments: 0, reimportDue: false, deletionChargesNeedingReview: 0, draftRoundInvoices: 0 };

describe('deriveNextAction', () => {
  it('returns null when nothing is waiting', () => {
    expect(deriveNextAction(none)).toBeNull();
  });

  it('puts the unsigned agreement first', () => {
    expect(deriveNextAction({ ...none, agreementUnsigned: true, openDocumentRequests: 2 })).toEqual({ label: 'Waiting on signed agreement', href: '/workspace/clients/c-1/overview' });
  });

  it('follows the spec order', () => {
    expect(deriveNextAction({ ...none, openDocumentRequests: 2, rejectedDocuments: 1 })?.label).toBe('Waiting on 2 documents');
    expect(deriveNextAction({ ...none, rejectedDocuments: 1, reimportDue: true })?.label).toBe('1 document needs a new upload');
    expect(deriveNextAction({ ...none, reimportDue: true, deletionChargesNeedingReview: 3 })?.label).toBe('New credit report due');
    expect(deriveNextAction({ ...none, deletionChargesNeedingReview: 3, draftRoundInvoices: 1 })).toEqual({ label: '3 deletions to review', href: '/workspace/clients/c-1/billing' });
    expect(deriveNextAction({ ...none, draftRoundInvoices: 1 })?.label).toBe('Round invoice ready to issue');
  });

  it('uses singular wording for one document', () => {
    expect(deriveNextAction({ ...none, openDocumentRequests: 1 })?.label).toBe('Waiting on 1 document');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/lib/client-workspace/__tests__/next-action.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `deriveNextAction`**

```ts
export function deriveNextAction(facts: NextActionFacts): { label: string; href: string } | null {
  const base = `/workspace/clients/${facts.clientId}`;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (facts.agreementUnsigned) return { label: 'Waiting on signed agreement', href: `${base}/overview` };
  if (facts.openDocumentRequests > 0) return { label: `Waiting on ${plural(facts.openDocumentRequests, 'document')}`, href: `${base}/documents` };
  if (facts.rejectedDocuments > 0) return { label: `${plural(facts.rejectedDocuments, 'document')} ${facts.rejectedDocuments === 1 ? 'needs' : 'need'} a new upload`, href: `${base}/documents` };
  if (facts.reimportDue) return { label: 'New credit report due', href: `${base}/reports` };
  if (facts.deletionChargesNeedingReview > 0) return { label: `${plural(facts.deletionChargesNeedingReview, 'deletion')} to review`, href: `${base}/billing` };
  if (facts.draftRoundInvoices > 0) return { label: 'Round invoice ready to issue', href: `${base}/billing` };
  return null;
}
```

- [ ] **Step 4: Extract the loaders**

Move the body of `GET` in `src/app/api/workspace/clients/[id]/route.ts` into `loadClientCore` and `loadClientCreditData`, split by the queries each needs (lines 51 to 233). Both take `{ clientId, actorUserId, route, requestId }` internally. The exported cached versions read the actor from `requireCapability('clients:read')` and the request id from `headers()`:

```ts
import { cache } from 'react';
import { headers } from 'next/headers';
import { requireCapability } from '@/lib/admin-session';

async function actorContext(route: string) {
  const user = await requireCapability('clients:read');
  if (!user) throw new WorkspaceAccessError();
  const requestId = (await headers()).get('x-request-id') ?? 'unavailable';
  return { actorUserId: user.id, requestId, route };
}

export const loadClientCore = cache(async (clientId: string) => {
  const context = await actorContext(`/workspace/clients/${clientId}`);
  return loadClientCoreFor({ clientId, ...context });
});
```

`loadClientCoreFor` performs `recordSensitiveRead` exactly once. `loadClientCreditData` does not record a read (it returns no contact data). Export `WorkspaceAccessError`; pages catch it and `redirect('/workspace')`.

`loadClientSummary(clientId)` calls `loadClientCore`, then loads the active engagement (newest `status = 'active'`), the highest sent dispute round, the assigned staff name, balance due (sum of `summarizeInvoice(...).balanceCents` over `pending` invoices), and the `NextActionFacts` counts (agreement unsigned: no `signed` agreement; open document requests and rejected documents come from Task 6 and Task 7 tables, so use 0 until those tasks land and add a test there; deletion charges needing review and draft round invoices come from Phase 1 tables). It computes `changeSinceFirst` from the oldest and newest `credit_score_history` rows.

The GET route now does `const user = await requireCapability(...)`, then calls `loadClientCoreFor` and `loadClientCreditDataFor` with its own route and request id, and returns the same JSON. Its existing tests (`src/__tests__/api/admin/clients.test.ts`, `client-sensitive-read-audit.test.ts`) must pass unchanged.

- [ ] **Step 5: Loader test**

`loaders.test.ts`: with `@/db/client` mocked (use `queryChain` from `src/__tests__/fixtures/compliance-gate.ts`) and `@/lib/sensitive-read-audit` mocked, calling `loadClientCoreFor` records exactly one sensitive read with the given route and request id, and returns `null` for a missing client without recording a read.

- [ ] **Step 6: Run and commit**

Run: `npx vitest run src/lib/client-workspace src/__tests__/api/admin/clients.test.ts src/__tests__/api/admin/client-sensitive-read-audit.test.ts`
Expected: PASS.

```bash
git add src/lib/client-workspace src/app/api/workspace/clients/[id]/route.ts
git commit -m "refactor(clients): extract client record loaders and derive the next action"
```

---

### Task 4: Layout, sidebar, stepper and tab navigation

**Files:**
- Create: `src/app/workspace/clients/[id]/layout.tsx`, `loading.tsx`, `error.tsx`
- Replace: `src/app/workspace/clients/[id]/page.tsx` (redirect)
- Create: `src/components/workspace/client-detail/ClientSidebar.tsx`, `StageStepper.tsx`, `ClientTabNav.tsx`, and tests in `src/components/workspace/client-detail/__tests__/`
- Modify: `src/components/workspace/client-detail/ClientHeader.tsx` (actions only: upload report, audit report, refresh; no longer shows contact data the sidebar now shows)

**Interfaces:**
- Consumes: `loadClientSummary` (Task 3), `STAGE_GROUPS`, `stageGroupFor`, `stageCaption` (Task 1).
- Produces: tab slugs `overview`, `documents`, `reports`, `disputes`, `scores`, `messages`, `tasks`, `notes`, `billing`.

- [ ] **Step 1: Write the failing component tests**

`StageStepper.test.tsx`:

```tsx
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StageStepper } from '@/components/workspace/client-detail/StageStepper';

describe('StageStepper', () => {
  it('marks earlier groups complete, the current group current, and shows the caption', () => {
    render(<StageStepper stage="cancellation_window" round={null} />);
    const steps = screen.getAllByRole('listitem');
    expect(steps).toHaveLength(6);
    expect(steps[0]).toHaveTextContent('Lead');
    expect(steps[0]).toHaveTextContent('Done');
    expect(steps[2]).toHaveAttribute('aria-current', 'step');
    expect(steps[2]).toHaveTextContent('Cancellation window');
    expect(steps[3]).not.toHaveTextContent('Done');
  });

  it('shows the round inside Active', () => {
    render(<StageStepper stage="awaiting_response" round={2} />);
    expect(screen.getAllByRole('listitem')[4]).toHaveTextContent('Round 2');
  });

  it('renders an empty state without an engagement', () => {
    render(<StageStepper stage={null} round={null} />);
    expect(screen.getByText('No active engagement')).toBeInTheDocument();
  });
});
```

`ClientSidebar.test.tsx`: shows decrypted name, phone, assigned staff, the three scores with signed change ("+24", "−5", "—" for unknown), balance due formatted as currency, and the next action as a link; `ClientTabNav.test.tsx`: renders nine links with `aria-current="page"` on the active slug (read via `usePathname`, mocked from `next/navigation`).

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run src/components/workspace/client-detail/__tests__`
Expected: FAIL for the three new files.

- [ ] **Step 3: Implement**

`layout.tsx`:

```tsx
import { notFound, redirect } from 'next/navigation';
import { loadClientSummary, WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import { ClientSidebar } from '@/components/workspace/client-detail/ClientSidebar';
import { StageStepper } from '@/components/workspace/client-detail/StageStepper';
import { ClientTabNav } from '@/components/workspace/client-detail/ClientTabNav';
import { ClientHeader } from '@/components/workspace/client-detail/ClientHeader';

export default async function ClientLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  let summary;
  try {
    summary = await loadClientSummary(id);
  } catch (error) {
    if (error instanceof WorkspaceAccessError) redirect('/workspace');
    throw error;
  }
  if (!summary) notFound();

  return (
    <div className="grid gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <ClientSidebar summary={summary} />
      <div className="min-w-0 space-y-4">
        <ClientHeader clientId={id} name={summary.name} />
        <StageStepper stage={summary.engagement?.stage ?? null} round={summary.engagement?.round ?? null} />
        <ClientTabNav clientId={id} />
        {children}
      </div>
    </div>
  );
}
```

`ClientSummary.engagement.stage` is an `EngagementLifecycleStage` (the detailed stage); update the spec's type note in the code comment.

`ClientSidebar`: `<aside className="lg:sticky lg:top-20 lg:self-start">`. Below `lg`, wrap the details in `<details>` with the name, stage and next action in the `<summary>`, so it collapses without JavaScript. Scores show each bureau with its change and an accessible label (`aria-label="Experian 642, up 24 since first report"`).

`StageStepper`: an `<ol>` of six `<li>` items. Earlier groups show a check icon and the visually hidden text "Done"; the current group has `aria-current="step"` and shows `stageCaption(stage)`, plus `Round N` when the group is `active` and a round is known. It scrolls horizontally inside its own container at narrow widths (`overflow-x-auto`), never the page.

`ClientTabNav`: links to `/workspace/clients/${id}/${slug}`, labels Overview, Documents, Reports, Disputes, Scores, Messages, Tasks, Notes, Billing. It is a client component using `usePathname()` for `aria-current`, and scrolls horizontally inside itself on phones.

`page.tsx`:

```tsx
import { redirect } from 'next/navigation';

const LEGACY_TABS = new Set(['overview', 'progress', 'reports', 'disputes', 'tasks', 'notes', 'billing']);

export default async function ClientIndex({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { id } = await params;
  const { tab } = await searchParams;
  const slug = tab && LEGACY_TABS.has(tab) ? (tab === 'progress' ? 'scores' : tab) : 'overview';
  redirect(`/workspace/clients/${id}/${slug}`);
}
```

`loading.tsx` renders a skeleton (three grey bars) inside the tab area; `error.tsx` is a client component with "Something went wrong loading this tab" and a "Try again" button calling `reset()`.

The upload-report and audit-report dialogs move from the old page into `ClientHeader`, using `Dialog` from Task 2. After a successful upload, call `router.refresh()`.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run src/components/workspace/client-detail src/components/ui`
Expected: PASS.

```bash
git add src/app/workspace/clients/[id] src/components/workspace/client-detail
git commit -m "feat(clients): add client layout with sticky sidebar, stage stepper and tab routes"
```

---

### Task 5: Move existing tabs to routes

**Files:**
- Create: `src/app/workspace/clients/[id]/{overview,reports,disputes,tasks,notes,billing}/page.tsx`
- Modify: `OverviewTab.tsx`, `ReportsTab.tsx`, `DisputesTab.tsx`, `TasksTab.tsx`, `NotesTab.tsx`, `BillingTab.tsx` in `src/components/workspace/client-detail/` (replace `onDataChanged` / `refresh` props with `router.refresh()`)
- Delete: `src/components/workspace/client-detail/hooks/useClientRecord.ts` once nothing imports it, and `src/components/workspace/ClientTabs/index.tsx`
- Modify: their tests

- [ ] **Step 1: Write a failing route test for one page**

`src/app/workspace/clients/[id]/__tests__/overview-page.test.tsx`: mock `@/lib/client-workspace/loaders` to return fixtures, render the awaited server component (`render(await OverviewPage({ params: Promise.resolve({ id: 'c-1' }) }))`), and assert the Credit Scores card shows the fixture scores. A second case: when the loader throws `WorkspaceAccessError`, `redirect` (mocked from `next/navigation`) is called with `/workspace`.

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run src/app/workspace/clients`
Expected: FAIL, page module not found.

- [ ] **Step 3: Implement each page**

Pattern (overview shown; others load only what their component needs):

```tsx
import { redirect } from 'next/navigation';
import { loadClientCore, loadClientCreditData, WorkspaceAccessError } from '@/lib/client-workspace/loaders';
import { OverviewTab } from '@/components/workspace/client-detail/OverviewTab';

export default async function OverviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const [core, credit] = await Promise.all([loadClientCore(id), loadClientCreditData(id)]);
    if (!core) redirect('/workspace/clients');
    return <OverviewTab clientId={id} core={core} credit={credit} />;
  } catch (error) {
    if (error instanceof WorkspaceAccessError) redirect('/workspace');
    throw error;
  }
}
```

`redirect` throws a Next.js control-flow error; rethrow anything that is not `WorkspaceAccessError` so it propagates (check with `isRedirectError` from `next/dist/client/components/redirect-error` if `redirect` is called inside the `try`; simpler: compute `core` inside `try`, then call `redirect` after it).

| Page | Loads |
|---|---|
| overview | core, credit, tasks (existing `/api/workspace/tasks` query moved into `loadClientTasks`), notes (`loadClientNotes`) |
| reports | core (reports), credit (accounts) |
| disputes | credit (negative items, disputes) |
| tasks | `loadClientTasks` |
| notes | `loadClientNotes` |
| billing | nothing server-side; `BillingTab` keeps its own fetch (Phase 1 panels) |

`loadClientTasks` and `loadClientNotes` are cached loaders in `loaders.ts` that run the same queries as `GET /api/workspace/tasks?client_id=` and `GET /api/workspace/notes?client_id=`. Move those queries into the loaders and make the two routes call them, so both stay in sync.

In each tab component, replace the `onDataChanged` / `onClientUpdated` / `onTasksChanged` / `onNotesChanged` callbacks with `const router = useRouter(); ... router.refresh();`. Update their tests to mock `next/navigation` and assert `refresh` was called after a successful mutation.

The old Progress tab content (wins and deletions, report comparison) moves into the Scores page in Task 13; until then, keep `ProgressTab` rendered on the Overview page below the existing cards.

- [ ] **Step 4: Run, validate, commit**

Run: `npx vitest run src/app/workspace src/components/workspace` then `npm run validate`.
Expected: PASS.

Start `npm run dev` with a local database, open a client, and visit every tab at 375px and desktop width. Check that the sidebar sticks on desktop and collapses on phones, each tab URL loads directly, the browser back button moves between tabs, `?tab=billing` redirects, and there are no console errors.

```bash
git add src/app/workspace/clients src/components/workspace src/lib/client-workspace src/app/api/workspace/tasks src/app/api/workspace/notes
git rm src/components/workspace/client-detail/hooks/useClientRecord.ts src/components/workspace/ClientTabs/index.tsx
git commit -m "feat(clients): load each client tab on the server under its own route"
```

---

### Task 6: One documents table

**Files:**
- Create: `src/lib/client-documents/legacy-mapping.ts`, `src/lib/client-documents/__tests__/legacy-mapping.test.ts`
- Create: `src/lib/client-documents/store.ts`
- Modify: `db/schema.ts` (`identityDocTypeEnum` values; `clientIdentityDocuments` columns; new `documentReviewStatusEnum`, `uploaderKindEnum`)
- Create: `drizzle/<next>_unify_client_documents.sql`
- Modify: `src/app/api/portal/documents/upload/route.ts` (write through the store)
- Modify: `src/app/api/portal/documents/route.ts` (read through the store)
- Modify: `src/app/api/workspace/clients/documents/route.ts` (write through the store)
- Modify: `src/lib/compliance-gate-sync.ts:80-90`, `src/lib/document-checklist.ts` (accepted documents only)

**Interfaces:**
- Produces:
  - `mapLegacyFileType(fileType: string | null): IdentityDocType`
  - `uploadClientDocument(input: { clientId; documentType; file: { buffer; name; type; size }; uploadedByKind: 'client' | 'staff'; uploadedById: string | null; clientRequestId?: string | null; now }): Promise<{ result: 'created'; id: string; reviewStatus: 'pending_review' | 'accepted' }>`
  - `listClientDocuments(clientId): Promise<ClientDocumentView[]>` with `ClientDocumentView = { id; documentType; fileName; mimeType; fileSize; uploadedByKind; reviewStatus; rejectionReason; createdAt; reviewedAt }`
  - `IdentityDocType` exported from `db/schema.ts`

- [ ] **Step 1: Write the failing mapping test**

```ts
import { describe, expect, it } from 'vitest';
import { mapLegacyFileType } from '@/lib/client-documents/legacy-mapping';

describe('mapLegacyFileType', () => {
  it.each([
    ['id_document', 'government_id'], ['credit_report', 'credit_report'], ['dispute_letter', 'correspondence'],
    ['correspondence', 'correspondence'], ['other', 'other'], [null, 'other'], ['something_new', 'other'],
  ])('maps %s to %s', (input, expected) => {
    expect(mapLegacyFileType(input)).toBe(expected);
  });
});
```

Before writing it, read `src/lib/document-checklist.ts` to see how portal documents currently count toward `identity_document` and `proof_of_address` (for example by `fileType` or by name). If the portal stores proof of address as `other` with a recognisable name, extend the mapping to take `(fileType, fileName)` and map that case to `proof_of_address`, with a test, so no client loses a completed checklist item.

- [ ] **Step 2: Run it and confirm it fails, then implement**

```ts
import type { IdentityDocType } from '@/db/schema';

const LEGACY: Record<string, IdentityDocType> = {
  id_document: 'government_id',
  credit_report: 'credit_report',
  dispute_letter: 'correspondence',
  correspondence: 'correspondence',
};

export function mapLegacyFileType(fileType: string | null): IdentityDocType {
  return (fileType && LEGACY[fileType]) || 'other';
}
```

Run: `npx vitest run src/lib/client-documents`
Expected: PASS.

- [ ] **Step 3: Schema and migration**

```ts
export const identityDocTypeEnum = pgEnum('identity_doc_type', [
  'government_id', 'ssn_card', 'proof_of_address', 'credit_report', 'agreement_copy', 'bureau_letter', 'correspondence', 'other',
]);
export type IdentityDocType = (typeof identityDocTypeEnum.enumValues)[number];
export const documentReviewStatusEnum = pgEnum('document_review_status', ['pending_review', 'accepted', 'rejected']);
export const uploaderKindEnum = pgEnum('uploader_kind', ['client', 'staff']);

// clientIdentityDocuments additions:
uploadedByKind: uploaderKindEnum('uploaded_by_kind').default('staff').notNull(),
reviewStatus: documentReviewStatusEnum('review_status').default('accepted').notNull(),
reviewedById: text('reviewed_by_id').references(() => user.id, { onDelete: 'set null' }),
reviewedAt: timestamp('reviewed_at'),
rejectionReason: text('rejection_reason'),
clientRequestId: text('client_request_id'), // FK added in Task 8 once client_requests exists
legacyClientDocumentId: text('legacy_client_document_id').unique(),
```

`legacy_client_document_id` makes the copy re-runnable without duplicates. Append to the generated migration:

```sql
--> statement-breakpoint
INSERT INTO "client_identity_documents"
  ("id", "client_id", "document_type", "file_name", "file_url", "file_size", "mime_type", "uploaded_by_kind", "review_status", "legacy_client_document_id", "created_at")
SELECT gen_random_uuid()::text, c."id",
  CASE d."file_type"
    WHEN 'id_document' THEN 'government_id'::"identity_doc_type"
    WHEN 'credit_report' THEN 'credit_report'::"identity_doc_type"
    WHEN 'dispute_letter' THEN 'correspondence'::"identity_doc_type"
    WHEN 'correspondence' THEN 'correspondence'::"identity_doc_type"
    ELSE 'other'::"identity_doc_type"
  END,
  d."file_name", d."file_url", d."file_size", NULL,
  CASE WHEN d."uploaded_by" = 'admin' THEN 'staff'::"uploader_kind" ELSE 'client'::"uploader_kind" END,
  'accepted'::"document_review_status", d."id", COALESCE(d."created_at", now())
FROM "client_documents" d
JOIN "client_cases" cc ON cc."id" = d."case_id"
JOIN "clients" c ON c."user_id" = cc."user_id"
ON CONFLICT ("legacy_client_document_id") DO NOTHING;
```

The SQL `CASE` must match `mapLegacyFileType`, including any proof-of-address rule added in Step 1. Add a precheck query to `scripts/enum-precheck.ts` that prints the count of `client_documents` rows with no matching client (`LEFT JOIN ... WHERE c.id IS NULL`), so the owner sees what stays behind.

- [ ] **Step 4: Store, routes and checklist**

`uploadClientDocument` uploads with `uploadToR2(buffer, name, type, \`client-documents/${clientId}/${documentType}\`)` (the path `clients/documents/route.ts:126` uses), inserts the row with `reviewStatus` = `accepted` for staff and `pending_review` for clients, and calls `onDocumentUploaded` from Task 8 (add the call in Task 8). The portal upload route keeps its validation, rate limit and blocking-task behaviour (lines 150 to 175) and replaces only the `client_documents` insert with `uploadClientDocument`. Map the portal's `file_type` field with `mapLegacyFileType` unless it already sends an `identity_doc_type` value.

`buildDocumentChecklist` and `compliance-gate-sync.ts` read only `client_identity_documents` rows with `review_status = 'accepted'`; remove the `client_documents` query from `compliance-gate-sync.ts`. Update `src/lib/__tests__` gate tests so a `pending_review` proof of address does not pass `proof_of_address_uploaded`, and an `accepted` one does.

Portal documents GET lists the client's own documents from `listClientDocuments`, including review status and rejection reason.

- [ ] **Step 5: Run and commit**

Run: `npx vitest run src/lib src/__tests__/api` then apply the migration locally and run the precheck.
Expected: PASS; migration applies; legacy rows copied.

```bash
git add db/schema.ts drizzle scripts src/lib/client-documents src/lib/compliance-gate-sync.ts src/lib/document-checklist.ts src/app/api/portal/documents src/app/api/workspace/clients/documents src/lib/__tests__
git commit -m "feat(documents): unify client documents with review status"
```

---

### Task 7: Document review

**Files:**
- Modify: `src/lib/client-documents/store.ts` (add `reviewClientDocument`)
- Create: `src/lib/client-documents/__tests__/review.test.ts`
- Create: `src/app/api/workspace/clients/[id]/documents/[documentId]/review/route.ts`
- Create: `src/app/api/workspace/clients/[id]/documents/route.ts` (GET list, POST staff upload; the old `clients/documents` route stays as a thin alias calling the same store)
- Modify: `db/schema.ts` (`emailTriggerTypeEnum` gains `document_rejected`), `src/lib/email-service.ts` (union and default template)
- Create: `src/__tests__/api/admin/document-review.test.ts`

**Interfaces:**
- Produces:
  - Pure `decideDocumentReview(input: { reviewStatus: DocumentReviewStatus; decision: 'accept' | 'reject'; reason: string | null }): { ok: true; next: 'accepted' | 'rejected' } | { ok: false; code: 'ALREADY_REVIEWED' | 'REASON_REQUIRED'; error: string }`
  - `reviewClientDocument(input: { clientId; documentId; decision; reason; actorUserId; now }): Promise<{ result: 'updated'; reviewStatus } | { result: 'rejected'; status: 400 | 404 | 409; code; error }>`

- [ ] **Step 1: Write the failing pure test**

```ts
import { describe, expect, it } from 'vitest';
import { decideDocumentReview } from '@/lib/client-documents/store';

describe('decideDocumentReview', () => {
  it('accepts a pending document', () => {
    expect(decideDocumentReview({ reviewStatus: 'pending_review', decision: 'accept', reason: null })).toEqual({ ok: true, next: 'accepted' });
  });
  it('needs a reason to reject', () => {
    expect(decideDocumentReview({ reviewStatus: 'pending_review', decision: 'reject', reason: ' ' })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
  });
  it('lets staff reject an accepted document with a reason (for example, expired ID)', () => {
    expect(decideDocumentReview({ reviewStatus: 'accepted', decision: 'reject', reason: 'ID expired' })).toEqual({ ok: true, next: 'rejected' });
  });
  it('refuses to review a rejected document again', () => {
    expect(decideDocumentReview({ reviewStatus: 'rejected', decision: 'accept', reason: null })).toMatchObject({ ok: false, code: 'ALREADY_REVIEWED' });
  });
});
```

Keeping a pure function inside `store.ts` would pull `db` into the unit test. Put `decideDocumentReview` in `src/lib/client-documents/review-rules.ts` and re-export it from the store; import it from `review-rules` in the test.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/client-documents/__tests__/review.test.ts` and confirm FAIL.

```ts
export function decideDocumentReview(input: { reviewStatus: 'pending_review' | 'accepted' | 'rejected'; decision: 'accept' | 'reject'; reason: string | null }) {
  if (input.reviewStatus === 'rejected') return { ok: false as const, code: 'ALREADY_REVIEWED' as const, error: 'This document was already rejected; the client must upload a new one' };
  if (input.decision === 'accept') {
    return input.reviewStatus === 'accepted'
      ? { ok: false as const, code: 'ALREADY_REVIEWED' as const, error: 'This document is already accepted' }
      : { ok: true as const, next: 'accepted' as const };
  }
  if (!input.reason?.trim()) return { ok: false as const, code: 'REASON_REQUIRED' as const, error: 'Give the client a reason so they know what to upload' };
  return { ok: true as const, next: 'rejected' as const };
}
```

Run again: PASS.

`reviewClientDocument` updates the row and its review fields, records admin activity, and after commit: on accept, calls `onDocumentAccepted` (Task 8); on reject, calls `triggerAutomation('document_rejected', clientId, { document_type_label, rejection_reason })` and `onDocumentRejected` (Task 8, reopens the request). Add `document_rejected` to the Postgres enum (generate the `ALTER TYPE` migration) and the TypeScript union, with a default template: subject "Please upload a new <document type>", body with the reason and a portal link. Read how existing defaults such as `agreement_sent` are defined in `email-service.ts` and mirror them, including the `EmailVariables` fields.

- [ ] **Step 3: Routes and tests**

`documents/route.ts`: GET (`clients:read`) returns `listClientDocuments`; POST (`clients:write`) multipart staff upload validated as `clients/documents/route.ts` does today. `review/route.ts`: POST `{ decision, reason? }` (`clients:write`), mapping `REASON_REQUIRED` to 400 and `ALREADY_REVIEWED` to 409.

Route tests: capability refusals; code mapping; a rejection triggers `document_rejected` (mock `@/lib/email-service`).

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/lib/client-documents src/__tests__/api/admin/document-review.test.ts`
Expected: PASS.

```bash
git add db/schema.ts drizzle src/lib/client-documents src/lib/email-service.ts src/app/api/workspace/clients src/__tests__/api/admin/document-review.test.ts
git commit -m "feat(documents): let staff accept or reject client uploads"
```

---

### Task 8: Client requests

**Files:**
- Modify: `db/schema.ts` (`clientRequests`, enums; FK on `clientIdentityDocuments.clientRequestId`)
- Create: `drizzle/<next>_client_requests.sql`
- Create: `src/lib/client-requests/store.ts`, `src/lib/client-requests/hooks.ts`, `src/lib/client-requests/__tests__/hooks.test.ts`
- Create: `src/app/api/workspace/clients/[id]/requests/route.ts` (GET, POST `upload_document`), `src/app/api/workspace/clients/[id]/requests/[requestId]/route.ts` (DELETE cancels)
- Modify: `src/app/api/workspace/agreements/route.ts` (agreement sent), `src/app/api/portal/agreement/sign/route.ts` (signed), `src/lib/client-documents/store.ts` (uploaded, accepted, rejected), `src/lib/credit-analysis.ts` (report imported), `src/lib/client-workspace/stages.ts` (`onboarding_documents_required`)

**Interfaces:**
- Produces:
  - `clientRequestKindEnum`: `sign_agreement`, `upload_document`, `upload_credit_report`; `clientRequestStatusEnum`: `open`, `fulfilled`, `cancelled`, `escalated`; type `ClientRequest = typeof clientRequests.$inferSelect`
  - `openRequest(input: { clientId; engagementId: string | null; kind; documentType?: IdentityDocType | null; disputeRound?: number | null; requestedById: string | null; now }): Promise<{ result: 'opened'; id } | { result: 'exists'; id }>`
  - `fulfilRequests(input: { clientId; kind; documentType?: IdentityDocType | null; disputeRound?: number | null; fulfilledByKind: 'client' | 'staff' | 'system'; now }): Promise<number>`
  - `cancelRequest(input: { clientId; requestId; actorUserId; now })`
  - Hooks: `onAgreementSent(clientId, engagementId, now)`, `onAgreementSigned(clientId, now)`, `onDocumentUploaded(clientId, documentType, uploadedByKind, now)`, `onDocumentAccepted(clientId, documentType, now)`, `onDocumentRejected(clientId, engagementId, documentType, now)`, `onCreditReportImported(clientId, engagementId, now)`, `onStageChanged(engagementId, stage, now)`. Every hook catches and logs its own errors and never throws.

- [ ] **Step 1: Schema**

```ts
export const clientRequestKindEnum = pgEnum('client_request_kind', ['sign_agreement', 'upload_document', 'upload_credit_report']);
export const clientRequestStatusEnum = pgEnum('client_request_status', ['open', 'fulfilled', 'cancelled', 'escalated']);

export const clientRequests = pgTable('client_requests', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  serviceEngagementId: text('service_engagement_id').references(() => serviceEngagements.id, { onDelete: 'set null' }),
  kind: clientRequestKindEnum('kind').notNull(),
  documentType: identityDocTypeEnum('document_type'),
  disputeRound: integer('dispute_round'),
  status: clientRequestStatusEnum('status').default('open').notNull(),
  requestedAt: timestamp('requested_at').notNull(),
  requestedById: text('requested_by_id').references(() => user.id, { onDelete: 'set null' }),
  remindersSent: integer('reminders_sent').default(0).notNull(),
  lastReminderAt: timestamp('last_reminder_at'),
  escalatedAt: timestamp('escalated_at'),
  escalationTaskId: text('escalation_task_id').references(() => tasks.id, { onDelete: 'set null' }),
  fulfilledAt: timestamp('fulfilled_at'),
  fulfilledByKind: text('fulfilled_by_kind'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('client_requests_status_idx').on(table.status),
  index('client_requests_clientId_idx').on(table.clientId),
  uniqueIndex('client_requests_one_open')
    .on(table.clientId, table.kind, sql`coalesce(${table.documentType}::text, '')`, sql`coalesce(${table.disputeRound}, 0)`)
    .where(sql`${table.status} in ('open', 'escalated')`),
]);
```

`escalated` requests are still waiting, so they block a duplicate. Check the generated SQL for the expression index; if drizzle-kit cannot generate it, write the `CREATE UNIQUE INDEX` by hand in the migration.

Add the FK on `clientIdentityDocuments.clientRequestId` (`.references(() => clientRequests.id, { onDelete: 'set null' })`).

- [ ] **Step 2: Write the failing hook tests**

Mock the store functions and assert each hook's calls:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ openRequest: vi.fn(), fulfilRequests: vi.fn() }));
vi.mock('@/lib/client-requests/store', () => store);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

const now = new Date('2026-12-01T12:00:00Z');

describe('client request hooks', () => {
  beforeEach(() => vi.resetAllMocks());

  it('opens a sign_agreement request when an agreement is sent', async () => {
    const { onAgreementSent } = await import('@/lib/client-requests/hooks');
    await onAgreementSent('c-1', 'e-1', now);
    expect(store.openRequest).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c-1', engagementId: 'e-1', kind: 'sign_agreement', requestedById: null }));
  });

  it('fulfils on signing', async () => {
    const { onAgreementSigned } = await import('@/lib/client-requests/hooks');
    await onAgreementSigned('c-1', now);
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sign_agreement', fulfilledByKind: 'client' }));
  });

  it('fulfils a document request only when the document is accepted, not on upload', async () => {
    const { onDocumentUploaded, onDocumentAccepted } = await import('@/lib/client-requests/hooks');
    await onDocumentUploaded('c-1', 'proof_of_address', 'client', now);
    expect(store.fulfilRequests).not.toHaveBeenCalled();
    await onDocumentAccepted('c-1', 'proof_of_address', now);
    expect(store.fulfilRequests).toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload_document', documentType: 'proof_of_address' }));
  });

  it('reopens a document request on rejection', async () => {
    const { onDocumentRejected } = await import('@/lib/client-requests/hooks');
    await onDocumentRejected('c-1', 'e-1', 'government_id', now);
    expect(store.openRequest).toHaveBeenCalledWith(expect.objectContaining({ kind: 'upload_document', documentType: 'government_id' }));
  });

  it('opens requests for each missing required document at onboarding', async () => {
    const { requiredDocumentsToRequest } = await import('@/lib/client-requests/hooks');
    expect(requiredDocumentsToRequest(['government_id'])).toEqual(['proof_of_address']);
    expect(requiredDocumentsToRequest([])).toEqual(['government_id', 'proof_of_address']);
  });

  it('never throws when the store fails', async () => {
    store.openRequest.mockRejectedValue(new Error('db down'));
    const { onAgreementSent } = await import('@/lib/client-requests/hooks');
    await expect(onAgreementSent('c-1', 'e-1', now)).resolves.toBeUndefined();
  });
});
```

`requiredDocumentsToRequest(acceptedTypes)` is pure: the required types are `government_id` and `proof_of_address` (the two derived Compliance Gate document checks).

- [ ] **Step 3: Run, implement, run**

Run: `npx vitest run src/lib/client-requests` and confirm FAIL. Implement the store (insert with `onConflictDoNothing()` and return `exists` with the open row's id when the unique index blocks; `fulfilRequests` updates matching `open`/`escalated` rows to `fulfilled`) and the hooks. `onStageChanged(engagementId, 'onboarding_documents_required')` loads accepted document types for the client and opens a request for each from `requiredDocumentsToRequest`. `onCreditReportImported` fulfils open `upload_credit_report` requests for the engagement whose `requestedAt` is before now. Run again: PASS.

- [ ] **Step 4: Wire the hooks**

Call after each successful write, outside its transaction:
- `agreements/route.ts` POST after inserting the agreement: `onAgreementSent`.
- `portal/agreement/sign/route.ts` after the signing transaction: `onAgreementSigned`.
- `client-documents/store.ts`: `onDocumentUploaded` after insert; `onDocumentAccepted` and `onDocumentRejected` from `reviewClientDocument`. A staff upload is accepted immediately, so also call `onDocumentAccepted` for it.
- `credit-analysis.ts` after the report row is saved with `parseStatus: 'completed'` (both branches near lines 271 and 496): `onCreditReportImported`.
- `setEngagementStage`: `onStageChanged`.

Add one assertion per wiring site to that route's existing test (mock `@/lib/client-requests/hooks`).

- [ ] **Step 5: Routes**

GET `requests` (`clients:read`) lists the client's requests, newest first. POST `{ kind: 'upload_document', documentType, engagementId? }` (`clients:write`) opens one (409 with the existing id on `exists`). DELETE cancels (`clients:write`).

- [ ] **Step 6: Run and commit**

Run: `npx vitest run src/lib/client-requests src/__tests__/api` and apply the migration locally.
Expected: PASS.

```bash
git add db/schema.ts drizzle src/lib/client-requests src/lib/client-documents src/lib/client-workspace/stages.ts src/lib/credit-analysis.ts src/app/api src/__tests__
git commit -m "feat(requests): track what each client still owes and close it automatically"
```

---

### Task 9: Reminder rules and the reminder cron

**Files:**
- Create: `src/lib/client-requests/rules.ts`, `src/lib/client-requests/__tests__/rules.test.ts`
- Create: `src/lib/client-requests/run-reminders.ts`
- Create: `src/app/api/cron/client-reminders/route.ts`, `src/__tests__/api/cron/client-reminders.test.ts`
- Modify: `db/schema.ts`, `src/lib/email-service.ts` (`request_reminder` trigger)
- Modify: `docs/DEPLOY.md` (cron list)

**Interfaces:**
- Produces:
  - `REMINDER_DAYS = [2, 5, 10] as const`, `ESCALATE_AFTER_LAST_REMINDER_DAYS = 3`
  - `decideReminder(input: { requestedAt: Date; remindersSent: number; lastReminderAt: Date | null; status: 'open' | 'escalated' | 'fulfilled' | 'cancelled'; emailEnabled: boolean; now: Date }): { action: 'send_reminder'; reminderNumber: 1 | 2 | 3 } | { action: 'escalate' } | { action: 'none' }`
  - `runClientReminders(now: Date): Promise<{ reminded: number; escalated: number; opened: number; failed: number }>`

- [ ] **Step 1: Write the failing rules test**

```ts
import { describe, expect, it } from 'vitest';
import { decideReminder } from '@/lib/client-requests/rules';

const requestedAt = new Date('2026-12-01T09:00:00Z');
const at = (days: number, hours = 0) => new Date(requestedAt.getTime() + (days * 24 + hours) * 3600_000);
const base = { requestedAt, remindersSent: 0, lastReminderAt: null, status: 'open' as const, emailEnabled: true };

describe('decideReminder', () => {
  it('waits until day 2', () => {
    expect(decideReminder({ ...base, now: at(1, 23) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, now: at(2) })).toEqual({ action: 'send_reminder', reminderNumber: 1 });
  });

  it('sends reminder 2 on day 5 and 3 on day 10', () => {
    expect(decideReminder({ ...base, remindersSent: 1, now: at(5) })).toEqual({ action: 'send_reminder', reminderNumber: 2 });
    expect(decideReminder({ ...base, remindersSent: 2, now: at(10) })).toEqual({ action: 'send_reminder', reminderNumber: 3 });
  });

  it('sends only the next reminder after a missed run, never two', () => {
    expect(decideReminder({ ...base, remindersSent: 0, now: at(11) })).toEqual({ action: 'send_reminder', reminderNumber: 1 });
  });

  it('escalates three days after the third reminder', () => {
    const lastReminderAt = at(10);
    expect(decideReminder({ ...base, remindersSent: 3, lastReminderAt, now: at(12, 23) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, remindersSent: 3, lastReminderAt, now: at(13) })).toEqual({ action: 'escalate' });
  });

  it('escalates on day 2 when the client turned email off', () => {
    expect(decideReminder({ ...base, emailEnabled: false, now: at(1) })).toEqual({ action: 'none' });
    expect(decideReminder({ ...base, emailEnabled: false, now: at(2) })).toEqual({ action: 'escalate' });
  });

  it('does nothing for escalated, fulfilled or cancelled requests', () => {
    for (const status of ['escalated', 'fulfilled', 'cancelled'] as const) {
      expect(decideReminder({ ...base, status, now: at(30) })).toEqual({ action: 'none' });
    }
  });
});
```

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/client-requests/__tests__/rules.test.ts` and confirm FAIL.

```ts
export const REMINDER_DAYS = [2, 5, 10] as const;
export const ESCALATE_AFTER_LAST_REMINDER_DAYS = 3;
const DAY = 24 * 3600_000;

export function decideReminder(input: { requestedAt: Date; remindersSent: number; lastReminderAt: Date | null; status: 'open' | 'escalated' | 'fulfilled' | 'cancelled'; emailEnabled: boolean; now: Date }) {
  if (input.status !== 'open') return { action: 'none' as const };
  const elapsed = input.now.getTime() - input.requestedAt.getTime();
  if (!input.emailEnabled) return elapsed >= REMINDER_DAYS[0] * DAY ? { action: 'escalate' as const } : { action: 'none' as const };

  if (input.remindersSent < REMINDER_DAYS.length) {
    const due = REMINDER_DAYS[input.remindersSent] * DAY;
    return elapsed >= due
      ? { action: 'send_reminder' as const, reminderNumber: (input.remindersSent + 1) as 1 | 2 | 3 }
      : { action: 'none' as const };
  }

  const last = input.lastReminderAt ?? new Date(input.requestedAt.getTime() + REMINDER_DAYS[REMINDER_DAYS.length - 1] * DAY);
  return input.now.getTime() - last.getTime() >= ESCALATE_AFTER_LAST_REMINDER_DAYS * DAY
    ? { action: 'escalate' as const }
    : { action: 'none' as const };
}
```

Run again: PASS.

- [ ] **Step 3: Runner and route**

`runClientReminders(now)`:
1. Load `open` requests joined to the client's notification preferences (`emailEnabled` defaults to true when there is no preferences row) and assigned staff.
2. For each, in its own try/catch: `decideReminder`. For `send_reminder`, call `triggerAutomation('request_reminder', clientId, { request_label, portal_url }, { request_id, reminder_number })`. Only when it succeeds, increment `remindersSent` and set `lastReminderAt`. For `escalate`, insert a `tasks` row (title from `escalationTaskTitle(request)`: "Follow up: <client> has not signed the agreement", "Follow up: <client> has not uploaded <document type label>", "Pull this client's credit report (round N)"; `assigneeId` = client's `assignedTo`; `dueDate` = now; `visibleToClient: false`; `priority: 'high'`) and set `status: 'escalated'`, `escalatedAt`, `escalationTaskId` in one transaction.
3. Run the re-import rule (Task 10) and count `opened`.
4. Return the counts.

Check `triggerAutomation`'s return value: if it does not report success, read `email-service.ts` to find how a failed send surfaces (exception or `email_send_log.status = 'failed'`), and treat a failure as not sent.

`escalationTaskTitle` is pure, in `rules.ts`, with a test for each kind.

Add `request_reminder` to the Postgres enum (migration) and the union, with a default template: subject "Reminder: <request label>", body listing what is needed and the portal link, and "If you've already done this, you can ignore this email."

Route (copy the guard from `src/app/api/cron/nudge-stalled-clients/route.ts:9-15`):

```ts
import { NextRequest, NextResponse } from 'next/server';
import { runClientReminders } from '@/lib/client-requests/run-reminders';
import { logServerEvent } from '@/lib/server-logger';

export async function POST(request: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected || request.headers.get('authorization') !== `Bearer ${expected}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const result = await runClientReminders(new Date());
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'cron.client_reminders.failed', error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Reminder run failed' }, { status: 500 });
  }
}
```

Match the `logServerEvent` call shape used in `src/app/api/workspace/disputes/route.ts:328`.

Route test: 401 without the secret and with a wrong one; 200 with counts when `runClientReminders` (mocked) resolves; 500 when it throws.

`docs/DEPLOY.md`: add `- POST /api/cron/client-reminders` (daily, morning in the business's time zone) to the cron list.

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/lib/client-requests src/__tests__/api/cron`
Expected: PASS.

```bash
git add db/schema.ts drizzle src/lib/client-requests src/lib/email-service.ts src/app/api/cron/client-reminders src/__tests__/api/cron docs/DEPLOY.md
git commit -m "feat(requests): email reminders on days 2, 5 and 10, then escalate to staff"
```

---

### Task 10: Re-import requests

**Files:**
- Modify: `src/lib/client-requests/rules.ts` (`decideReimportRequest`), tests
- Modify: `src/lib/client-requests/run-reminders.ts` (open re-import requests)

**Interfaces:**
- Produces:
  - `REIMPORT_AFTER_DAYS = 35`
  - `decideReimportRequest(input: { round: number; firstSentAt: Date; disputesInRound: number; responsesInRound: number; hasRequestForRound: boolean; now: Date }): { action: 'open'; round: number } | { action: 'none' }`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest';
import { decideReimportRequest } from '@/lib/client-requests/rules';

const firstSentAt = new Date('2026-12-01T00:00:00Z');
const day = (n: number) => new Date(firstSentAt.getTime() + n * 86400_000);
const base = { round: 2, firstSentAt, disputesInRound: 4, responsesInRound: 0, hasRequestForRound: false };

describe('decideReimportRequest', () => {
  it('opens 35 days after the round was first sent', () => {
    expect(decideReimportRequest({ ...base, now: day(34) })).toEqual({ action: 'none' });
    expect(decideReimportRequest({ ...base, now: day(35) })).toEqual({ action: 'open', round: 2 });
  });
  it('opens early when every dispute in the round has a response', () => {
    expect(decideReimportRequest({ ...base, responsesInRound: 4, now: day(20) })).toEqual({ action: 'open', round: 2 });
    expect(decideReimportRequest({ ...base, responsesInRound: 3, now: day(20) })).toEqual({ action: 'none' });
  });
  it('never opens twice for a round', () => {
    expect(decideReimportRequest({ ...base, hasRequestForRound: true, now: day(40) })).toEqual({ action: 'none' });
  });
  it('ignores an empty round', () => {
    expect(decideReimportRequest({ ...base, disputesInRound: 0, now: day(40) })).toEqual({ action: 'none' });
  });
});
```

- [ ] **Step 2: Run, implement, run**

```ts
export const REIMPORT_AFTER_DAYS = 35;

export function decideReimportRequest(input: { round: number; firstSentAt: Date; disputesInRound: number; responsesInRound: number; hasRequestForRound: boolean; now: Date }) {
  if (input.hasRequestForRound || input.disputesInRound === 0) return { action: 'none' as const };
  const allIn = input.responsesInRound >= input.disputesInRound;
  const due = input.now.getTime() - input.firstSentAt.getTime() >= REIMPORT_AFTER_DAYS * 86400_000;
  return allIn || due ? { action: 'open' as const, round: input.round } : { action: 'none' as const };
}
```

- [ ] **Step 3: Wire into the runner**

For each active Credit Restoration engagement: find its highest round with a sent dispute (`min(disputes.sentAt)` per round, counting `responseReceivedAt IS NOT NULL` for responses), check for any `upload_credit_report` request for that round (any status), call `decideReimportRequest`, and `openRequest({ kind: 'upload_credit_report', disputeRound: round, requestedById: null })`. The new request is then reminded by the same `decideReminder` path on later runs.

Add a runner test with a mocked store, showing one request opened for the latest sent round only.

- [ ] **Step 4: Run, validate, commit**

Run: `npx vitest run src/lib/client-requests` then `npm run validate`.
Expected: PASS.

```bash
git add src/lib/client-requests
git commit -m "feat(requests): ask for a new credit report after each dispute round"
```

---

### Task 11: Documents tab

**Files:**
- Create: `src/app/workspace/clients/[id]/documents/page.tsx`
- Create: `src/components/workspace/client-detail/DocumentsTab.tsx`, `src/components/workspace/client-detail/__tests__/DocumentsTab.test.tsx`
- Modify: `src/lib/client-workspace/loaders.ts` (`loadClientDocuments`, `loadClientRequests`)

- [ ] **Step 1: Write the failing component test**

Cover: documents grouped as "Needs review" (client uploads pending) first, then all others newest first; each row shows type label, file name, uploader ("Client" / "Staff"), date and a status badge with text; "Accept" posts `{ decision: 'accept' }` and calls `router.refresh()`; "Reject" opens a `Dialog` whose confirm stays disabled until a reason is typed; "Request a document" opens a `Dialog` with a document type select and posts to the requests route; open requests show "Requested <date> · <n> reminders sent" and a "Cancel request" button; "Upload" opens a `Dialog` with type select and file input (PDF, JPEG, PNG, max 10 MB).

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/components/workspace/client-detail/__tests__/DocumentsTab.test.tsx` and confirm FAIL. Implement the page (loads documents and requests through the loaders) and the component, using `Dialog` (Task 2), the routes from Tasks 7 and 8, and `router.refresh()` after each mutation. Document type labels: Government ID, Social Security card, Proof of address, Credit report, Agreement copy, Bureau letter, Correspondence, Other. View/download links use the existing signed URL route for documents (find it with `rg -n "getSignedDownloadUrl" src/app/api`); if there is no staff route for identity documents, add `GET /api/workspace/clients/[id]/documents/[documentId]/download` (`clients:read`) that returns a redirect to `getSignedDownloadUrl(key)`, recording a sensitive read. Run again: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/app/workspace/clients/[id]/documents src/components/workspace/client-detail src/lib/client-workspace/loaders.ts src/app/api/workspace/clients
git commit -m "feat(documents): add the client Documents tab with review and requests"
```

---

### Task 12: Overview checklists

**Files:**
- Create: `src/lib/client-workspace/stage-steps.ts`, `src/lib/client-workspace/__tests__/stage-steps.test.ts`
- Create: `src/components/workspace/client-detail/ChecklistCards.tsx`, tests
- Modify: `src/components/workspace/client-detail/OverviewTab.tsx`, `BillingTab.tsx` (the gate list becomes a link "See onboarding checklist on Overview")
- Modify: `src/app/workspace/clients/[id]/overview/page.tsx` (loads gate records, documents, requests, steps facts)

**Interfaces:**
- Produces:

```ts
export interface StageStepFacts {
  stage: EngagementLifecycleStage | null;
  firstDisputePackageSubmitted: boolean;
  reportsImported: number;
  roundsSent: number;
  latestRoundAllResponded: boolean;
  reportAfterLatestRound: boolean;
}
export interface StageStep { key: string; label: string; done: boolean }
export function stageSteps(facts: StageStepFacts): StageStep[];

export type RequiredDocStatus = 'missing' | 'requested' | 'pending_review' | 'rejected' | 'accepted';
export function requiredDocumentStatus(type: 'government_id' | 'proof_of_address', documents: Array<{ documentType: string; reviewStatus: string; createdAt: Date }>, openRequests: Array<{ kind: string; documentType: string | null }>): RequiredDocStatus;
```

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest';
import { requiredDocumentStatus, stageSteps } from '@/lib/client-workspace/stage-steps';

describe('stageSteps', () => {
  it('lists onboarding steps from data', () => {
    expect(stageSteps({ stage: 'ready_for_first_work', firstDisputePackageSubmitted: false, reportsImported: 1, roundsSent: 0, latestRoundAllResponded: false, reportAfterLatestRound: false }))
      .toEqual([
        { key: 'report_imported', label: 'Credit report imported', done: true },
        { key: 'first_package', label: 'First dispute package submitted', done: false },
      ]);
  });

  it('lists round steps while active', () => {
    expect(stageSteps({ stage: 'awaiting_response', firstDisputePackageSubmitted: true, reportsImported: 2, roundsSent: 2, latestRoundAllResponded: true, reportAfterLatestRound: false }))
      .toEqual([
        { key: 'round_sent', label: 'Round 2 letters sent', done: true },
        { key: 'responses_in', label: 'All round 2 responses recorded', done: true },
        { key: 'report_after_round', label: 'New credit report after round 2', done: false },
      ]);
  });

  it('returns no steps without an engagement', () => {
    expect(stageSteps({ stage: null, firstDisputePackageSubmitted: false, reportsImported: 0, roundsSent: 0, latestRoundAllResponded: false, reportAfterLatestRound: false })).toEqual([]);
  });
});

describe('requiredDocumentStatus', () => {
  const doc = (documentType: string, reviewStatus: string, day: number) => ({ documentType, reviewStatus, createdAt: new Date(2026, 11, day) });
  it('uses the newest document of the type', () => {
    expect(requiredDocumentStatus('proof_of_address', [doc('proof_of_address', 'rejected', 1), doc('proof_of_address', 'pending_review', 3)], [])).toBe('pending_review');
  });
  it('is requested when only an open request exists', () => {
    expect(requiredDocumentStatus('government_id', [], [{ kind: 'upload_document', documentType: 'government_id' }])).toBe('requested');
  });
  it('is missing otherwise', () => {
    expect(requiredDocumentStatus('government_id', [doc('ssn_card', 'accepted', 1)], [])).toBe('missing');
  });
});
```

Steps per group: lead, consultation and agreement have none (the Compliance Gate list covers them); onboarding: `report_imported`, `first_package`; active: `round_sent`, `responses_in`, `report_after_round` for the latest round; completed: none.

- [ ] **Step 2: Run, implement, run**

Run: `npx vitest run src/lib/client-workspace/__tests__/stage-steps.test.ts`, confirm FAIL, implement, and run again for PASS.

- [ ] **Step 3: Cards**

`ChecklistCards` renders two cards. "Onboarding and progress": the Compliance Gate checks (label, Passed / Open as text plus icon; attested checks keep the existing attest action, moved from `BillingTab` into a shared `GateCheckRow` component), then `stageSteps`. "Required documents": government ID, proof of address and signed agreement, each with its status badge and an action ("Request" opens the Task 11 request dialog; "Review" links to `/documents`). Component test: statuses render as text; a missing document shows "Request".

Remove the gate list from `BillingTab` and show a link instead. Update `BillingTab`'s tests.

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/components/workspace/client-detail src/lib/client-workspace`
Expected: PASS.

```bash
git add src/lib/client-workspace src/components/workspace/client-detail src/app/workspace/clients/[id]/overview
git commit -m "feat(clients): show progress and required documents checklists on Overview"
```

---

### Task 13: Scores tab with manual entry

**Files:**
- Create: `src/lib/manual-scores.ts`, `src/lib/__tests__/manual-scores.test.ts`
- Create: `src/app/api/workspace/clients/[id]/scores/route.ts` (POST), `src/app/api/workspace/clients/[id]/scores/[entryId]/route.ts` (DELETE)
- Create: `src/app/workspace/clients/[id]/scores/page.tsx`
- Create: `src/components/workspace/client-detail/ScoresTab.tsx`, tests
- Modify: `src/components/workspace/ScoreTrendChart.tsx` (optional `markers` prop)
- Modify: `src/components/workspace/ProgressTab.tsx` (rendered inside the Scores page; remove it from Overview)

**Interfaces:**
- Produces:
  - `manualScoreSchema` (zod): `{ recordedOn: string (YYYY-MM-DD, not in the future), transunion?: int 300-850, experian?: same, equifax?: same, sourceLabel: string 1-80, note?: string max 500 }`, with at least one score
  - `averageOf(scores: Array<number | null | undefined>): number | null` (rounded)
  - `scoreMarkers(rounds: Array<{ round: number; sentAt: Date }>, deletions: Array<{ responseDate: Date; creditorName: string | null }>): Array<{ date: string; kind: 'round' | 'deletion'; label: string }>`
  - `ScoreTrendChart` prop `markers?: Array<{ date: string; kind: 'round' | 'deletion'; label: string }>`

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it } from 'vitest';
import { averageOf, manualScoreSchema, scoreMarkers } from '@/lib/manual-scores';

const today = new Date().toISOString().slice(0, 10);

describe('manual scores', () => {
  it('needs at least one score in range', () => {
    expect(manualScoreSchema.safeParse({ recordedOn: today, sourceLabel: 'Client app' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 900, sourceLabel: 'Client app' }).success).toBe(false);
    expect(manualScoreSchema.safeParse({ recordedOn: today, experian: 640, sourceLabel: 'Client app' }).success).toBe(true);
  });
  it('rejects a future date', () => {
    expect(manualScoreSchema.safeParse({ recordedOn: '2999-01-01', experian: 640, sourceLabel: 'x' }).success).toBe(false);
  });
  it('averages only present scores', () => {
    expect(averageOf([640, null, 661])).toBe(651);
    expect(averageOf([null, undefined])).toBeNull();
  });
  it('builds round and deletion markers in date order', () => {
    expect(scoreMarkers(
      [{ round: 1, sentAt: new Date('2026-01-05T00:00:00Z') }],
      [{ responseDate: new Date('2026-02-10T00:00:00Z'), creditorName: 'Midland' }],
    )).toEqual([
      { date: '2026-01-05', kind: 'round', label: 'Round 1 sent' },
      { date: '2026-02-10', kind: 'deletion', label: 'Deleted: Midland' },
    ]);
  });
});
```

- [ ] **Step 2: Run, implement, run**

Implement `src/lib/manual-scores.ts`. The future-date check compares `recordedOn` with today's date in UTC. Run until PASS.

- [ ] **Step 3: Routes**

POST (`clients:write`): validate, insert `credit_score_history` with `source: 'manual_entry'`, `recordedAt` = `recordedOn` at 12:00 UTC, `averageScore` = `averageOf`, `notes` = `` `${sourceLabel}${note ? ` — ${note}` : ''}` ``, and record admin activity. DELETE (`clients:write`): only rows with `source = 'manual_entry'` for that client (409 `NOT_MANUAL` otherwise). Route tests: capability, validation 400, `NOT_MANUAL` 409.

- [ ] **Step 4: Tab**

Scores page loads score history, round first-sent dates and deletion outcomes, and renders `ScoresTab`: the chart with markers (vertical reference lines via Recharts `ReferenceLine`, with the label in a tooltip and a legend explaining the two marker kinds), the history table (date, TU, EX, EQ, average, source badge "Import"/"Manual", note, delete button for manual rows with an in-page confirm `Dialog`), an "Add scores" button opening a `Dialog` form, and the old `ProgressTab` (wins, report comparison) below. Component test: manual rows have a delete button and import rows don't; the form submit is disabled until a score is entered.

- [ ] **Step 5: Run and commit**

Run: `npx vitest run src/lib/__tests__/manual-scores.test.ts src/components/workspace src/__tests__/api/admin`
Expected: PASS.

```bash
git add src/lib/manual-scores.ts src/lib/__tests__/manual-scores.test.ts src/app/api/workspace/clients/[id]/scores src/app/workspace/clients/[id]/scores src/components/workspace
git commit -m "feat(scores): add manual score entry and dispute markers on the score chart"
```

---

### Task 14: Messages tab and communications feed

**Files:**
- Create: `src/lib/communications-feed.ts`, `src/lib/__tests__/communications-feed.test.ts`
- Create: `src/app/api/workspace/clients/[id]/feed/route.ts` (GET, paged)
- Create: `src/app/workspace/clients/[id]/messages/page.tsx`
- Create: `src/components/workspace/client-detail/MessagesTab.tsx`, `CommunicationsFeed.tsx`, tests
- Modify: `src/components/workspace/client-detail/OverviewTab.tsx` (latest 5 entries)

**Interfaces:**
- Produces:

```ts
export type FeedKind = 'message_in' | 'message_out' | 'email' | 'request' | 'agreement' | 'document' | 'note';
export interface FeedEntry { id: string; at: string; kind: FeedKind; title: string; detail: string | null; href: string | null }
export function mergeFeed(sources: FeedEntry[][], limit: number): { entries: FeedEntry[]; nextBefore: string | null };
export function loadCommunicationsFeed(clientId: string, options: { limit: number; before: Date | null }): Promise<{ entries: FeedEntry[]; nextBefore: string | null }>;
```

- [ ] **Step 1: Write the failing merge test**

```ts
import { describe, expect, it } from 'vitest';
import { mergeFeed, type FeedEntry } from '@/lib/communications-feed';

const entry = (id: string, at: string, kind: FeedEntry['kind'] = 'email'): FeedEntry => ({ id, at, kind, title: id, detail: null, href: null });

describe('mergeFeed', () => {
  it('merges sources newest first and cuts at the limit', () => {
    const result = mergeFeed([
      [entry('m1', '2026-12-03T10:00:00Z', 'message_in'), entry('m2', '2026-12-01T10:00:00Z', 'message_out')],
      [entry('e1', '2026-12-02T10:00:00Z')],
    ], 2);
    expect(result.entries.map((e) => e.id)).toEqual(['m1', 'e1']);
    expect(result.nextBefore).toBe('2026-12-02T10:00:00.000Z');
  });

  it('returns no cursor when everything fits', () => {
    expect(mergeFeed([[entry('a', '2026-12-01T00:00:00Z')]], 5).nextBefore).toBeNull();
  });

  it('breaks ties by id so paging is stable', () => {
    const result = mergeFeed([[entry('b', '2026-12-01T00:00:00Z'), entry('a', '2026-12-01T00:00:00Z')]], 5);
    expect(result.entries.map((e) => e.id)).toEqual(['b', 'a']);
  });
});
```

- [ ] **Step 2: Run, implement, run**

`mergeFeed` flattens, sorts by `at` descending then `id` descending, slices to `limit`, and sets `nextBefore` to the last entry's `at` (normalised with `new Date(at).toISOString()`) when more entries remain. Run until PASS.

`loadCommunicationsFeed` queries each source with `at < before` (when given), `limit` rows each, newest first: `messages` joined through `message_threads.client_id` (direction from `sender_type`; detail is the first 140 characters of the content, decrypted with the existing messaging helper if messages are encrypted, so check how `/api/workspace/messages` returns content); `email_send_log` (title is the subject; status in detail); `client_requests` events (opened, reminders sent, escalated, fulfilled, each a separate entry from its timestamps); `client_agreements` (sent, signed); `client_identity_documents` (uploaded, reviewed); `client_notes` (first 140 characters). Then `mergeFeed`. Each entry's `href` points at the matching tab.

- [ ] **Step 3: Route and tabs**

Feed route (`clients:read`): `?limit=` (default 30, max 100) and `?before=` ISO date (400 if invalid). Messages page: thread list for the client from the existing messages API data (move the GET query into a cached loader `loadClientThreads` that the route also uses), the existing compose flow (find the component used by `src/app/workspace/messages/page.tsx` and reuse it scoped to this client), and `CommunicationsFeed` beside it on desktop, below it on phones, with "Load older" using `nextBefore`. Overview shows the five newest entries and "View all" linking to Messages.

Component test: entries render with a kind label in text ("Email", "Message from client", "Reminder", ...); "Load older" fetches with `before`.

- [ ] **Step 4: Run and commit**

Run: `npx vitest run src/lib/__tests__/communications-feed.test.ts src/components/workspace/client-detail`
Expected: PASS.

```bash
git add src/lib/communications-feed.ts src/lib/__tests__/communications-feed.test.ts src/app/api/workspace/clients/[id]/feed src/app/workspace/clients/[id]/messages src/components/workspace/client-detail src/lib/client-workspace/loaders.ts src/app/api/workspace/messages
git commit -m "feat(clients): add the Messages tab and communications feed"
```

---

### Task 15: Glossary, browser check, final validation

**Files:**
- Modify: `CONTEXT.md`

- [ ] **Step 1: Glossary**

Add under the Glossary: **Client Request** (something the firm is waiting on from a client: a signature, a document or a new credit report; it closes automatically when the thing arrives), **Reminder** (an email sent on day 2, 5 or 10 of an open Client Request), **Escalation** (a staff task created when reminders have not worked), **Communications Feed** (every message, email, reminder and document event for a client in date order, computed from existing records). Under **Client Lifecycle**, add one paragraph: the staff stepper groups these stages into six visible steps, with the table from the spec.

- [ ] **Step 2: Browser check**

Run `npm run dev` against a local database seeded with one client in each stage group. At 375px and 1280px: every tab loads by URL; the sidebar sticks on desktop and collapses on phone; the stepper and tab bar scroll inside themselves; no horizontal page scroll; Dialogs trap focus and close on Escape; Documents review, requests, manual scores and the feed work end to end; no console errors. Trigger the cron locally with `curl -X POST -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/client-reminders` after back-dating a request in the local database, and confirm a reminder email is logged.

- [ ] **Step 3: Validate and commit**

Run: `npm run validate`
Expected: all pass.

```bash
git add CONTEXT.md
git commit -m "docs: add client request, reminder and feed terms to the glossary"
```

## Release checklist (for the owner)

1. Run `scripts/enum-precheck.ts` read-only against production; review unknown lifecycle stages and unmatched legacy documents.
2. Back up, then apply this phase's migrations.
3. Schedule `POST /api/cron/client-reminders` daily in Vercel cron.
4. Review the default `request_reminder` and `document_rejected` email templates in Settings → Email templates.
