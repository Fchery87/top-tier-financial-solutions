# Phase 2a/2c: Bank Account Payments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let staff collect an issued, payable invoice from a client's authorized bank account by demand draft (2c), with the shared authorization, guard, attempt and return machinery (2a). ACH (2b) is wired behind a processor interface that refuses until a processor exists.

**Architecture:** One method-agnostic core. A pure `decideCollection` holds every "no wrong charge" rule. `collectInvoice` loads the facts, locks the invoice, runs `decideCollection`, and inserts a `payment_attempts` row, all in one transaction, with a partial unique index as the double-click backstop. Settling an attempt goes through the existing `applyLedgerCommand`, which re-checks `decideInvoicePayable`. Bank account numbers use the existing `encrypt`/`decrypt`, are masked everywhere, and are revealed only through an audited 15-minute window.

**Tech Stack:** Next.js 16 route handlers, Drizzle 0.45 on Postgres (Neon), vitest, zod. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-04-bank-payments-design.md`. Read it first, plus ADR 0002 and ADR 0006.

**Branch:** implement on a new branch `feat/bank-payments`, created from `feat/bank-payments-design`. Never work on `main`.

## Global Constraints

- Agents never run migrations (`db:migrate`, `db:push`) and never connect to a real database. Run `npm run db:generate` only. Migrations are applied by the owner.
- Never print, log, or put in an audit row a full account number. Audit rows may hold `last4` and ids only.
- Mock-only tests, using `queryChain` from `@/__tests__/fixtures/compliance-gate` and the `vi.hoisted` pattern in `src/lib/__tests__/round-invoice-store-draft-issue.test.ts`.
- Ids are text from `randomUUID()` (import `{ randomUUID } from 'crypto'`).
- Imports use `@/` for `src` and `@/db/client`, `@/db/schema` for the database.
- Windows-safe scripts. Conventional Commits. End every commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Hold default is 10 days and can never be configured below 10 (`HOLD_DAYS_MIN`). Retry limit: 2 re-attempts within 180 days of the first counted attempt. Unknown return codes are never retried.
- Collection is a staff click per invoice. Nothing in this plan charges automatically.
- Draft print file reveal window: 15 minutes. Demand drafts are refused unless the sales channel is `online` or `in_person`.
- `payments_enabled` defaults to false. Capabilities `payments:collect`, `payments:reveal_bank_details`, `payments:record_outcome` are granted to `admin` and `super_admin` only.
- Verification before claiming done: `npm run lint`, `npm run build`, `npm run typecheck`, `npx vitest run`, run as separate commands (the combined `npm run validate` gets killed for low memory). Run `build` before `typecheck`. Set `NODE_OPTIONS=--max-old-space-size=8192`.

## File Structure

Create (all under `src/lib/payments/` unless noted):
- `aba.ts`: routing checksum and account-number format.
- `return-reasons.ts`: return codes and `classifyReturn`.
- `hold.ts`: notice hold arithmetic.
- `amount-words.ts`: dollars-and-cents in words for the draft.
- `decide-collection.ts`: the pure guard function.
- `config.ts`: `payments_enabled`, hold days, payee name.
- `authorization-text.ts`: versioned authorization wording (legal-review file).
- `authorization-store.ts`: create, revoke, read masked, load for collection.
- `ach-processor.ts`: processor interface; unconfigured default refuses.
- `collect-invoice.ts`: `previewCollection`, `collectInvoice`.
- `attempt-outcomes.ts`: deposited, settled, returned, cancelled.
- `draft-print.ts`: reveal window and print data; `draft-render.ts`: pure HTML.
- `notices.ts`: client emails.
- `payments-overview.ts`: per-client state for the staff panel.
- `__tests__/` beside each.
- Routes: `src/app/api/portal/bank-authorization/route.ts`, `src/app/api/workspace/clients/[id]/payments/route.ts`, `.../payments/collect/route.ts`, `.../payments/attempts/[attemptId]/route.ts`, `.../payments/attempts/[attemptId]/draft/route.ts`, `.../payments/authorizations/[authId]/route.ts`.
- UI: `src/app/portal/payment-method/page.tsx`, `src/components/workspace/client-detail/PaymentsPanel.tsx`.
- Docs: `docs/adr/0007-collect-invoices-from-bank-accounts.md`, `docs/superpowers/plans/2026-12-04-phase-2-release-notes.md`.

Modify: `db/schema.ts`, `src/lib/capabilities.ts`, `src/lib/encryption-rotation.ts`, `scripts/rotate-encryption-keys.ts`, `src/lib/email-service.ts`, `src/lib/round-invoice-store.ts`, `src/components/workspace/client-detail/BillingTab.tsx`, `src/app/portal/layout.tsx`, `CONTEXT.md`, `docs/superpowers/specs/2026-12-04-bank-payments-design.md`.

---

### Task 1: Pure rules (checksum, return codes, hold, amount words, collection decision)

**Files:**
- Create: `src/lib/payments/aba.ts`, `return-reasons.ts`, `hold.ts`, `amount-words.ts`, `decide-collection.ts`
- Test: `src/lib/payments/__tests__/aba.test.ts`, `return-reasons.test.ts`, `hold.test.ts`, `amount-words.test.ts`, `decide-collection.test.ts`

**Interfaces:**
- Produces:
  - `isValidRoutingNumber(value: string): boolean`, `isValidAccountNumber(value: string): boolean`
  - `RETURN_REASONS: readonly ReturnReason[]`, `classifyReturn(code: string): { known: boolean; retryable: boolean }`
  - `HOLD_DAYS_MIN = 10`, `DEFAULT_NOTICE_HOLD_DAYS = 10`, `holdExpiresAt(basis: Date, holdDays: number): Date`
  - `amountInWords(cents: number): string`
  - `decideCollection(input: CollectionInput): CollectionDecision` plus the types `PaymentMethodKind`, `AttemptStatus`, `AttemptHistory`, `CollectionRefusalCode`, `MAX_REATTEMPTS`, `RETRY_WINDOW_DAYS`

- [ ] **Step 1: Write the failing tests**

`src/lib/payments/__tests__/aba.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { isValidAccountNumber, isValidRoutingNumber } from '@/lib/payments/aba';

describe('isValidRoutingNumber', () => {
  it('accepts numbers with a good ABA checksum', () => {
    expect(isValidRoutingNumber('021000021')).toBe(true);
    expect(isValidRoutingNumber('011401533')).toBe(true);
  });
  it('rejects a bad checksum, wrong length and non-digits', () => {
    expect(isValidRoutingNumber('021000022')).toBe(false);
    expect(isValidRoutingNumber('02100002')).toBe(false);
    expect(isValidRoutingNumber('0210000211')).toBe(false);
    expect(isValidRoutingNumber('02100002a')).toBe(false);
    expect(isValidRoutingNumber('')).toBe(false);
  });
});

describe('isValidAccountNumber', () => {
  it('accepts 4 to 17 digits only', () => {
    expect(isValidAccountNumber('1234')).toBe(true);
    expect(isValidAccountNumber('12345678901234567')).toBe(true);
    expect(isValidAccountNumber('123')).toBe(false);
    expect(isValidAccountNumber('123456789012345678')).toBe(false);
    expect(isValidAccountNumber('12 34')).toBe(false);
    expect(isValidAccountNumber('12a4')).toBe(false);
  });
});
```

`src/lib/payments/__tests__/return-reasons.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { classifyReturn, RETURN_REASONS } from '@/lib/payments/return-reasons';

describe('classifyReturn', () => {
  it('retries only insufficient and uncollected funds', () => {
    expect(classifyReturn('R01')).toEqual({ known: true, retryable: true });
    expect(classifyReturn('R09')).toEqual({ known: true, retryable: true });
    expect(classifyReturn('DRAFT_NSF')).toEqual({ known: true, retryable: true });
  });
  it('never retries unauthorized, revoked, closed or invalid accounts', () => {
    for (const code of ['R02', 'R03', 'R04', 'R05', 'R07', 'R08', 'R10', 'R29', 'DRAFT_UNAUTHORIZED', 'DRAFT_CLOSED', 'DRAFT_STOP', 'DRAFT_INVALID_ACCOUNT', 'DRAFT_OTHER']) {
      expect(classifyReturn(code)).toEqual({ known: true, retryable: false });
    }
  });
  it('treats an unknown or empty code as never retry', () => {
    expect(classifyReturn('R99')).toEqual({ known: false, retryable: false });
    expect(classifyReturn('')).toEqual({ known: false, retryable: false });
  });
  it('has unique codes', () => {
    const codes = RETURN_REASONS.map((reason) => reason.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});
```

`src/lib/payments/__tests__/hold.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTICE_HOLD_DAYS, HOLD_DAYS_MIN, holdExpiresAt } from '@/lib/payments/hold';

describe('holdExpiresAt', () => {
  it('adds whole days to the notice time', () => {
    expect(holdExpiresAt(new Date('2027-03-01T10:00:00.000Z'), 10).toISOString()).toBe('2027-03-11T10:00:00.000Z');
  });
  it('defaults to the legal floor', () => {
    expect(DEFAULT_NOTICE_HOLD_DAYS).toBe(10);
    expect(HOLD_DAYS_MIN).toBe(10);
  });
});
```

`src/lib/payments/__tests__/amount-words.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { amountInWords } from '@/lib/payments/amount-words';

describe('amountInWords', () => {
  it('writes dollars and cents', () => {
    expect(amountInWords(12345)).toBe('One hundred twenty-three and 45/100 dollars');
    expect(amountInWords(0)).toBe('Zero and 00/100 dollars');
    expect(amountInWords(100000)).toBe('One thousand and 00/100 dollars');
    expect(amountInWords(250050)).toBe('Two thousand five hundred and 50/100 dollars');
    expect(amountInWords(100000000)).toBe('One million and 00/100 dollars');
    expect(amountInWords(1900)).toBe('Nineteen and 00/100 dollars');
  });
  it('rejects negative or fractional cents', () => {
    expect(() => amountInWords(-1)).toThrow(RangeError);
    expect(() => amountInWords(1.5)).toThrow(RangeError);
  });
});
```

`src/lib/payments/__tests__/decide-collection.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { decideCollection, type AttemptHistory, type CollectionInput } from '@/lib/payments/decide-collection';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const ISSUED = new Date('2027-03-01T12:00:00.000Z');

function input(overrides: Partial<CollectionInput> = {}): CollectionInput {
  return {
    now: NOW,
    method: 'demand_draft',
    paymentsEnabled: true,
    achAvailable: false,
    holdDays: 10,
    invoice: { status: 'pending', issuedAt: ISSUED, engagementId: 'eng-1' },
    balanceCents: 25000,
    payable: { payable: true },
    salesChannel: 'online',
    authorization: { id: 'auth-1', engagementId: 'eng-1', status: 'active' },
    attempts: [],
    ...overrides,
  };
}

const attempt = (overrides: Partial<AttemptHistory>): AttemptHistory => ({
  status: 'returned',
  returnCode: 'R01',
  initiatedAt: new Date('2027-03-12T12:00:00.000Z'),
  returnedAt: new Date('2027-03-14T12:00:00.000Z'),
  ...overrides,
});

describe('decideCollection', () => {
  it('allows a clean first collection for the exact balance', () => {
    const decision = decideCollection(input());
    expect(decision).toEqual({
      ok: true,
      amountCents: 25000,
      attemptNumber: 1,
      noticeSentAt: ISSUED,
      holdUntil: new Date('2027-03-11T12:00:00.000Z'),
    });
  });

  it('refuses when payments are off, before any other check', () => {
    const decision = decideCollection(input({ paymentsEnabled: false, payable: { payable: false, blockers: [] } }));
    expect(decision).toMatchObject({ ok: false, code: 'PAYMENTS_DISABLED' });
  });

  it('refuses ACH until a processor is available', () => {
    expect(decideCollection(input({ method: 'ach' }))).toMatchObject({ ok: false, code: 'ACH_NOT_AVAILABLE' });
    expect(decideCollection(input({ method: 'ach', achAvailable: true }))).toMatchObject({ ok: true });
  });

  it('refuses an invoice that is not pending', () => {
    expect(decideCollection(input({ invoice: { status: 'draft', issuedAt: ISSUED, engagementId: 'eng-1' } }))).toMatchObject({ code: 'INVOICE_NOT_PENDING' });
    expect(decideCollection(input({ invoice: { status: 'paid', issuedAt: ISSUED, engagementId: 'eng-1' } }))).toMatchObject({ code: 'INVOICE_NOT_PENDING' });
  });

  it('refuses an invoice that fails the payable decision', () => {
    const decision = decideCollection(input({ payable: { payable: false, blockers: [{ kind: 'no_services_rendered' }] } }));
    expect(decision).toMatchObject({ ok: false, code: 'INVOICE_NOT_PAYABLE' });
  });

  it('refuses when no notice was sent, and while the hold is running', () => {
    expect(decideCollection(input({ invoice: { status: 'pending', issuedAt: null, engagementId: 'eng-1' } }))).toMatchObject({ code: 'NOTICE_MISSING' });
    const early = new Date('2027-03-10T12:00:00.000Z');
    expect(decideCollection(input({ now: early }))).toMatchObject({ ok: false, code: 'HOLD_ACTIVE' });
  });

  it('allows collection exactly when the hold ends', () => {
    expect(decideCollection(input({ now: new Date('2027-03-11T12:00:00.000Z') }))).toMatchObject({ ok: true });
  });

  it('refuses without an active authorization for this invoice engagement', () => {
    expect(decideCollection(input({ authorization: null }))).toMatchObject({ code: 'NO_AUTHORIZATION' });
    expect(decideCollection(input({ authorization: { id: 'a', engagementId: 'eng-1', status: 'revoked' } }))).toMatchObject({ code: 'NO_AUTHORIZATION' });
    expect(decideCollection(input({ authorization: { id: 'a', engagementId: 'eng-2', status: 'active' } }))).toMatchObject({ code: 'NO_AUTHORIZATION' });
  });

  it('blocks demand drafts for telemarketing and unknown channels, but not ACH', () => {
    expect(decideCollection(input({ salesChannel: 'telemarketing' }))).toMatchObject({ code: 'DRAFT_BLOCKED_TELEMARKETING' });
    expect(decideCollection(input({ salesChannel: null }))).toMatchObject({ code: 'DRAFT_BLOCKED_TELEMARKETING' });
    expect(decideCollection(input({ salesChannel: 'in_person' }))).toMatchObject({ ok: true });
    expect(decideCollection(input({ method: 'ach', achAvailable: true, salesChannel: 'telemarketing' }))).toMatchObject({ ok: true });
  });

  it('refuses while another attempt is in flight', () => {
    expect(decideCollection(input({ attempts: [attempt({ status: 'pending', returnCode: null, returnedAt: null })] }))).toMatchObject({ code: 'ATTEMPT_IN_FLIGHT' });
    expect(decideCollection(input({ attempts: [attempt({ status: 'submitted', returnCode: null, returnedAt: null })] }))).toMatchObject({ code: 'ATTEMPT_IN_FLIGHT' });
  });

  it('ignores failed attempts and numbers the next one after all of them', () => {
    const decision = decideCollection(input({ attempts: [attempt({ status: 'failed', returnCode: null, returnedAt: null })] }));
    expect(decision).toMatchObject({ ok: true, attemptNumber: 2 });
  });

  it('allows a retry after a retryable return, once a fresh hold has passed', () => {
    const returned = attempt({});
    const tooSoon = new Date('2027-03-20T12:00:00.000Z'); // 6 days after the return
    expect(decideCollection(input({ now: tooSoon, attempts: [returned] }))).toMatchObject({ code: 'HOLD_ACTIVE' });
    const later = new Date('2027-03-24T12:00:00.000Z'); // 10 days after the return
    const decision = decideCollection(input({ now: later, attempts: [returned] }));
    expect(decision).toMatchObject({ ok: true, attemptNumber: 2, noticeSentAt: returned.returnedAt });
  });

  it('never retries after an unauthorized or unknown return', () => {
    const later = new Date('2027-04-01T12:00:00.000Z');
    expect(decideCollection(input({ now: later, attempts: [attempt({ returnCode: 'R10' })] }))).toMatchObject({ code: 'RETURN_NOT_RETRYABLE' });
    expect(decideCollection(input({ now: later, attempts: [attempt({ returnCode: 'ZZZ' })] }))).toMatchObject({ code: 'RETURN_NOT_RETRYABLE' });
  });

  it('stops after the initial attempt plus two re-attempts have all returned', () => {
    const base = new Date('2027-03-12T12:00:00.000Z');
    const day = (n: number) => new Date(base.getTime() + n * 86_400_000);
    const history = [
      attempt({ initiatedAt: day(0), returnedAt: day(2) }),
      attempt({ initiatedAt: day(14), returnedAt: day(16) }),
      attempt({ initiatedAt: day(28), returnedAt: day(30) }),
    ];
    expect(decideCollection(input({ now: day(60), attempts: history }))).toMatchObject({ code: 'RETRY_LIMIT_REACHED' });
    expect(decideCollection(input({ now: day(60), attempts: history.slice(0, 2) }))).toMatchObject({ ok: true, attemptNumber: 3 });
  });

  it('stops retrying 180 days after the first attempt', () => {
    const first = new Date('2027-03-12T12:00:00.000Z');
    const late = new Date(first.getTime() + 181 * 86_400_000);
    const history = [attempt({ initiatedAt: first, returnedAt: new Date(first.getTime() + 2 * 86_400_000) })];
    expect(decideCollection(input({ now: late, attempts: history }))).toMatchObject({ code: 'RETRY_WINDOW_PASSED' });
  });

  it('refuses when there is nothing left to collect', () => {
    expect(decideCollection(input({ balanceCents: 0 }))).toMatchObject({ code: 'NOTHING_TO_COLLECT' });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/lib/payments/__tests__`
Expected: FAIL, modules not found.

- [ ] **Step 3: Write the implementations**

`src/lib/payments/aba.ts`:
```ts
/** ABA routing number: nine digits whose weighted sum (3,7,1 repeating) is a multiple of 10. */
export function isValidRoutingNumber(value: string): boolean {
  if (!/^\d{9}$/.test(value)) return false;
  const d = value.split('').map(Number);
  const sum = 3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8]);
  return sum % 10 === 0;
}

/** US bank account numbers are 4 to 17 digits. */
export function isValidAccountNumber(value: string): boolean {
  return /^\d{4,17}$/.test(value);
}
```

`src/lib/payments/return-reasons.ts`:
```ts
export type ReturnReason = {
  code: string;
  label: string;
  retryable: boolean;
  channel: 'ach' | 'demand_draft';
};

/** Staff pick from this list when recording a return. Anything not listed is never retried. */
export const RETURN_REASONS: readonly ReturnReason[] = [
  { code: 'R01', label: 'Insufficient funds', retryable: true, channel: 'ach' },
  { code: 'R09', label: 'Uncollected funds', retryable: true, channel: 'ach' },
  { code: 'R02', label: 'Account closed', retryable: false, channel: 'ach' },
  { code: 'R03', label: 'No account or unable to locate', retryable: false, channel: 'ach' },
  { code: 'R04', label: 'Invalid account number', retryable: false, channel: 'ach' },
  { code: 'R05', label: 'Unauthorized debit to consumer account', retryable: false, channel: 'ach' },
  { code: 'R07', label: 'Authorization revoked by customer', retryable: false, channel: 'ach' },
  { code: 'R08', label: 'Payment stopped', retryable: false, channel: 'ach' },
  { code: 'R10', label: 'Customer advises not authorized', retryable: false, channel: 'ach' },
  { code: 'R29', label: 'Corporate customer advises not authorized', retryable: false, channel: 'ach' },
  { code: 'DRAFT_NSF', label: 'Insufficient funds', retryable: true, channel: 'demand_draft' },
  { code: 'DRAFT_UNCOLLECTED', label: 'Uncollected funds', retryable: true, channel: 'demand_draft' },
  { code: 'DRAFT_CLOSED', label: 'Account closed', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_STOP', label: 'Payment stopped', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_UNAUTHORIZED', label: 'Customer says not authorized', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_INVALID_ACCOUNT', label: 'Invalid account', retryable: false, channel: 'demand_draft' },
  { code: 'DRAFT_OTHER', label: 'Other reason', retryable: false, channel: 'demand_draft' },
];

export function classifyReturn(code: string): { known: boolean; retryable: boolean } {
  const reason = RETURN_REASONS.find((candidate) => candidate.code === code);
  return reason ? { known: true, retryable: reason.retryable } : { known: false, retryable: false };
}
```

`src/lib/payments/hold.ts`:
```ts
const DAY_MS = 24 * 60 * 60 * 1000;

/** Advance notice of a varying-amount debit: collection waits this many days after the notice. */
export const DEFAULT_NOTICE_HOLD_DAYS = 10;
export const HOLD_DAYS_MIN = 10;

export function holdExpiresAt(basis: Date, holdDays: number): Date {
  return new Date(basis.getTime() + holdDays * DAY_MS);
}
```

`src/lib/payments/amount-words.ts`:
```ts
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function underThousand(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds) parts.push(`${ONES[hundreds]} hundred`);
  if (rest) {
    parts.push(rest < 20 ? ONES[rest] : `${TENS[Math.floor(rest / 10)]}${rest % 10 ? `-${ONES[rest % 10]}` : ''}`);
  }
  return parts.join(' ');
}

/** Legal amount for a draft, e.g. 12345 -> "One hundred twenty-three and 45/100 dollars". */
export function amountInWords(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) throw new RangeError('cents must be a non-negative integer');
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;
  let words: string;
  if (dollars === 0) {
    words = 'zero';
  } else {
    const groups: string[] = [];
    const millions = Math.floor(dollars / 1_000_000);
    const thousands = Math.floor((dollars % 1_000_000) / 1000);
    const units = dollars % 1000;
    if (millions) groups.push(`${underThousand(millions)} million`);
    if (thousands) groups.push(`${underThousand(thousands)} thousand`);
    if (units) groups.push(underThousand(units));
    words = groups.join(' ');
  }
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} and ${String(remainder).padStart(2, '0')}/100 dollars`;
}
```

`src/lib/payments/decide-collection.ts`:
```ts
import type { PayableDecision, SalesChannel } from '@/lib/billing-readiness';
import type { InvoiceStatus } from '@/lib/invoice-ledger';
import { holdExpiresAt } from '@/lib/payments/hold';
import { classifyReturn } from '@/lib/payments/return-reasons';

export type PaymentMethodKind = 'ach' | 'demand_draft';
export type AttemptStatus = 'pending' | 'submitted' | 'settled' | 'returned' | 'failed';

export const MAX_REATTEMPTS = 2;
export const RETRY_WINDOW_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AttemptHistory = {
  status: AttemptStatus;
  returnCode: string | null;
  initiatedAt: Date;
  returnedAt: Date | null;
};

export type CollectionRefusalCode =
  | 'PAYMENTS_DISABLED'
  | 'ACH_NOT_AVAILABLE'
  | 'INVOICE_NOT_PENDING'
  | 'INVOICE_NOT_PAYABLE'
  | 'NOTICE_MISSING'
  | 'HOLD_ACTIVE'
  | 'NO_AUTHORIZATION'
  | 'DRAFT_BLOCKED_TELEMARKETING'
  | 'ATTEMPT_IN_FLIGHT'
  | 'RETURN_NOT_RETRYABLE'
  | 'RETRY_LIMIT_REACHED'
  | 'RETRY_WINDOW_PASSED'
  | 'NOTHING_TO_COLLECT';

export type CollectionInput = {
  now: Date;
  method: PaymentMethodKind;
  paymentsEnabled: boolean;
  achAvailable: boolean;
  holdDays: number;
  invoice: { status: InvoiceStatus; issuedAt: Date | null; engagementId: string | null };
  balanceCents: number;
  payable: PayableDecision;
  salesChannel: SalesChannel | null;
  authorization: { id: string; engagementId: string; status: 'active' | 'revoked' | 'superseded' } | null;
  attempts: AttemptHistory[];
};

export type CollectionDecision =
  | { ok: true; amountCents: number; attemptNumber: number; holdUntil: Date; noticeSentAt: Date }
  | { ok: false; code: CollectionRefusalCode; reason: string };

function refuse(code: CollectionRefusalCode, reason: string): CollectionDecision {
  return { ok: false, code, reason };
}

/**
 * Every rule that stands between a staff click and a charge. Pure: callers load the facts and
 * hold the invoice row lock. The amount is always the exact outstanding balance; a caller never
 * supplies one. The caller checks the `payments:collect` capability before calling this.
 */
export function decideCollection(input: CollectionInput): CollectionDecision {
  const { now } = input;

  if (!input.paymentsEnabled) return refuse('PAYMENTS_DISABLED', 'Bank collection is turned off');
  if (input.method === 'ach' && !input.achAvailable) {
    return refuse('ACH_NOT_AVAILABLE', 'ACH collection is not available until a processor is connected');
  }
  if (input.invoice.status !== 'pending') {
    return refuse('INVOICE_NOT_PENDING', 'Only an issued, unpaid invoice can be collected');
  }
  if (!input.payable.payable) {
    return refuse('INVOICE_NOT_PAYABLE', 'Billing compliance checks for this invoice have not passed');
  }
  if (!input.invoice.issuedAt) {
    return refuse('NOTICE_MISSING', 'The invoice has no issue date, so no advance notice was sent');
  }

  const history = [...input.attempts].sort((a, b) => a.initiatedAt.getTime() - b.initiatedAt.getTime());
  const counted = history.filter((attempt) => attempt.status !== 'failed');
  const returned = counted.filter((attempt) => attempt.status === 'returned');
  const lastReturned = returned.length > 0 ? returned[returned.length - 1] : null;

  // A re-attempt needs a fresh notice: the return email states the earliest date, and the hold restarts there.
  const lastReturnTime = lastReturned ? (lastReturned.returnedAt ?? lastReturned.initiatedAt) : null;
  const noticeSentAt = lastReturnTime && lastReturnTime.getTime() > input.invoice.issuedAt.getTime()
    ? lastReturnTime
    : input.invoice.issuedAt;
  const holdUntil = holdExpiresAt(noticeSentAt, input.holdDays);
  if (now.getTime() < holdUntil.getTime()) {
    return refuse('HOLD_ACTIVE', `Advance notice period runs until ${holdUntil.toISOString().slice(0, 10)}`);
  }

  const authorization = input.authorization;
  if (!authorization || authorization.status !== 'active' || authorization.engagementId !== input.invoice.engagementId) {
    return refuse('NO_AUTHORIZATION', 'The client has no active bank authorization for this engagement');
  }

  if (input.method === 'demand_draft' && input.salesChannel !== 'online' && input.salesChannel !== 'in_person') {
    return refuse('DRAFT_BLOCKED_TELEMARKETING', 'Demand drafts are not allowed for telemarketing or unknown sales channels');
  }

  if (counted.some((attempt) => attempt.status === 'pending' || attempt.status === 'submitted')) {
    return refuse('ATTEMPT_IN_FLIGHT', 'Another collection attempt for this invoice is still in progress');
  }

  if (lastReturned) {
    if (!classifyReturn(lastReturned.returnCode ?? '').retryable) {
      return refuse('RETURN_NOT_RETRYABLE', 'The last return cannot be retried; the client must give a new authorization');
    }
    if (returned.length > MAX_REATTEMPTS) {
      return refuse('RETRY_LIMIT_REACHED', 'The retry limit for this invoice has been reached');
    }
    if (now.getTime() - counted[0].initiatedAt.getTime() > RETRY_WINDOW_DAYS * DAY_MS) {
      return refuse('RETRY_WINDOW_PASSED', 'The retry window for this invoice has passed');
    }
  }

  if (input.balanceCents <= 0) return refuse('NOTHING_TO_COLLECT', 'This invoice has no balance left to collect');

  return {
    ok: true,
    amountCents: input.balanceCents,
    attemptNumber: history.length + 1,
    holdUntil,
    noticeSentAt,
  };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/lib/payments/__tests__`
Expected: PASS (all five files).

- [ ] **Step 5: Commit**

```bash
git add src/lib/payments
git commit -m "feat(payments): add pure collection rules, return codes and ABA checksum"
```

---

### Task 2: Schema and migration

**Files:**
- Modify: `db/schema.ts` (add after the `paymentAuditLog` table, around line 1683; extend `emailTriggerTypeEnum`)
- Create: `drizzle/0064_*.sql` (generated)
- Test: `src/lib/payments/__tests__/schema.test.ts`

**Interfaces:**
- Produces: tables `bankAuthorizations`, `paymentAttempts`; enums `bankAccountTypeEnum`, `bankAuthorizationStatusEnum`, `paymentAttemptMethodEnum`, `paymentAttemptStatusEnum`; four new email trigger values `bank_authorization_received`, `payment_settled`, `payment_returned`, `bank_authorization_revoked`.

- [ ] **Step 1: Write the failing test**

`src/lib/payments/__tests__/schema.test.ts`:
```ts
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { bankAuthorizations, emailTriggerTypeEnum, paymentAttempts } from '@/db/schema';

describe('bank payments schema', () => {
  it('allows only one in-flight attempt per invoice', () => {
    const names = getTableConfig(paymentAttempts).indexes.map((index) => index.config.name);
    expect(names).toContain('payment_attempts_one_in_flight');
  });
  it('allows only one active authorization per engagement', () => {
    const names = getTableConfig(bankAuthorizations).indexes.map((index) => index.config.name);
    expect(names).toContain('bank_authorizations_one_active_per_engagement');
  });
  it('never stores the account number in plaintext', () => {
    const columns = getTableConfig(bankAuthorizations).columns.map((column) => column.name);
    expect(columns).toContain('account_number_encrypted');
    expect(columns).not.toContain('account_number');
  });
  it('registers the client email triggers', () => {
    for (const value of ['bank_authorization_received', 'payment_settled', 'payment_returned', 'bank_authorization_revoked']) {
      expect(emailTriggerTypeEnum.enumValues).toContain(value);
    }
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/lib/payments/__tests__/schema.test.ts`
Expected: FAIL (`bankAuthorizations` is not exported).

- [ ] **Step 3: Add the schema**

In `db/schema.ts`, add these four values to the end of `emailTriggerTypeEnum` (after `'request_reminder'`, add a comma): `'bank_authorization_received', 'payment_settled', 'payment_returned', 'bank_authorization_revoked'`.

After the `paymentAuditLog` table, add:
```ts
export const bankAccountTypeEnum = pgEnum('bank_account_type', ['checking', 'savings']);
export const bankAuthorizationStatusEnum = pgEnum('bank_authorization_status', ['active', 'revoked', 'superseded']);
export const paymentAttemptMethodEnum = pgEnum('payment_attempt_method', ['ach', 'demand_draft']);
export const paymentAttemptStatusEnum = pgEnum('payment_attempt_status', ['pending', 'submitted', 'settled', 'returned', 'failed']);

// A client's signed authorization to debit one bank account for one engagement. Rows are never edited
// except to supersede or revoke them; the wording the client saw is frozen on the row.
export const bankAuthorizations = pgTable('bank_authorizations', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'restrict' }),
  serviceEngagementId: text('service_engagement_id').notNull().references(() => serviceEngagements.id, { onDelete: 'restrict' }),
  routingNumber: text('routing_number').notNull(),
  accountNumberEncrypted: text('account_number_encrypted').notNull(),
  last4: text('last4').notNull(),
  accountType: bankAccountTypeEnum('account_type').notNull(),
  authorizationVersion: text('authorization_version').notNull(),
  authorizationText: text('authorization_text').notNull(),
  signerName: text('signer_name').notNull(),
  signedAt: timestamp('signed_at').notNull(),
  signedIp: text('signed_ip'),
  signedUserAgent: text('signed_user_agent'),
  status: bankAuthorizationStatusEnum('status').default('active').notNull(),
  revokedAt: timestamp('revoked_at'),
  revokedReason: text('revoked_reason'),
  revokedByKind: text('revoked_by_kind'), // 'client' | 'staff' | 'system'
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('bank_authorizations_clientId_idx').on(table.clientId),
  uniqueIndex('bank_authorizations_one_active_per_engagement')
    .on(table.serviceEngagementId)
    .where(sql`${table.status} = 'active'`),
]);

// One row per try to collect an invoice. The partial unique index is the double-click backstop.
export const paymentAttempts = pgTable('payment_attempts', {
  id: text('id').primaryKey(),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'restrict' }),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'restrict' }),
  authorizationId: text('authorization_id').notNull().references(() => bankAuthorizations.id, { onDelete: 'restrict' }),
  method: paymentAttemptMethodEnum('method').notNull(),
  amountCents: integer('amount_cents').notNull(),
  status: paymentAttemptStatusEnum('status').default('pending').notNull(),
  attemptNumber: integer('attempt_number').notNull(),
  noticeSentAt: timestamp('notice_sent_at').notNull(),
  holdUntil: timestamp('hold_until').notNull(),
  initiatedById: text('initiated_by_id').references(() => user.id, { onDelete: 'set null' }),
  initiatedAt: timestamp('initiated_at').notNull(),
  submittedAt: timestamp('submitted_at'),
  settledAt: timestamp('settled_at'),
  returnedAt: timestamp('returned_at'),
  returnCode: text('return_code'),
  failedReason: text('failed_reason'),
  revealOpenedAt: timestamp('reveal_opened_at'),
  ledgerEntryId: text('ledger_entry_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('payment_attempts_invoiceId_idx').on(table.invoiceId),
  index('payment_attempts_clientId_idx').on(table.clientId),
  uniqueIndex('payment_attempts_one_in_flight')
    .on(table.invoiceId)
    .where(sql`${table.status} IN ('pending', 'submitted')`),
  check('payment_attempts_amount_positive', sql`${table.amountCents} > 0`),
]);
```

- [ ] **Step 4: Run the test, then generate the migration**

Run: `npx vitest run src/lib/payments/__tests__/schema.test.ts` (expect PASS), then `npm run db:generate` (never `db:migrate`).
Expected: one new file `drizzle/0064_*.sql` plus meta updates. Open it and confirm it contains: `ALTER TYPE "public"."email_trigger_type" ADD VALUE` four times, four `CREATE TYPE`, two `CREATE TABLE`, the two partial unique indexes with their `WHERE` clauses, and the amount check. If drizzle placed the four `ALTER TYPE ... ADD VALUE` statements and other statements together in a way that Postgres rejects (a new enum value cannot be used in the same transaction that adds it), leave them as separate statements; nothing in this migration uses the new values.

- [ ] **Step 5: Prove the migration chain on an empty database**

In the scratchpad directory (never the repo), install `@electric-sql/pglite`, then write a script that creates a PGlite instance and executes every file in `drizzle/` in numeric order, splitting on `--> statement-breakpoint`. Run it. Expected: 0000 through 0064 all apply with no error. This proves syntax only; it is not a rehearsal against production data. Do not connect to any real database.

- [ ] **Step 6: Commit**

```bash
git add db/schema.ts drizzle src/lib/payments/__tests__/schema.test.ts
git commit -m "feat(payments): add bank authorization and payment attempt tables"
```

---

### Task 3: Capabilities, config, key rotation, email trigger types

**Files:**
- Modify: `src/lib/capabilities.ts`, `src/lib/encryption-rotation.ts`, `scripts/rotate-encryption-keys.ts`, `src/lib/email-service.ts`
- Create: `src/lib/payments/config.ts`
- Test: `src/__tests__/lib/capabilities.test.ts` (extend), `src/lib/payments/__tests__/config.test.ts`, the existing encryption-rotation test (extend)

**Interfaces:**
- Produces: capabilities `payments:collect`, `payments:reveal_bank_details`, `payments:record_outcome`; `getPaymentsConfig(): Promise<{ enabled: boolean; holdDays: number; payeeName: string }>`; setting keys `PAYMENTS_ENABLED_KEY = 'payments_enabled'`, `PAYMENTS_HOLD_DAYS_KEY = 'payments_notice_hold_days'`, `PAYMENTS_PAYEE_NAME_KEY = 'payments_payee_name'`.

- [ ] **Step 1: Write the failing tests**

Append to `src/__tests__/lib/capabilities.test.ts` inside the top-level `describe('can', ...)` (or a new describe at the end of the file):
```ts
describe('payments capabilities', () => {
  const payments = ['payments:collect', 'payments:reveal_bank_details', 'payments:record_outcome'] as const;
  it('keeps payment powers away from staff', () => {
    for (const capability of payments) expect(can('staff', capability)).toBe(false);
  });
  it('gives admin and super admin every payment power', () => {
    for (const capability of payments) {
      expect(can('admin', capability)).toBe(true);
      expect(can('super_admin', capability)).toBe(true);
    }
  });
});
```

`src/lib/payments/__tests__/config.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ getSettingWithDefault: vi.fn() }));
vi.mock('@/lib/settings-service', () => settings);

import { getPaymentsConfig } from '@/lib/payments/config';

function stub(values: Record<string, unknown>) {
  settings.getSettingWithDefault.mockImplementation(async (key: string, fallback: unknown) => (key in values ? values[key] : fallback));
}

describe('getPaymentsConfig', () => {
  beforeEach(() => vi.resetAllMocks());

  it('is off, with a 10 day hold and no payee, by default', async () => {
    stub({});
    expect(await getPaymentsConfig()).toEqual({ enabled: false, holdDays: 10, payeeName: '' });
  });
  it('turns on only for a real true', async () => {
    stub({ payments_enabled: 'true' });
    expect((await getPaymentsConfig()).enabled).toBe(false);
    stub({ payments_enabled: true });
    expect((await getPaymentsConfig()).enabled).toBe(true);
  });
  it('never allows a hold shorter than 10 days or a non-number', async () => {
    stub({ payments_notice_hold_days: 3 });
    expect((await getPaymentsConfig()).holdDays).toBe(10);
    stub({ payments_notice_hold_days: 'soon' });
    expect((await getPaymentsConfig()).holdDays).toBe(10);
    stub({ payments_notice_hold_days: 14 });
    expect((await getPaymentsConfig()).holdDays).toBe(14);
  });
  it('trims the payee name', async () => {
    stub({ payments_payee_name: '  Top Tier Financial Solutions  ' });
    expect((await getPaymentsConfig()).payeeName).toBe('Top Tier Financial Solutions');
  });
});
```

Open the existing encryption-rotation test (`npx vitest run encryption-rotation` lists it) and, wherever it asserts the list of rotation tables, add `'bank_authorizations'` to the expected list.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/__tests__/lib/capabilities.test.ts src/lib/payments/__tests__/config.test.ts encryption-rotation`
Expected: FAIL.

- [ ] **Step 3: Implement**

`src/lib/capabilities.ts`: add to the `Capability` union after `'billing:system'`:
```ts
  | 'payments:collect'               // start a bank collection on an invoice
  | 'payments:reveal_bank_details'   // open the demand-draft print file (full account number)
  | 'payments:record_outcome'        // mark deposited, settled, returned; revoke an authorization
```
and add the three strings to the `ADMIN` array after `'billing:system'`.

`src/lib/payments/config.ts`:
```ts
import { getSettingWithDefault } from '@/lib/settings-service';
import { DEFAULT_NOTICE_HOLD_DAYS, HOLD_DAYS_MIN } from '@/lib/payments/hold';

export const PAYMENTS_ENABLED_KEY = 'payments_enabled';
export const PAYMENTS_HOLD_DAYS_KEY = 'payments_notice_hold_days';
export const PAYMENTS_PAYEE_NAME_KEY = 'payments_payee_name';

export type PaymentsConfig = { enabled: boolean; holdDays: number; payeeName: string };

/** Off until the owner turns it on after legal review. The hold can be longer than 10 days, never shorter. */
export async function getPaymentsConfig(): Promise<PaymentsConfig> {
  const [enabled, holdDays, payeeName] = await Promise.all([
    getSettingWithDefault<unknown>(PAYMENTS_ENABLED_KEY, false),
    getSettingWithDefault<unknown>(PAYMENTS_HOLD_DAYS_KEY, DEFAULT_NOTICE_HOLD_DAYS),
    getSettingWithDefault<unknown>(PAYMENTS_PAYEE_NAME_KEY, ''),
  ]);
  return {
    enabled: enabled === true,
    holdDays: typeof holdDays === 'number' && Number.isInteger(holdDays) && holdDays >= HOLD_DAYS_MIN ? holdDays : DEFAULT_NOTICE_HOLD_DAYS,
    payeeName: typeof payeeName === 'string' ? payeeName.trim() : '',
  };
}
```

`src/lib/encryption-rotation.ts`: add `'bank_authorizations',` after `'disputes',` in `ENCRYPTION_ROTATION_TABLES`.

`scripts/rotate-encryption-keys.ts`: add `bankAuthorizations` to the schema import, then add a case in the row-reading switch (after the `'disputes'` case):
```ts
      case 'bank_authorizations': {
        const rows = await db
          .select({ id: bankAuthorizations.id, accountNumberEncrypted: bankAuthorizations.accountNumberEncrypted })
          .from(bankAuthorizations)
          .where(input.afterId ? gt(bankAuthorizations.id, input.afterId) : undefined)
          .orderBy(asc(bankAuthorizations.id))
          .limit(input.limit);
        return rows.map((row) => ({ id: row.id, values: { accountNumberEncrypted: row.accountNumberEncrypted } }));
      }
```
and in `updateRotationRow`'s switch (after the `'negative_items'` case):
```ts
    case 'bank_authorizations':
      await transaction
        .update(bankAuthorizations)
        .set({ accountNumberEncrypted: input.values.accountNumberEncrypted })
        .where(eq(bankAuthorizations.id, input.rowId));
      return;
```
If TypeScript reports the switch is not exhaustive or `disputes` appears after, place the new cases wherever keeps both switches exhaustive.

`src/lib/email-service.ts`: add `| 'bank_authorization_received' | 'payment_settled' | 'payment_returned' | 'bank_authorization_revoked'` to the `EmailTriggerType` union.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/__tests__/lib/capabilities.test.ts src/lib/payments/__tests__/config.test.ts encryption-rotation` then `npm run typecheck`
Expected: PASS; typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add src scripts
git commit -m "feat(payments): add payment capabilities, config, key rotation and email triggers"
```

---

### Task 4: Authorization wording, store, ACH processor interface and client notices

**Files:**
- Create: `src/lib/payments/authorization-text.ts`, `authorization-store.ts`, `ach-processor.ts`, `notices.ts`
- Test: `src/lib/payments/__tests__/authorization-text.test.ts`, `authorization-store.test.ts`

**Interfaces:**
- Consumes: `isValidRoutingNumber`, `isValidAccountNumber` (Task 1), `getPaymentsConfig` (Task 3), tables from Task 2, `encrypt` from `@/lib/encryption`.
- Produces:
  - `AUTHORIZATION_VERSION: string`, `buildAuthorizationText(input: { payeeName: string; holdDays: number }): string`
  - `createBankAuthorization(input: CreateAuthorizationInput): Promise<CreateAuthorizationResult>`
  - `revokeBankAuthorization(input: RevokeAuthorizationInput): Promise<RevokeAuthorizationResult>`
  - `listMaskedAuthorizations(clientId: string): Promise<MaskedAuthorization[]>`
  - `achProcessor: AchProcessor` with `configured: boolean`
  - `notifyAuthorizationReceived`, `notifyAuthorizationRevoked`, `notifyPaymentSettled`, `notifyPaymentReturned` (all `Promise<void>`, never throw)

```ts
export type CreateAuthorizationInput = {
  clientId: string; engagementId: string; routingNumber: string; accountNumber: string;
  accountType: 'checking' | 'savings'; signerName: string; authorizationVersion: string;
  ipAddress: string | null; userAgent: string | null; now: Date;
};
export type CreateAuthorizationResult =
  | { result: 'created'; authorizationId: string; last4: string }
  | { result: 'rejected'; code: 'INVALID_ROUTING' | 'INVALID_ACCOUNT' | 'SIGNATURE_REQUIRED' | 'STALE_AUTHORIZATION_VERSION' | 'NO_ACTIVE_ENGAGEMENT' | 'PAYMENTS_DISABLED'; reason: string };
export type RevokeAuthorizationInput = {
  authorizationId: string; clientId: string; by: 'client' | 'staff' | 'system'; reason: string;
  actorUserId: string | null; ipAddress: string | null; now: Date;
};
export type RevokeAuthorizationResult = { result: 'revoked' } | { result: 'not_active' };
export type MaskedAuthorization = {
  id: string; engagementId: string; last4: string; accountType: 'checking' | 'savings';
  status: 'active' | 'revoked' | 'superseded'; signedAt: Date; revokedAt: Date | null; revokedReason: string | null;
};
```

- [ ] **Step 1: Write the failing tests**

`src/lib/payments/__tests__/authorization-text.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { AUTHORIZATION_VERSION, buildAuthorizationText } from '@/lib/payments/authorization-text';

describe('buildAuthorizationText', () => {
  const text = buildAuthorizationText({ payeeName: 'Top Tier Financial Solutions', holdDays: 10 });
  it('names the payee, the notice period and the right to revoke', () => {
    expect(text).toContain('Top Tier Financial Solutions');
    expect(text).toContain('10 days');
    expect(text.toLowerCase()).toContain('revoke');
  });
  it('is stable for the same inputs and carries a version', () => {
    expect(buildAuthorizationText({ payeeName: 'Top Tier Financial Solutions', holdDays: 10 })).toBe(text);
    expect(AUTHORIZATION_VERSION).toMatch(/^draft-/);
  });
});
```

`src/lib/payments/__tests__/authorization-store.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
const encMock = vi.hoisted(() => ({ encrypt: vi.fn((value: string) => `enc(${value})`) }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
const noticeMock = vi.hoisted(() => ({ notifyAuthorizationReceived: vi.fn(), notifyAuthorizationRevoked: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/encryption', () => encMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/payments/notices', () => noticeMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { AUTHORIZATION_VERSION } from '@/lib/payments/authorization-text';
import { createBankAuthorization, revokeBankAuthorization } from '@/lib/payments/authorization-store';

const NOW = new Date('2027-03-01T00:00:00.000Z');
const base = {
  clientId: 'c1', engagementId: 'e1', routingNumber: '021000021', accountNumber: '123456789',
  accountType: 'checking' as const, signerName: 'Pat Client', authorizationVersion: AUTHORIZATION_VERSION,
  ipAddress: '1.2.3.4', userAgent: 'test', now: NOW,
};

function recordingTx(updateRows: unknown[] = [{ id: 'old' }]) {
  const inserts: Array<Record<string, unknown>> = [];
  const sets: Array<Record<string, unknown>> = [];
  const tx = {
    update: vi.fn(() => {
      const chain = queryChain(updateRows);
      chain.set.mockImplementation((values: Record<string, unknown>) => { sets.push(values); return chain; });
      return chain;
    }),
    insert: vi.fn(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => { inserts.push(values); return chain; });
      return chain;
    }),
  };
  dbMock.transaction.mockImplementation(async (work: (t: typeof tx) => unknown) => work(tx));
  return { inserts, sets };
}

describe('createBankAuthorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    encMock.encrypt.mockImplementation((value: string) => `enc(${value})`);
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('rejects a routing number with a bad checksum before touching the database', async () => {
    const out = await createBankAuthorization({ ...base, routingNumber: '021000022' });
    expect(out).toMatchObject({ result: 'rejected', code: 'INVALID_ROUTING' });
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('rejects a malformed account number, a missing signature and a stale wording version', async () => {
    expect(await createBankAuthorization({ ...base, accountNumber: '12' })).toMatchObject({ code: 'INVALID_ACCOUNT' });
    expect(await createBankAuthorization({ ...base, signerName: ' ' })).toMatchObject({ code: 'SIGNATURE_REQUIRED' });
    expect(await createBankAuthorization({ ...base, authorizationVersion: 'old' })).toMatchObject({ code: 'STALE_AUTHORIZATION_VERSION' });
  });

  it('refuses when the client has no active engagement of that id', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([]));
    expect(await createBankAuthorization(base)).toMatchObject({ result: 'rejected', code: 'NO_ACTIVE_ENGAGEMENT' });
  });

  it('encrypts the account number, supersedes the old authorization and audits without the number', async () => {
    dbMock.select.mockReturnValueOnce(queryChain([{ id: 'e1' }]));
    const { inserts, sets } = recordingTx();
    const out = await createBankAuthorization(base);
    expect(out).toMatchObject({ result: 'created', last4: '6789' });
    expect(sets[0]).toMatchObject({ status: 'superseded' });
    const authRow = inserts.find((row) => 'accountNumberEncrypted' in row)!;
    expect(authRow.accountNumberEncrypted).toBe('enc(123456789)');
    expect(authRow.last4).toBe('6789');
    expect(JSON.stringify(inserts)).not.toContain('"123456789"');
    const audit = inserts.find((row) => row.action === 'bank_authorization_created')!;
    expect(audit.details as string).not.toContain('123456789');
    expect(noticeMock.notifyAuthorizationReceived).toHaveBeenCalled();
  });
});

describe('revokeBankAuthorization', () => {
  beforeEach(() => vi.resetAllMocks());

  it('revokes an active authorization and audits it', async () => {
    const { inserts, sets } = recordingTx([{ id: 'a1', last4: '6789' }]);
    const out = await revokeBankAuthorization({ authorizationId: 'a1', clientId: 'c1', by: 'client', reason: 'Client asked', actorUserId: null, ipAddress: null, now: NOW });
    expect(out).toEqual({ result: 'revoked' });
    expect(sets[0]).toMatchObject({ status: 'revoked', revokedByKind: 'client', revokedReason: 'Client asked' });
    expect(inserts.some((row) => row.action === 'bank_authorization_revoked')).toBe(true);
  });

  it('does nothing for an authorization that is not active', async () => {
    recordingTx([]);
    expect(await revokeBankAuthorization({ authorizationId: 'a1', clientId: 'c1', by: 'staff', reason: 'x', actorUserId: 'u1', ipAddress: null, now: NOW })).toEqual({ result: 'not_active' });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/payments/__tests__/authorization-text.test.ts src/lib/payments/__tests__/authorization-store.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`src/lib/payments/authorization-text.ts`:
```ts
/**
 * Authorization wording. This file is the single place the text lives.
 *
 * NOT LEGALLY REVIEWED. Keep `payments_enabled` off until counsel has approved the wording, the
 * notice period and the retry rules (including state-law requirements). When counsel changes the
 * wording, change AUTHORIZATION_VERSION; the portal refuses a submission made against an older version.
 */
export const AUTHORIZATION_VERSION = 'draft-2026-12-04';

export function buildAuthorizationText(input: { payeeName: string; holdDays: number }): string {
  return [
    `I authorize ${input.payeeName} to collect payment for the services I have received, by debiting the bank account I identify on this form, either electronically or by a demand draft (check) drawn on that account.`,
    `Each time ${input.payeeName} issues an invoice, it will send me a notice of the amount. It will not collect that amount until at least ${input.holdDays} days after the notice. If a payment is returned, ${input.payeeName} may try again no more than twice, and only after sending me a new notice that states the earliest date.`,
    `I understand ${input.payeeName} may collect only for services already performed and only the amount shown on the notice. I can revoke this authorization at any time from my client portal or by contacting ${input.payeeName}; revoking stops new collections but does not cancel a payment already submitted.`,
    'I confirm I am an authorized signer on this account and that the account details I entered are correct.',
  ].join('\n\n');
}
```

`src/lib/payments/ach-processor.ts`:
```ts
export interface AchProcessor {
  /** True only when a real processor adapter is connected (Phase 2b). */
  readonly configured: boolean;
}

/**
 * Phase 2a ships no processor. The core refuses ACH while `configured` is false, so nothing can show
 * as "in flight" that was never sent. Phase 2b replaces this with a real adapter.
 */
export const achProcessor: AchProcessor = { configured: false };
```

`src/lib/payments/notices.ts`:
```ts
import { triggerAutomation } from '@/lib/email-service';
import { logServerEvent } from '@/lib/server-logger';

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

async function send(
  event: string,
  trigger: Parameters<typeof triggerAutomation>[0],
  clientId: string,
  variables: Record<string, string>,
  context?: Record<string, string>,
): Promise<void> {
  // A failed email must never undo or fail the payment action it reports.
  try {
    await triggerAutomation(trigger, clientId, variables, context);
  } catch (error) {
    logServerEvent({ level: 'error', event: `server.lib.payments.${event}_email_failed`, error });
  }
}

export function notifyAuthorizationReceived(clientId: string, last4: string): Promise<void> {
  return send('authorization_received', 'bank_authorization_received', clientId, { account_last4: last4 });
}

export function notifyAuthorizationRevoked(clientId: string, last4: string): Promise<void> {
  return send('authorization_revoked', 'bank_authorization_revoked', clientId, { account_last4: last4 });
}

export function notifyPaymentSettled(clientId: string, invoiceId: string, invoiceNumber: string, amountCents: number): Promise<void> {
  return send('payment_settled', 'payment_settled', clientId, { invoice_number: invoiceNumber, amount: money(amountCents) }, { invoice_id: invoiceId });
}

/** `earliestRetryDate` is an ISO date, or null when the return cannot be retried and the client must re-authorize. */
export function notifyPaymentReturned(
  clientId: string,
  invoiceId: string,
  invoiceNumber: string,
  amountCents: number,
  reasonLabel: string,
  earliestRetryDate: string | null,
): Promise<void> {
  return send('payment_returned', 'payment_returned', clientId, {
    invoice_number: invoiceNumber,
    amount: money(amountCents),
    reason: reasonLabel,
    earliest_retry_date: earliestRetryDate ?? 'not scheduled: please update your bank account in your client portal',
  }, { invoice_id: invoiceId });
}
```
(Check the actual `triggerAutomation` parameter list in `src/lib/email-service.ts` around line 444 and match its 4th argument type exactly; the issue flow passes `{ invoice_id }` as the 4th argument.)

`src/lib/payments/authorization-store.ts`:
```ts
import { randomUUID } from 'crypto';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, paymentAuditLog, serviceEngagements } from '@/db/schema';
import { encrypt } from '@/lib/encryption';
import { AUTHORIZATION_VERSION, buildAuthorizationText } from '@/lib/payments/authorization-text';
import { isValidAccountNumber, isValidRoutingNumber } from '@/lib/payments/aba';
import { getPaymentsConfig } from '@/lib/payments/config';
import { notifyAuthorizationReceived, notifyAuthorizationRevoked } from '@/lib/payments/notices';

export type CreateAuthorizationInput = {
  clientId: string;
  engagementId: string;
  routingNumber: string;
  accountNumber: string;
  accountType: 'checking' | 'savings';
  signerName: string;
  authorizationVersion: string;
  ipAddress: string | null;
  userAgent: string | null;
  now: Date;
};

export type CreateAuthorizationResult =
  | { result: 'created'; authorizationId: string; last4: string }
  | {
      result: 'rejected';
      code: 'INVALID_ROUTING' | 'INVALID_ACCOUNT' | 'SIGNATURE_REQUIRED' | 'STALE_AUTHORIZATION_VERSION' | 'NO_ACTIVE_ENGAGEMENT' | 'PAYMENTS_DISABLED';
      reason: string;
    };

function rejected(code: Extract<CreateAuthorizationResult, { result: 'rejected' }>['code'], reason: string): CreateAuthorizationResult {
  return { result: 'rejected', code, reason };
}

/** Called only from the client's own portal session. Staff never create or see full numbers. */
export async function createBankAuthorization(input: CreateAuthorizationInput): Promise<CreateAuthorizationResult> {
  if (!isValidRoutingNumber(input.routingNumber)) return rejected('INVALID_ROUTING', 'That routing number is not valid');
  if (!isValidAccountNumber(input.accountNumber)) return rejected('INVALID_ACCOUNT', 'Account numbers have 4 to 17 digits');
  if (!input.signerName.trim()) return rejected('SIGNATURE_REQUIRED', 'Type your full name to sign');
  if (input.authorizationVersion !== AUTHORIZATION_VERSION) {
    return rejected('STALE_AUTHORIZATION_VERSION', 'The authorization wording changed. Reload the page and review it again');
  }

  const config = await getPaymentsConfig();
  if (!config.enabled || !config.payeeName) return rejected('PAYMENTS_DISABLED', 'Bank payments are not available yet');

  const [engagement] = await db
    .select({ id: serviceEngagements.id })
    .from(serviceEngagements)
    .where(and(
      eq(serviceEngagements.id, input.engagementId),
      eq(serviceEngagements.clientId, input.clientId),
      eq(serviceEngagements.status, 'active'),
    ))
    .limit(1);
  if (!engagement) return rejected('NO_ACTIVE_ENGAGEMENT', 'No active service for this client');

  const last4 = input.accountNumber.slice(-4);
  const authorizationId = randomUUID();
  const text = buildAuthorizationText({ payeeName: config.payeeName, holdDays: config.holdDays });

  await db.transaction(async (tx) => {
    // The previous authorization stops working the moment the new one exists.
    await tx
      .update(bankAuthorizations)
      .set({ status: 'superseded' })
      .where(and(eq(bankAuthorizations.serviceEngagementId, input.engagementId), eq(bankAuthorizations.status, 'active')));

    await tx.insert(bankAuthorizations).values({
      id: authorizationId,
      clientId: input.clientId,
      serviceEngagementId: input.engagementId,
      routingNumber: input.routingNumber,
      accountNumberEncrypted: encrypt(input.accountNumber)!,
      last4,
      accountType: input.accountType,
      authorizationVersion: input.authorizationVersion,
      authorizationText: text,
      signerName: input.signerName.trim(),
      signedAt: input.now,
      signedIp: input.ipAddress,
      signedUserAgent: input.userAgent,
      status: 'active',
      createdAt: input.now,
    });

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: input.clientId,
      invoiceId: null,
      action: 'bank_authorization_created',
      details: JSON.stringify({ authorization_id: authorizationId, engagement_id: input.engagementId, last4, account_type: input.accountType, version: input.authorizationVersion }),
      performedById: null,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });
  });

  await notifyAuthorizationReceived(input.clientId, last4);
  return { result: 'created', authorizationId, last4 };
}

export type RevokeAuthorizationInput = {
  authorizationId: string;
  clientId: string;
  by: 'client' | 'staff' | 'system';
  reason: string;
  actorUserId: string | null;
  ipAddress: string | null;
  now: Date;
};
export type RevokeAuthorizationResult = { result: 'revoked' } | { result: 'not_active' };

/** Blocks new attempts at once. An attempt already submitted is not cancelled. */
export async function revokeBankAuthorization(input: RevokeAuthorizationInput): Promise<RevokeAuthorizationResult> {
  const revoked = await db.transaction(async (tx) => {
    const rows = await tx
      .update(bankAuthorizations)
      .set({ status: 'revoked', revokedAt: input.now, revokedReason: input.reason, revokedByKind: input.by })
      .where(and(
        eq(bankAuthorizations.id, input.authorizationId),
        eq(bankAuthorizations.clientId, input.clientId),
        eq(bankAuthorizations.status, 'active'),
      ))
      .returning({ id: bankAuthorizations.id, last4: bankAuthorizations.last4 });
    if (rows.length !== 1) return null;

    await tx.insert(paymentAuditLog).values({
      id: randomUUID(),
      clientId: input.clientId,
      invoiceId: null,
      action: 'bank_authorization_revoked',
      details: JSON.stringify({ authorization_id: input.authorizationId, by: input.by, reason: input.reason }),
      performedById: input.actorUserId,
      ipAddress: input.ipAddress,
      createdAt: input.now,
    });
    return rows[0];
  });

  if (!revoked) return { result: 'not_active' };
  await notifyAuthorizationRevoked(input.clientId, revoked.last4);
  return { result: 'revoked' };
}

export type MaskedAuthorization = {
  id: string;
  engagementId: string;
  last4: string;
  accountType: 'checking' | 'savings';
  status: 'active' | 'revoked' | 'superseded';
  signedAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
};

/** The only read used by screens. It never selects the routing or account number columns. */
export async function listMaskedAuthorizations(clientId: string): Promise<MaskedAuthorization[]> {
  const rows = await db
    .select({
      id: bankAuthorizations.id,
      engagementId: bankAuthorizations.serviceEngagementId,
      last4: bankAuthorizations.last4,
      accountType: bankAuthorizations.accountType,
      status: bankAuthorizations.status,
      signedAt: bankAuthorizations.signedAt,
      revokedAt: bankAuthorizations.revokedAt,
      revokedReason: bankAuthorizations.revokedReason,
    })
    .from(bankAuthorizations)
    .where(eq(bankAuthorizations.clientId, clientId))
    .orderBy(desc(bankAuthorizations.signedAt));
  return rows;
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/lib/payments/__tests__` then `npm run typecheck`
Expected: PASS; typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add src/lib/payments
git commit -m "feat(payments): add bank authorization store, wording, notices and ACH interface"
```

---

### Task 5: Portal payment-method route and page

**Files:**
- Create: `src/app/api/portal/bank-authorization/route.ts`, `src/app/portal/payment-method/page.tsx`
- Modify: `src/app/portal/layout.tsx` (nav entry)
- Test: `src/__tests__/api/portal/bank-authorization.test.ts`

**Interfaces:**
- Consumes: `createBankAuthorization`, `revokeBankAuthorization`, `listMaskedAuthorizations`, `AUTHORIZATION_VERSION`, `buildAuthorizationText`, `getPaymentsConfig`, `holdExpiresAt`.
- Produces: `GET /api/portal/bank-authorization` returning `{ enabled, version, text, holdDays, engagements: [{id, serviceType}], authorizations: MaskedAuthorization[], upcoming: [{ invoiceNumber, amountCents, earliestCollectionDate }] }`; `POST` (create), `DELETE` (revoke, body `{ authorizationId }`).

- [ ] **Step 1: Write the failing test**

`src/__tests__/api/portal/bank-authorization.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const authMock = vi.hoisted(() => ({ getSession: vi.fn() }));
const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const storeMock = vi.hoisted(() => ({ createBankAuthorization: vi.fn(), revokeBankAuthorization: vi.fn(), listMaskedAuthorizations: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'test', 'x-forwarded-for': '9.9.9.9' }) }));
vi.mock('@/lib/auth', () => ({ auth: { api: authMock } }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/payments/authorization-store', () => storeMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/server-logger', () => ({ logServerEvent: vi.fn() }));

import { AUTHORIZATION_VERSION } from '@/lib/payments/authorization-text';
import { DELETE, GET, POST } from '@/app/api/portal/bank-authorization/route';

const body = {
  engagementId: 'e1', routingNumber: '021000021', accountNumber: '123456789', accountNumberConfirm: '123456789',
  accountType: 'checking', signerName: 'Pat Client', agree: true, authorizationVersion: AUTHORIZATION_VERSION,
};
const post = (value: unknown) => new Request('http://x/api/portal/bank-authorization', { method: 'POST', body: JSON.stringify(value) });

describe('portal bank authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('rejects a signed-out request', async () => {
    authMock.getSession.mockResolvedValue(null);
    expect((await POST(post(body) as never)).status).toBe(401);
  });

  it('rejects mismatched account numbers and a missing agreement without calling the store', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    expect((await POST(post({ ...body, accountNumberConfirm: '999999999' }) as never)).status).toBe(400);
    expect((await POST(post({ ...body, agree: false }) as never)).status).toBe(400);
    expect(storeMock.createBankAuthorization).not.toHaveBeenCalled();
  });

  it('creates an authorization for the signed-in client, never one named in the body', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.createBankAuthorization.mockResolvedValue({ result: 'created', authorizationId: 'a1', last4: '6789' });
    const res = await POST(post({ ...body, clientId: 'someone-else' }) as never);
    expect(res.status).toBe(201);
    expect(storeMock.createBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', ipAddress: '9.9.9.9' }));
    expect(JSON.stringify(await res.json())).not.toContain('123456789');
  });

  it('maps a store rejection to 400 with its code', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.createBankAuthorization.mockResolvedValue({ result: 'rejected', code: 'INVALID_ROUTING', reason: 'bad' });
    const res = await POST(post(body) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_ROUTING' });
  });

  it('revokes only for the signed-in client', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select.mockReturnValue(queryChain([{ id: 'c1' }]));
    storeMock.revokeBankAuthorization.mockResolvedValue({ result: 'revoked' });
    const res = await DELETE(new Request('http://x', { method: 'DELETE', body: JSON.stringify({ authorizationId: 'a1' }) }) as never);
    expect(res.status).toBe(200);
    expect(storeMock.revokeBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', authorizationId: 'a1', by: 'client' }));
  });

  it('returns masked data and the wording on GET', async () => {
    authMock.getSession.mockResolvedValue({ user: { id: 'u1' } });
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'c1' }]))
      .mockReturnValueOnce(queryChain([{ id: 'e1', serviceType: 'credit_restoration' }]))
      .mockReturnValueOnce(queryChain([]));
    storeMock.listMaskedAuthorizations.mockResolvedValue([{ id: 'a1', last4: '6789' }]);
    const json = await (await GET()).json();
    expect(json).toMatchObject({ enabled: true, version: AUTHORIZATION_VERSION, holdDays: 10 });
    expect(json.text).toContain('Top Tier');
    expect(json.authorizations[0].last4).toBe('6789');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/__tests__/api/portal/bank-authorization.test.ts`
Expected: FAIL (route not found).

- [ ] **Step 3: Implement the route**

`src/app/api/portal/bank-authorization/route.ts`:
```ts
import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client';
import { clients, invoices, serviceEngagements } from '@/db/schema';
import { auth } from '@/lib/auth';
import {
  createBankAuthorization,
  listMaskedAuthorizations,
  revokeBankAuthorization,
} from '@/lib/payments/authorization-store';
import { AUTHORIZATION_VERSION, buildAuthorizationText } from '@/lib/payments/authorization-text';
import { getPaymentsConfig } from '@/lib/payments/config';
import { holdExpiresAt } from '@/lib/payments/hold';

async function signedInClientId(): Promise<string | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user?.id) return null;
  const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.userId, session.user.id)).limit(1);
  return client?.id ?? null;
}

function requestMeta(requestHeaders: Headers) {
  const forwarded = requestHeaders.get('x-forwarded-for');
  return { ipAddress: forwarded ? forwarded.split(',')[0].trim() : null, userAgent: requestHeaders.get('user-agent') };
}

const createSchema = z.object({
  engagementId: z.string().min(1),
  routingNumber: z.string().trim(),
  accountNumber: z.string().trim(),
  accountNumberConfirm: z.string().trim(),
  accountType: z.enum(['checking', 'savings']),
  signerName: z.string().trim().min(2).max(120),
  agree: z.literal(true),
  authorizationVersion: z.string().min(1),
}).refine((value) => value.accountNumber === value.accountNumberConfirm, { message: 'Account numbers do not match', path: ['accountNumberConfirm'] });

export async function GET() {
  const clientId = await signedInClientId();
  if (!clientId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const config = await getPaymentsConfig();
  const engagementRows = await db
    .select({ id: serviceEngagements.id, serviceType: serviceEngagements.serviceType })
    .from(serviceEngagements)
    .where(and(eq(serviceEngagements.clientId, clientId), eq(serviceEngagements.status, 'active')));
  const authorizations = await listMaskedAuthorizations(clientId);

  // Upcoming charges are shown only when there is an active authorization to charge.
  const hasActive = authorizations.some((authorization) => authorization.status === 'active');
  const pending = hasActive
    ? await db
        .select({ invoiceNumber: invoices.invoiceNumber, amountCents: invoices.amount, issuedAt: invoices.issuedAt })
        .from(invoices)
        .where(and(eq(invoices.clientId, clientId), inArray(invoices.status, ['pending'])))
    : [];

  return NextResponse.json({
    enabled: config.enabled && config.payeeName.length > 0,
    version: AUTHORIZATION_VERSION,
    text: buildAuthorizationText({ payeeName: config.payeeName || 'the firm', holdDays: config.holdDays }),
    holdDays: config.holdDays,
    engagements: engagementRows,
    authorizations,
    upcoming: pending
      .filter((row) => row.issuedAt)
      .map((row) => ({
        invoiceNumber: row.invoiceNumber,
        amountCents: row.amountCents,
        earliestCollectionDate: holdExpiresAt(row.issuedAt!, config.holdDays).toISOString().slice(0, 10),
      })),
  });
}

export async function POST(request: NextRequest) {
  const clientId = await signedInClientId();
  if (!clientId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Check the form and try again' }, { status: 400 });
  }

  const meta = requestMeta(await headers());
  const outcome = await createBankAuthorization({
    clientId,
    engagementId: parsed.data.engagementId,
    routingNumber: parsed.data.routingNumber,
    accountNumber: parsed.data.accountNumber,
    accountType: parsed.data.accountType,
    signerName: parsed.data.signerName,
    authorizationVersion: parsed.data.authorizationVersion,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    now: new Date(),
  });

  if (outcome.result === 'rejected') return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: 400 });
  return NextResponse.json({ authorization_id: outcome.authorizationId, last4: outcome.last4 }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const clientId = await signedInClientId();
  if (!clientId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = z.object({ authorizationId: z.string().min(1) }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'authorizationId is required' }, { status: 400 });

  const meta = requestMeta(await headers());
  const outcome = await revokeBankAuthorization({
    authorizationId: parsed.data.authorizationId,
    clientId,
    by: 'client',
    reason: 'Revoked by the client in the portal',
    actorUserId: null,
    ipAddress: meta.ipAddress,
    now: new Date(),
  });
  if (outcome.result === 'not_active') return NextResponse.json({ error: 'That authorization is not active' }, { status: 409 });
  return NextResponse.json({ revoked: true });
}
```

- [ ] **Step 4: Implement the page**

`src/app/portal/payment-method/page.tsx` is a client component. It must:
1. `fetch('/api/portal/bank-authorization')` on mount and render: a loading state; an error state; if `enabled` is false, the text "Bank payments are not available yet."; otherwise the saved-account card(s) and the form.
2. Saved account card: "Checking ••••1234" (use the `accountType` capitalised and `last4`), the signed date, a **Revoke** button that sends `DELETE` with `{ authorizationId }` then reloads; show revoked and superseded ones in a muted "History" list with the reason.
3. Form (shown when there is no active authorization, or after the client presses **Replace**): engagement `<select>` (hidden when only one engagement), account type radio, routing number input (`inputMode="numeric"`, `autoComplete="off"`), account number and confirm inputs (`type="password"`, `autoComplete="off"`), the full `text` in a bordered scrollable box, a typed-name signature input, an "I have read and agree" checkbox, and a Submit button disabled until agree is checked and the name has 2+ characters. Submit sends `POST` with `authorizationVersion: version`. On a non-2xx, show `error` from the JSON in an `role="alert"` element. On success clear every field from state and reload.
4. An "Upcoming charges" list from `upcoming`: "Invoice INV-… for $X.XX. Earliest collection date YYYY-MM-DD."
5. Never store the numbers anywhere except component state; clear them after submit. No `localStorage`.
Follow the visual pattern of `src/app/portal/agreement/page.tsx` (Card, Button, Loader2 from lucide-react, the same container classes) and make it usable at 375px (single column, 16px side padding, 44px minimum tap targets).

Add `{ href: '/portal/payment-method', label: 'Payment method' }` to the nav list in `src/app/portal/layout.tsx`, in the same shape as its neighbours (open the file; match the existing item type exactly).

- [ ] **Step 5: Run to verify**

Run: `npx vitest run src/__tests__/api/portal/bank-authorization.test.ts` then `npm run typecheck && npm run lint`
Expected: PASS; clean.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "feat(payments): add portal bank authorization route and payment method page"
```

---

### Task 6: Collection preview and `collectInvoice`

**Files:**
- Create: `src/lib/payments/collect-invoice.ts`
- Test: `src/lib/payments/__tests__/collect-invoice.test.ts`

**Interfaces:**
- Consumes: `decideCollection` and types (Task 1), `getPaymentsConfig`, `achProcessor`, `loadPayableFacts` (`@/lib/billing-facts`), `decideInvoicePayable`, `summarizeInvoice`, `uniqueViolationConstraint`.
- Produces:
```ts
export type CollectRefusal = { result: 'refused'; code: CollectionRefusalCode | 'NOT_FOUND'; reason: string };
export type CollectResult =
  | { result: 'created'; attemptId: string; method: PaymentMethodKind; amountCents: number; status: 'pending'; holdUntil: Date }
  | CollectRefusal;
export type PreviewResult = { result: 'ok'; amountCents: number; holdUntil: Date } | CollectRefusal;
export function previewCollection(input: { invoiceId: string; clientId: string; method: PaymentMethodKind; now: Date }): Promise<PreviewResult>;
export function collectInvoice(input: { invoiceId: string; clientId: string; method: PaymentMethodKind; actorUserId: string; ipAddress: string | null; now: Date }): Promise<CollectResult>;
```

- [ ] **Step 1: Write the failing test**

`src/lib/payments/__tests__/collect-invoice.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), transaction: vi.fn() }));
const factsMock = vi.hoisted(() => ({ loadPayableFacts: vi.fn() }));
const readinessMock = vi.hoisted(() => ({ decideInvoicePayable: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-facts', () => factsMock);
vi.mock('@/lib/billing-readiness', () => readinessMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/payments/ach-processor', () => ({ achProcessor: { configured: false } }));

import { collectInvoice, previewCollection } from '@/lib/payments/collect-invoice';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const invoice = {
  id: 'inv-1', clientId: 'c1', serviceEngagementId: 'e1', status: 'pending', amount: 25000,
  issuedAt: new Date('2027-03-01T12:00:00.000Z'), invoiceNumber: 'INV-2703-AAAA',
};
const input = { invoiceId: 'inv-1', clientId: 'c1', method: 'demand_draft' as const, actorUserId: 'u1', ipAddress: '1.2.3.4', now: NOW };

/** Selects answer in order: invoice (lock), entries, attempts, authorization. */
function txWith(opts: { invoiceRow?: unknown; entries?: unknown[]; attempts?: unknown[]; authorization?: unknown[]; insertError?: unknown }) {
  const inserts: Array<Record<string, unknown>> = [];
  const select = vi.fn();
  select
    .mockReturnValueOnce(queryChain(opts.invoiceRow === undefined ? [invoice] : [opts.invoiceRow].filter(Boolean)))
    .mockReturnValueOnce(queryChain(opts.entries ?? []))
    .mockReturnValueOnce(queryChain(opts.attempts ?? []))
    .mockReturnValueOnce(queryChain(opts.authorization ?? [{ id: 'auth-1', engagementId: 'e1', status: 'active' }]));
  const tx = {
    select,
    insert: vi.fn(() => {
      const chain = queryChain(undefined);
      chain.values.mockImplementation((values: Record<string, unknown>) => {
        inserts.push(values);
        if (opts.insertError && 'method' in values) throw opts.insertError;
        return chain;
      });
      return chain;
    }),
  };
  dbMock.transaction.mockImplementation(async (work: (t: typeof tx) => unknown) => work(tx));
  return { inserts };
}

describe('collectInvoice', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    dbMock.select.mockReturnValue(queryChain([invoice]));
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagement: { salesChannel: 'online' } } });
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: true });
  });

  it('returns NOT_FOUND for an invoice that is not this client\'s', async () => {
    dbMock.select.mockReturnValue(queryChain([]));
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'NOT_FOUND' });
  });

  it('creates a pending attempt for the exact balance and audits it without bank numbers', async () => {
    const { inserts } = txWith({});
    const out = await collectInvoice(input);
    expect(out).toMatchObject({ result: 'created', method: 'demand_draft', amountCents: 25000, status: 'pending' });
    const attempt = inserts.find((row) => 'method' in row)!;
    expect(attempt).toMatchObject({ invoiceId: 'inv-1', clientId: 'c1', authorizationId: 'auth-1', status: 'pending', attemptNumber: 1, initiatedById: 'u1' });
    expect(inserts.some((row) => row.action === 'payment_attempt_created')).toBe(true);
  });

  it('refuses and writes an audit row when a guard fails', async () => {
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: false, blockers: [{ kind: 'no_services_rendered' }] });
    const { inserts } = txWith({});
    const out = await collectInvoice(input);
    expect(out).toMatchObject({ result: 'refused', code: 'INVOICE_NOT_PAYABLE' });
    expect(inserts.find((row) => 'method' in row)).toBeUndefined();
    expect(inserts.find((row) => row.action === 'payment_collection_refused')).toBeDefined();
  });

  it('refuses ACH while no processor is connected', async () => {
    txWith({});
    expect(await collectInvoice({ ...input, method: 'ach' })).toMatchObject({ result: 'refused', code: 'ACH_NOT_AVAILABLE' });
  });

  it('turns a double-click unique violation into ATTEMPT_IN_FLIGHT', async () => {
    txWith({ insertError: { code: '23505', constraint: 'payment_attempts_one_in_flight' } });
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'ATTEMPT_IN_FLIGHT' });
  });

  it('refuses a draft for a telemarketing engagement', async () => {
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagement: { salesChannel: 'telemarketing' } } });
    txWith({});
    expect(await collectInvoice(input)).toMatchObject({ result: 'refused', code: 'DRAFT_BLOCKED_TELEMARKETING' });
  });
});

describe('previewCollection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    factsMock.loadPayableFacts.mockResolvedValue({ facts: { engagement: { salesChannel: 'online' } } });
    readinessMock.decideInvoicePayable.mockReturnValue({ payable: true });
  });

  it('reports the same decision without writing anything', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([invoice]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([]))
      .mockReturnValueOnce(queryChain([{ id: 'auth-1', engagementId: 'e1', status: 'active' }]));
    const out = await previewCollection({ invoiceId: 'inv-1', clientId: 'c1', method: 'demand_draft', now: NOW });
    expect(out).toMatchObject({ result: 'ok', amountCents: 25000 });
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/payments/__tests__/collect-invoice.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement**

`src/lib/payments/collect-invoice.ts`:
```ts
import { randomUUID } from 'crypto';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, invoicePayments, invoices, paymentAttempts, paymentAuditLog } from '@/db/schema';
import { loadPayableFacts } from '@/lib/billing-facts';
import { decideInvoicePayable, type PayableDecision, type SalesChannel } from '@/lib/billing-readiness';
import { summarizeInvoice, type InvoiceStatus } from '@/lib/invoice-ledger';
import { achProcessor } from '@/lib/payments/ach-processor';
import { getPaymentsConfig, type PaymentsConfig } from '@/lib/payments/config';
import { decideCollection, type CollectionDecision, type CollectionRefusalCode, type PaymentMethodKind } from '@/lib/payments/decide-collection';
import { uniqueViolationConstraint } from '@/lib/unique-violation';

type Executor = Pick<typeof db, 'select'>;

export type CollectRefusal = { result: 'refused'; code: CollectionRefusalCode | 'NOT_FOUND'; reason: string };
export type CollectResult =
  | { result: 'created'; attemptId: string; method: PaymentMethodKind; amountCents: number; status: 'pending'; holdUntil: Date }
  | CollectRefusal;
export type PreviewResult = { result: 'ok'; amountCents: number; holdUntil: Date } | CollectRefusal;

type InvoiceRow = {
  id: string;
  clientId: string;
  serviceEngagementId: string | null;
  status: string | null;
  amount: number;
  issuedAt: Date | null;
  invoiceNumber: string;
};

const NOT_FOUND: CollectRefusal = { result: 'refused', code: 'NOT_FOUND', reason: 'Invoice not found' };

async function loadFacts(invoice: InvoiceRow, now: Date): Promise<{ payable: PayableDecision; salesChannel: SalesChannel | null }> {
  let payable: PayableDecision = { payable: false, blockers: [{ kind: 'no_services_rendered' }] };
  let salesChannel: SalesChannel | null = null;
  if (invoice.serviceEngagementId) {
    const loaded = await loadPayableFacts(invoice.serviceEngagementId, now, invoice.id);
    if (loaded) {
      payable = decideInvoicePayable(loaded.facts);
      salesChannel = loaded.facts.engagement.salesChannel;
    }
  }
  return { payable, salesChannel };
}

/** Reads everything decideCollection needs, from `executor` (the live db, or a transaction holding the invoice lock). */
async function evaluate(
  executor: Executor,
  args: { invoice: InvoiceRow; method: PaymentMethodKind; now: Date; config: PaymentsConfig; payable: PayableDecision; salesChannel: SalesChannel | null },
): Promise<{ decision: CollectionDecision; authorizationId: string | null }> {
  const { invoice } = args;
  const entries = await executor
    .select({ kind: invoicePayments.kind, amountCents: invoicePayments.amountCents, receivedAt: invoicePayments.receivedAt })
    .from(invoicePayments)
    .where(eq(invoicePayments.invoiceId, invoice.id));
  const attempts = await executor
    .select({
      status: paymentAttempts.status,
      returnCode: paymentAttempts.returnCode,
      initiatedAt: paymentAttempts.initiatedAt,
      returnedAt: paymentAttempts.returnedAt,
      authorizationId: paymentAttempts.authorizationId, // Task 1 fix round: never-retry is scoped to its authorization
    })
    .from(paymentAttempts)
    .where(eq(paymentAttempts.invoiceId, invoice.id))
    .orderBy(asc(paymentAttempts.initiatedAt));
  const [authorization] = invoice.serviceEngagementId
    ? await executor
        .select({ id: bankAuthorizations.id, engagementId: bankAuthorizations.serviceEngagementId, status: bankAuthorizations.status })
        .from(bankAuthorizations)
        .where(and(
          eq(bankAuthorizations.clientId, invoice.clientId),
          eq(bankAuthorizations.serviceEngagementId, invoice.serviceEngagementId),
          eq(bankAuthorizations.status, 'active'),
        ))
        .limit(1)
    : [];

  const status = (invoice.status ?? 'draft') as InvoiceStatus;
  const summary = summarizeInvoice({ amountCents: invoice.amount, status }, entries);

  const decision = decideCollection({
    now: args.now,
    method: args.method,
    paymentsEnabled: args.config.enabled && args.config.payeeName.length > 0,
    achAvailable: achProcessor.configured,
    holdDays: args.config.holdDays,
    invoice: { status, issuedAt: invoice.issuedAt, engagementId: invoice.serviceEngagementId },
    balanceCents: summary.balanceCents,
    payable: args.payable,
    salesChannel: args.salesChannel,
    authorization: authorization ?? null,
    attempts,
  });
  return { decision, authorizationId: authorization?.id ?? null };
}

const invoiceColumns = {
  id: invoices.id,
  clientId: invoices.clientId,
  serviceEngagementId: invoices.serviceEngagementId,
  status: invoices.status,
  amount: invoices.amount,
  issuedAt: invoices.issuedAt,
  invoiceNumber: invoices.invoiceNumber,
};

/** The same decision as collectInvoice, with no writes. The staff panel uses it to disable Collect and say why. */
export async function previewCollection(input: { invoiceId: string; clientId: string; method: PaymentMethodKind; now: Date }): Promise<PreviewResult> {
  const [invoice] = await db
    .select(invoiceColumns)
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.clientId, input.clientId)))
    .limit(1);
  if (!invoice) return NOT_FOUND;

  const config = await getPaymentsConfig();
  const facts = await loadFacts(invoice, input.now);
  const { decision } = await evaluate(db, { invoice, method: input.method, now: input.now, config, ...facts });
  if (!decision.ok) return { result: 'refused', code: decision.code, reason: decision.reason };
  return { result: 'ok', amountCents: decision.amountCents, holdUntil: decision.holdUntil };
}

export async function collectInvoice(input: {
  invoiceId: string;
  clientId: string;
  method: PaymentMethodKind;
  actorUserId: string;
  ipAddress: string | null;
  now: Date;
}): Promise<CollectResult> {
  const [found] = await db
    .select(invoiceColumns)
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.clientId, input.clientId)))
    .limit(1);
  if (!found) return NOT_FOUND;

  const config = await getPaymentsConfig();
  const facts = await loadFacts(found, input.now);

  try {
    return await db.transaction(async (tx): Promise<CollectResult> => {
      // Lock the invoice so two clicks serialise; the partial unique index is the backstop if they do not.
      const [locked] = await tx.select(invoiceColumns).from(invoices).where(eq(invoices.id, found.id)).limit(1).for('update');
      if (!locked) return NOT_FOUND;

      const { decision, authorizationId } = await evaluate(tx, { invoice: locked, method: input.method, now: input.now, config, ...facts });

      if (!decision.ok || !authorizationId) {
        const code = decision.ok ? 'NO_AUTHORIZATION' : decision.code;
        const reason = decision.ok ? 'The client has no active bank authorization for this engagement' : decision.reason;
        await tx.insert(paymentAuditLog).values({
          id: randomUUID(),
          clientId: locked.clientId,
          invoiceId: locked.id,
          action: 'payment_collection_refused',
          details: JSON.stringify({ code, method: input.method }),
          performedById: input.actorUserId,
          ipAddress: input.ipAddress,
          createdAt: input.now,
        });
        return { result: 'refused', code, reason };
      }

      if (input.method === 'ach' && !achProcessor.configured) {
        throw new Error('ACH submission is implemented in Phase 2b');
      }

      const attemptId = randomUUID();
      await tx.insert(paymentAttempts).values({
        id: attemptId,
        invoiceId: locked.id,
        clientId: locked.clientId,
        authorizationId,
        method: input.method,
        amountCents: decision.amountCents,
        status: 'pending',
        attemptNumber: decision.attemptNumber,
        noticeSentAt: decision.noticeSentAt,
        holdUntil: decision.holdUntil,
        initiatedById: input.actorUserId,
        initiatedAt: input.now,
        createdAt: input.now,
        updatedAt: input.now,
      });
      await tx.insert(paymentAuditLog).values({
        id: randomUUID(),
        clientId: locked.clientId,
        invoiceId: locked.id,
        action: 'payment_attempt_created',
        details: JSON.stringify({ attempt_id: attemptId, method: input.method, amount_cents: decision.amountCents, attempt_number: decision.attemptNumber, authorization_id: authorizationId }),
        performedById: input.actorUserId,
        ipAddress: input.ipAddress,
        createdAt: input.now,
      });

      return { result: 'created', attemptId, method: input.method, amountCents: decision.amountCents, status: 'pending', holdUntil: decision.holdUntil };
    });
  } catch (error) {
    if (uniqueViolationConstraint(error) === 'payment_attempts_one_in_flight') {
      return { result: 'refused', code: 'ATTEMPT_IN_FLIGHT', reason: 'Another collection attempt for this invoice is still in progress' };
    }
    throw error;
  }
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/lib/payments/__tests__/collect-invoice.test.ts` then `npm run typecheck`
Expected: PASS; clean. If the `select(...).from(...).limit(1).for('update')` type does not accept `.for` on the transaction's builder, mirror exactly how `applyLedgerCommand` locks (`billing-store.ts` around line 240).

- [ ] **Step 5: Commit**

```bash
git add src/lib/payments
git commit -m "feat(payments): add collectInvoice with every guard and a double-click backstop"
```

---

### Task 7: Attempt outcomes (deposited, settled, returned, cancelled)

**Files:**
- Create: `src/lib/payments/attempt-outcomes.ts`
- Test: `src/lib/payments/__tests__/attempt-outcomes.test.ts`

**Interfaces:**
- Consumes: `applyLedgerCommand` (`@/lib/billing-store`), `classifyReturn`/`RETURN_REASONS`, `revokeBankAuthorization`, `getPaymentsConfig`, `holdExpiresAt`, `notifyPaymentSettled`, `notifyPaymentReturned`.
- Produces:
```ts
type Actor = { actorUserId: string; ipAddress: string | null; now: Date };
export type OutcomeResult = { result: 'ok' } | { result: 'rejected'; code: 'NOT_FOUND' | 'WRONG_STATE' | 'LEDGER_REJECTED' | 'RETURN_CODE_REQUIRED'; reason: string };
export function markDeposited(input: { attemptId: string; clientId: string } & Actor): Promise<OutcomeResult>;
export function markSettled(input: { attemptId: string; clientId: string; receivedAt: Date } & Actor): Promise<OutcomeResult>;
export function markReturned(input: { attemptId: string; clientId: string; returnCode: string } & Actor): Promise<OutcomeResult>;
export function cancelPending(input: { attemptId: string; clientId: string; reason: string } & Actor): Promise<OutcomeResult>;
```

Behaviour:
- `markDeposited`: `pending` to `submitted` (conditional update on status), sets `submittedAt`, audit `payment_attempt_submitted`.
- `markSettled`: attempt must be `submitted`. If an `invoice_payments` row with `reference = 'attempt:<id>'` already exists, skip the ledger (idempotent recovery). Otherwise call `applyLedgerCommand({ invoiceId, command: { type: 'record_payment', method: attempt.method === 'ach' ? 'bank_ach' : 'check', amountCents, receivedAt, reference: 'attempt:<id>', notes: null }, actorUserId, ipAddress, now })`; a rejected result returns `LEDGER_REJECTED` with the ledger's reason and leaves the attempt `submitted`. Then conditional update `submitted` to `settled` with `settledAt`, `ledgerEntryId`. Audit `payment_attempt_settled`. Send `notifyPaymentSettled`.
- `markReturned`: attempt must be `submitted`; `returnCode` must be non-empty. Conditional update to `returned` with `returnedAt`, `returnCode`. Audit `payment_attempt_returned` with the code. If `classifyReturn(code).retryable` is false, call `revokeBankAuthorization({ by: 'system', reason: 'Return: <label or code>' })` for the attempt's authorization. Send `notifyPaymentReturned` with the reason label (from `RETURN_REASONS`, else the code) and `earliestRetryDate` = `holdExpiresAt(now, holdDays)` ISO date when retryable, else null.
- `cancelPending`: `pending` to `failed` with `failedReason`; audit `payment_attempt_cancelled`. A `failed` attempt does not count toward the retry limit.
- Every function loads the attempt with `and(eq(id), eq(clientId))`; none returns `NOT_FOUND` details beyond that. A wrong source state returns `WRONG_STATE`.

- [ ] **Step 1: Write the failing tests**

`src/lib/payments/__tests__/attempt-outcomes.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn() }));
const storeMock = vi.hoisted(() => ({ applyLedgerCommand: vi.fn() }));
const authMock = vi.hoisted(() => ({ revokeBankAuthorization: vi.fn() }));
const noticeMock = vi.hoisted(() => ({ notifyPaymentSettled: vi.fn(), notifyPaymentReturned: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/billing-store', () => storeMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/notices', () => noticeMock);
vi.mock('@/lib/payments/config', () => configMock);

import { cancelPending, markDeposited, markReturned, markSettled } from '@/lib/payments/attempt-outcomes';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const actor = { actorUserId: 'u1', ipAddress: '1.2.3.4', now: NOW };
const attemptRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'att-1', invoiceId: 'inv-1', clientId: 'c1', authorizationId: 'auth-1', method: 'demand_draft',
  amountCents: 25000, status: 'submitted', invoiceNumber: 'INV-2703-AAAA', ...overrides,
});

function setup(opts: { attempt?: unknown; existingLedger?: unknown[]; updateRows?: unknown[] }) {
  const sets: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  dbMock.select.mockReset(); // drop any queued rows a previous setup() in the same test left unread
  dbMock.select
    .mockReturnValueOnce(queryChain(opts.attempt === undefined ? [attemptRow()] : [opts.attempt].filter(Boolean)))
    .mockReturnValueOnce(queryChain(opts.existingLedger ?? []));
  dbMock.update.mockImplementation(() => {
    const chain = queryChain(opts.updateRows ?? [{ id: 'att-1' }]);
    chain.set.mockImplementation((values: Record<string, unknown>) => { sets.push(values); return chain; });
    return chain;
  });
  dbMock.insert.mockImplementation(() => {
    const chain = queryChain(undefined);
    chain.values.mockImplementation((values: Record<string, unknown>) => { inserts.push(values); return chain; });
    return chain;
  });
  return { sets, inserts };
}

describe('attempt outcomes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('marks a pending draft deposited', async () => {
    const { sets, inserts } = setup({ attempt: attemptRow({ status: 'pending' }) });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'submitted', submittedAt: NOW });
    expect(inserts.some((row) => row.action === 'payment_attempt_submitted')).toBe(true);
  });

  it('refuses to deposit an attempt that is not pending', async () => {
    setup({ attempt: attemptRow({ status: 'settled' }) });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'c1', ...actor })).toMatchObject({ result: 'rejected', code: 'WRONG_STATE' });
  });

  it('settles through the ledger, then marks the attempt settled and tells the client', async () => {
    const { sets } = setup({});
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    const out = await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
    expect(out).toEqual({ result: 'ok' });
    expect(storeMock.applyLedgerCommand).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: 'inv-1',
      command: expect.objectContaining({ type: 'record_payment', method: 'check', amountCents: 25000, reference: 'attempt:att-1' }),
    }));
    expect(sets[0]).toMatchObject({ status: 'settled', ledgerEntryId: 'led-1' });
    expect(noticeMock.notifyPaymentSettled).toHaveBeenCalled();
  });

  it('uses the bank_ach ledger method for ACH', async () => {
    setup({ attempt: attemptRow({ method: 'ach' }) });
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'applied', summary: {}, entryId: 'led-1' });
    await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor });
    expect(storeMock.applyLedgerCommand.mock.calls[0][0].command.method).toBe('bank_ach');
  });

  it('leaves the attempt submitted when the ledger rejects the payment', async () => {
    const { sets } = setup({});
    storeMock.applyLedgerCommand.mockResolvedValue({ result: 'rejected', decision: { ok: false, code: 'INVOICE_NOT_PAYABLE', reason: 'blocked' } });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toMatchObject({ result: 'rejected', code: 'LEDGER_REJECTED' });
    expect(sets).toHaveLength(0);
  });

  it('finishes a settle whose ledger entry already exists without paying twice', async () => {
    const { sets } = setup({ existingLedger: [{ id: 'led-9' }] });
    expect(await markSettled({ attemptId: 'att-1', clientId: 'c1', receivedAt: NOW, ...actor })).toEqual({ result: 'ok' });
    expect(storeMock.applyLedgerCommand).not.toHaveBeenCalled();
    expect(sets[0]).toMatchObject({ status: 'settled', ledgerEntryId: 'led-9' });
  });

  it('records a retryable return with a retry date and keeps the authorization', async () => {
    const { sets } = setup({});
    expect(await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'DRAFT_NSF', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'returned', returnCode: 'DRAFT_NSF' });
    expect(authMock.revokeBankAuthorization).not.toHaveBeenCalled();
    expect(noticeMock.notifyPaymentReturned).toHaveBeenCalledWith('c1', 'inv-1', 'INV-2703-AAAA', 25000, 'Insufficient funds', '2027-03-30');
  });

  it('revokes the authorization after an unauthorized return and sends no retry date', async () => {
    setup({});
    await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'R10', ...actor });
    expect(authMock.revokeBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ authorizationId: 'auth-1', clientId: 'c1', by: 'system' }));
    expect(noticeMock.notifyPaymentReturned.mock.calls[0][5]).toBeNull();
  });

  it('treats an unknown return code as never retry', async () => {
    setup({});
    await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: 'ZZZ', ...actor });
    expect(authMock.revokeBankAuthorization).toHaveBeenCalled();
  });

  it('requires a return code', async () => {
    setup({});
    expect(await markReturned({ attemptId: 'att-1', clientId: 'c1', returnCode: ' ', ...actor })).toMatchObject({ code: 'RETURN_CODE_REQUIRED' });
  });

  it('cancels only a pending attempt', async () => {
    const { sets } = setup({ attempt: attemptRow({ status: 'pending' }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'Not deposited', ...actor })).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ status: 'failed', failedReason: 'Not deposited' });
    setup({ attempt: attemptRow({ status: 'submitted' }) });
    expect(await cancelPending({ attemptId: 'att-1', clientId: 'c1', reason: 'x', ...actor })).toMatchObject({ code: 'WRONG_STATE' });
  });

  it('returns NOT_FOUND for another client\'s attempt', async () => {
    setup({ attempt: null });
    expect(await markDeposited({ attemptId: 'att-1', clientId: 'someone-else', ...actor })).toMatchObject({ code: 'NOT_FOUND' });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/payments/__tests__/attempt-outcomes.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement**

`src/lib/payments/attempt-outcomes.ts`:
```ts
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { invoicePayments, invoices, paymentAttempts, paymentAuditLog } from '@/db/schema';
import { applyLedgerCommand } from '@/lib/billing-store';
import { revokeBankAuthorization } from '@/lib/payments/authorization-store';
import { getPaymentsConfig } from '@/lib/payments/config';
import { holdExpiresAt } from '@/lib/payments/hold';
import { notifyPaymentReturned, notifyPaymentSettled } from '@/lib/payments/notices';
import { classifyReturn, RETURN_REASONS } from '@/lib/payments/return-reasons';

type Actor = { actorUserId: string; ipAddress: string | null; now: Date };

export type OutcomeResult =
  | { result: 'ok' }
  | { result: 'rejected'; code: 'NOT_FOUND' | 'WRONG_STATE' | 'LEDGER_REJECTED' | 'RETURN_CODE_REQUIRED'; reason: string };

const notFound: OutcomeResult = { result: 'rejected', code: 'NOT_FOUND', reason: 'Attempt not found' };
const wrongState = (needed: string): OutcomeResult => ({ result: 'rejected', code: 'WRONG_STATE', reason: `This attempt must be ${needed} first` });

async function loadAttempt(attemptId: string, clientId: string) {
  const [attempt] = await db
    .select({
      id: paymentAttempts.id,
      invoiceId: paymentAttempts.invoiceId,
      clientId: paymentAttempts.clientId,
      authorizationId: paymentAttempts.authorizationId,
      method: paymentAttempts.method,
      amountCents: paymentAttempts.amountCents,
      status: paymentAttempts.status,
      invoiceNumber: invoices.invoiceNumber,
    })
    .from(paymentAttempts)
    .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
    .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.clientId, clientId)))
    .limit(1);
  return attempt ?? null;
}

type Attempt = NonNullable<Awaited<ReturnType<typeof loadAttempt>>>;

function audit(attempt: Attempt, action: string, details: Record<string, unknown>, actor: Actor) {
  return db.insert(paymentAuditLog).values({
    id: randomUUID(),
    clientId: attempt.clientId,
    invoiceId: attempt.invoiceId,
    action,
    details: JSON.stringify({ attempt_id: attempt.id, ...details }),
    performedById: actor.actorUserId,
    ipAddress: actor.ipAddress,
    createdAt: actor.now,
  });
}

/** Moves one attempt between states only if it is still in `from`, so two clicks cannot both win. */
async function transition(attempt: Attempt, from: 'pending' | 'submitted', values: Record<string, unknown>, now: Date): Promise<boolean> {
  const rows = await db
    .update(paymentAttempts)
    .set({ ...values, updatedAt: now })
    .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, from)))
    .returning({ id: paymentAttempts.id });
  return rows.length === 1;
}

export async function markDeposited(input: { attemptId: string; clientId: string } & Actor): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'pending') return wrongState('pending');
  if (!(await transition(attempt, 'pending', { status: 'submitted', submittedAt: input.now }, input.now))) return wrongState('pending');
  await audit(attempt, 'payment_attempt_submitted', {}, input);
  return { result: 'ok' };
}

export async function markSettled(input: { attemptId: string; clientId: string; receivedAt: Date } & Actor): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'submitted') return wrongState('deposited');

  const reference = `attempt:${attempt.id}`;
  const [existing] = await db
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .where(and(eq(invoicePayments.invoiceId, attempt.invoiceId), eq(invoicePayments.reference, reference)))
    .limit(1);

  let ledgerEntryId: string | null = existing?.id ?? null;
  if (!existing) {
    // The ledger re-checks that the invoice is payable and that the amount fits the balance.
    const applied = await applyLedgerCommand({
      invoiceId: attempt.invoiceId,
      command: {
        type: 'record_payment',
        method: attempt.method === 'ach' ? 'bank_ach' : 'check',
        amountCents: attempt.amountCents,
        receivedAt: input.receivedAt,
        reference,
        notes: null,
      },
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      now: input.now,
    });
    if (applied.result === 'not_found') return notFound;
    if (applied.result === 'rejected') return { result: 'rejected', code: 'LEDGER_REJECTED', reason: applied.decision.reason };
    ledgerEntryId = applied.entryId;
  }

  if (await transition(attempt, 'submitted', { status: 'settled', settledAt: input.now, ledgerEntryId }, input.now)) {
    await audit(attempt, 'payment_attempt_settled', { ledger_entry_id: ledgerEntryId }, input);
    await notifyPaymentSettled(attempt.clientId, attempt.invoiceId, attempt.invoiceNumber, attempt.amountCents);
  }
  return { result: 'ok' };
}

export async function markReturned(input: { attemptId: string; clientId: string; returnCode: string } & Actor): Promise<OutcomeResult> {
  const code = input.returnCode.trim();
  if (!code) return { result: 'rejected', code: 'RETURN_CODE_REQUIRED', reason: 'Choose a return reason' };

  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'submitted') return wrongState('deposited');

  if (!(await transition(attempt, 'submitted', { status: 'returned', returnedAt: input.now, returnCode: code }, input.now))) {
    return wrongState('deposited');
  }
  await audit(attempt, 'payment_attempt_returned', { return_code: code }, input);

  const classification = classifyReturn(code);
  const label = RETURN_REASONS.find((reason) => reason.code === code)?.label ?? code;
  if (!classification.retryable) {
    await revokeBankAuthorization({
      authorizationId: attempt.authorizationId,
      clientId: attempt.clientId,
      by: 'system',
      reason: `Payment returned: ${label}`,
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      now: input.now,
    });
  }

  const config = await getPaymentsConfig();
  const earliestRetry = classification.retryable ? holdExpiresAt(input.now, config.holdDays).toISOString().slice(0, 10) : null;
  await notifyPaymentReturned(attempt.clientId, attempt.invoiceId, attempt.invoiceNumber, attempt.amountCents, label, earliestRetry);
  return { result: 'ok' };
}

/** A draft staff decided not to deposit. A failed attempt never reached the bank and does not count toward the retry limit. */
export async function cancelPending(input: { attemptId: string; clientId: string; reason: string } & Actor): Promise<OutcomeResult> {
  const attempt = await loadAttempt(input.attemptId, input.clientId);
  if (!attempt) return notFound;
  if (attempt.status !== 'pending') return wrongState('pending');
  if (!(await transition(attempt, 'pending', { status: 'failed', failedReason: input.reason }, input.now))) return wrongState('pending');
  await audit(attempt, 'payment_attempt_cancelled', { reason: input.reason }, input);
  return { result: 'ok' };
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/lib/payments/__tests__/attempt-outcomes.test.ts` then `npm run typecheck`
Expected: PASS; clean. The test's select mock order is attempt-then-existing-ledger; `markReturned`/`cancelPending` only consume the first select, which is fine because later mocked selects are never read.

- [ ] **Step 5: Commit**

```bash
git add src/lib/payments
git commit -m "feat(payments): record deposits, settlements, returns and cancellations"
```

---

### Task 8: Demand-draft print file (reveal window, render, route)

**Files:**
- Create: `src/lib/payments/draft-render.ts`, `src/lib/payments/draft-print.ts`, `src/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/draft/route.ts`
- Test: `src/lib/payments/__tests__/draft-render.test.ts`, `draft-print.test.ts`, `src/__tests__/api/workspace/payments-draft.test.ts`

**Interfaces:**
- Consumes: `decrypt` (`@/lib/encryption`), `getPaymentsConfig`, `amountInWords`.
- Produces:
```ts
export const REVEAL_WINDOW_MS = 15 * 60 * 1000;
export type DraftPrintData = {
  payeeName: string; signerName: string; routingNumber: string; accountNumber: string;
  amountCents: number; invoiceNumber: string; attemptId: string; printedBy: string; printedAt: Date;
};
export function renderDraftHtml(data: DraftPrintData): string;
export type RevealResult = { result: 'ok' } | { result: 'refused'; code: 'NOT_FOUND' | 'WRONG_STATE' | 'AUTHORIZATION_NOT_ACTIVE' | 'PAYEE_NOT_CONFIGURED'; reason: string };
export function openDraftReveal(input: { attemptId: string; clientId: string; actorUserId: string; ipAddress: string | null; now: Date }): Promise<RevealResult>;
export type PrintResult = { result: 'ok'; data: DraftPrintData } | { result: 'refused'; code: 'NOT_FOUND' | 'WRONG_STATE' | 'REVEAL_NOT_OPEN' | 'AUTHORIZATION_NOT_ACTIVE' | 'PAYEE_NOT_CONFIGURED'; reason: string };
export function loadDraftPrintData(input: { attemptId: string; clientId: string; actorUserId: string; actorEmail: string; ipAddress: string | null; now: Date }): Promise<PrintResult>;
```

Rules: only a `demand_draft` attempt in `pending` or `submitted`; the authorization must still be `active`; a payee name must be configured; `openDraftReveal` sets `revealOpenedAt = now` and writes audit `bank_details_reveal_opened`; `loadDraftPrintData` requires `revealOpenedAt` within `REVEAL_WINDOW_MS` of `now`, decrypts the account number, writes audit `draft_print_file_viewed`, and never writes the number anywhere.

- [ ] **Step 1: Write the failing tests**

`src/lib/payments/__tests__/draft-render.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { renderDraftHtml } from '@/lib/payments/draft-render';

const data = {
  payeeName: 'Top Tier Financial Solutions', signerName: 'Pat <b>Client</b>', routingNumber: '021000021',
  accountNumber: '123456789', amountCents: 12345, invoiceNumber: 'INV-2703-AAAA', attemptId: 'att-12345678',
  printedBy: 'admin@example.com', printedAt: new Date('2027-03-20T12:00:00.000Z'),
};

describe('renderDraftHtml', () => {
  const html = renderDraftHtml(data);
  it('carries the legal legend, the amount in numbers and words, and the invoice memo', () => {
    expect(html).toContain('Authorized by your depositor');
    expect(html).toContain('$123.45');
    expect(html).toContain('One hundred twenty-three and 45/100 dollars');
    expect(html).toContain('INV-2703-AAAA');
  });
  it('prints the MICR line with routing and account numbers', () => {
    expect(html).toContain('021000021');
    expect(html).toContain('123456789');
  });
  it('escapes untrusted text and is watermarked with who printed it', () => {
    expect(html).not.toContain('<b>Client</b>');
    expect(html).toContain('Pat &lt;b&gt;Client&lt;/b&gt;');
    expect(html).toContain('admin@example.com');
  });
  it('is not indexable', () => {
    expect(html).toContain('noindex');
  });
});
```

`src/lib/payments/__tests__/draft-print.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn(), update: vi.fn(), insert: vi.fn() }));
const encMock = vi.hoisted(() => ({ decrypt: vi.fn(() => '123456789') }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/encryption', () => encMock);
vi.mock('@/lib/payments/config', () => configMock);

import { loadDraftPrintData, openDraftReveal, REVEAL_WINDOW_MS } from '@/lib/payments/draft-print';

const NOW = new Date('2027-03-20T12:00:00.000Z');
const base = { attemptId: 'att-1', clientId: 'c1', actorUserId: 'u1', ipAddress: null, now: NOW };
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'att-1', method: 'demand_draft', status: 'pending', amountCents: 25000, revealOpenedAt: NOW,
  invoiceNumber: 'INV-1', authStatus: 'active', routingNumber: '021000021', accountNumberEncrypted: 'enc', signerName: 'Pat Client',
  ...overrides,
});

function setup(attempt: unknown) {
  const inserts: Array<Record<string, unknown>> = [];
  const sets: Array<Record<string, unknown>> = [];
  dbMock.select.mockReturnValueOnce(queryChain(attempt ? [attempt] : []));
  dbMock.update.mockImplementation(() => {
    const chain = queryChain([{ id: 'att-1' }]);
    chain.set.mockImplementation((v: Record<string, unknown>) => { sets.push(v); return chain; });
    return chain;
  });
  dbMock.insert.mockImplementation(() => {
    const chain = queryChain(undefined);
    chain.values.mockImplementation((v: Record<string, unknown>) => { inserts.push(v); return chain; });
    return chain;
  });
  return { inserts, sets };
}

describe('draft print', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    encMock.decrypt.mockReturnValue('123456789');
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
  });

  it('opens a reveal window and audits it', async () => {
    const { sets, inserts } = setup(row({ revealOpenedAt: null }));
    expect(await openDraftReveal(base)).toEqual({ result: 'ok' });
    expect(sets[0]).toMatchObject({ revealOpenedAt: NOW });
    expect(inserts.some((r) => r.action === 'bank_details_reveal_opened')).toBe(true);
  });

  it('refuses ACH attempts, closed attempts, a revoked authorization and a missing payee', async () => {
    setup(row({ method: 'ach' }));
    expect(await openDraftReveal(base)).toMatchObject({ code: 'WRONG_STATE' });
    setup(row({ status: 'settled' }));
    expect(await openDraftReveal(base)).toMatchObject({ code: 'WRONG_STATE' });
    setup(row({ authStatus: 'revoked' }));
    expect(await openDraftReveal(base)).toMatchObject({ code: 'AUTHORIZATION_NOT_ACTIVE' });
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: '' });
    setup(row());
    expect(await openDraftReveal(base)).toMatchObject({ code: 'PAYEE_NOT_CONFIGURED' });
  });

  it('serves the print data inside the window and audits the view without the number', async () => {
    const { inserts } = setup(row());
    const out = await loadDraftPrintData({ ...base, actorEmail: 'admin@example.com' });
    expect(out).toMatchObject({ result: 'ok', data: { accountNumber: '123456789', routingNumber: '021000021', printedBy: 'admin@example.com' } });
    const audit = inserts.find((r) => r.action === 'draft_print_file_viewed')!;
    expect(String(audit.details)).not.toContain('123456789');
  });

  it('refuses when the reveal was never opened or has expired', async () => {
    setup(row({ revealOpenedAt: null }));
    expect(await loadDraftPrintData({ ...base, actorEmail: 'a@b.c' })).toMatchObject({ code: 'REVEAL_NOT_OPEN' });
    setup(row({ revealOpenedAt: new Date(NOW.getTime() - REVEAL_WINDOW_MS - 1) }));
    expect(await loadDraftPrintData({ ...base, actorEmail: 'a@b.c' })).toMatchObject({ code: 'REVEAL_NOT_OPEN' });
    expect(encMock.decrypt).not.toHaveBeenCalled();
  });
});
```

`src/__tests__/api/workspace/payments-draft.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMock = vi.hoisted(() => ({ requireCapability: vi.fn() }));
const printMock = vi.hoisted(() => ({ openDraftReveal: vi.fn(), loadDraftPrintData: vi.fn() }));
vi.mock('@/lib/admin-session', () => sessionMock);
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: (res: Response) => res }));
vi.mock('@/lib/payments/draft-print', () => printMock);

import { GET, POST } from '@/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/draft/route';

const ctx = { params: Promise.resolve({ id: 'c1', attemptId: 'att-1' }) };
const req = (method: string) => new Request('http://x', { method }) as never;

describe('draft print routes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('requires payments:reveal_bank_details on both verbs', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    expect((await POST(req('POST'), ctx)).status).toBe(403);
    expect((await GET(req('GET'), ctx)).status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:reveal_bank_details');
  });

  it('returns the print page uncached and never indexable', async () => {
    sessionMock.requireCapability.mockResolvedValue({ id: 'u1', email: 'admin@example.com', role: 'admin' });
    printMock.loadDraftPrintData.mockResolvedValue({ result: 'ok', data: { payeeName: 'P', signerName: 'S', routingNumber: '021000021', accountNumber: '123456789', amountCents: 100, invoiceNumber: 'INV', attemptId: 'att-1', printedBy: 'admin@example.com', printedAt: new Date() } });
    const res = await GET(req('GET'), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
  });

  it('maps a refusal to 409', async () => {
    sessionMock.requireCapability.mockResolvedValue({ id: 'u1', email: 'a@b.c', role: 'admin' });
    printMock.loadDraftPrintData.mockResolvedValue({ result: 'refused', code: 'REVEAL_NOT_OPEN', reason: 'Open the print file again' });
    expect((await GET(req('GET'), ctx)).status).toBe(409);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/payments/__tests__/draft-render.test.ts src/lib/payments/__tests__/draft-print.test.ts src/__tests__/api/workspace/payments-draft.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`src/lib/payments/draft-render.ts`:
```ts
import { amountInWords } from '@/lib/payments/amount-words';

export type DraftPrintData = {
  payeeName: string;
  signerName: string;
  routingNumber: string;
  accountNumber: string;
  amountCents: number;
  invoiceNumber: string;
  attemptId: string;
  printedBy: string;
  printedAt: Date;
};

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

/** The print page for one remotely created check. Every value is escaped; the page is for printing on check stock. */
export function renderDraftHtml(data: DraftPrintData): string {
  const dollars = `$${(data.amountCents / 100).toFixed(2)}`;
  const checkNumber = data.attemptId.slice(0, 8).toUpperCase();
  const micr = `⑆${esc(data.routingNumber)}⑆ ${esc(data.accountNumber)}⑈ ${esc(checkNumber)}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Demand draft ${esc(checkNumber)}</title>
<style>
  body { font-family: Arial, sans-serif; margin: 24px; }
  .draft { position: relative; border: 1px solid #000; width: 7.5in; height: 3.25in; padding: 16px; box-sizing: border-box; }
  .row { display: flex; justify-content: space-between; }
  .legend { margin-top: 12px; font-size: 13px; font-weight: bold; }
  .micr { position: absolute; left: 16px; right: 16px; bottom: 12px; font-family: "MICR", "Courier New", monospace; letter-spacing: 2px; font-size: 16px; }
  .mark { margin-top: 14px; font-size: 11px; color: #555; }
  @media print { .mark { display: block; } }
</style></head>
<body>
<div class="draft">
  <div class="row"><div>${esc(data.signerName)}</div><div>No. ${esc(checkNumber)}</div></div>
  <div class="row" style="margin-top:18px"><div>Pay to the order of <strong>${esc(data.payeeName)}</strong></div><div><strong>${esc(dollars)}</strong></div></div>
  <div style="margin-top:10px">${esc(amountInWords(data.amountCents))}</div>
  <div class="legend">Authorized by your depositor. No signature required.</div>
  <div style="margin-top:10px;font-size:12px">Memo: Invoice ${esc(data.invoiceNumber)}</div>
  <div class="micr">${micr}</div>
</div>
<p class="mark">Printed by ${esc(data.printedBy)} at ${esc(data.printedAt.toISOString())}. Contains a full account number: handle as confidential and do not save or email this page.</p>
</body></html>`;
}
```

`src/lib/payments/draft-print.ts`:
```ts
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { bankAuthorizations, invoices, paymentAttempts, paymentAuditLog } from '@/db/schema';
import { decrypt } from '@/lib/encryption';
import { getPaymentsConfig } from '@/lib/payments/config';
import type { DraftPrintData } from '@/lib/payments/draft-render';

export const REVEAL_WINDOW_MS = 15 * 60 * 1000;

type Common = { attemptId: string; clientId: string; actorUserId: string; ipAddress: string | null; now: Date };
type RefusedCode = 'NOT_FOUND' | 'WRONG_STATE' | 'AUTHORIZATION_NOT_ACTIVE' | 'PAYEE_NOT_CONFIGURED';

export type RevealResult = { result: 'ok' } | { result: 'refused'; code: RefusedCode; reason: string };
export type PrintResult =
  | { result: 'ok'; data: DraftPrintData }
  | { result: 'refused'; code: RefusedCode | 'REVEAL_NOT_OPEN'; reason: string };

async function load(attemptId: string, clientId: string) {
  const [row] = await db
    .select({
      id: paymentAttempts.id,
      invoiceId: paymentAttempts.invoiceId,
      method: paymentAttempts.method,
      status: paymentAttempts.status,
      amountCents: paymentAttempts.amountCents,
      revealOpenedAt: paymentAttempts.revealOpenedAt,
      invoiceNumber: invoices.invoiceNumber,
      authStatus: bankAuthorizations.status,
      routingNumber: bankAuthorizations.routingNumber,
      accountNumberEncrypted: bankAuthorizations.accountNumberEncrypted,
      signerName: bankAuthorizations.signerName,
    })
    .from(paymentAttempts)
    .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
    .innerJoin(bankAuthorizations, eq(bankAuthorizations.id, paymentAttempts.authorizationId))
    .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.clientId, clientId)))
    .limit(1);
  return row ?? null;
}

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

/** The shared checks for opening and viewing. Returns a refusal, or null when printing is allowed. */
async function eligibility(row: Loaded | null): Promise<Extract<RevealResult, { result: 'refused' }> | null> {
  if (!row) return { result: 'refused', code: 'NOT_FOUND', reason: 'Attempt not found' };
  if (row.method !== 'demand_draft' || (row.status !== 'pending' && row.status !== 'submitted')) {
    return { result: 'refused', code: 'WRONG_STATE', reason: 'Only an open demand-draft attempt has a print file' };
  }
  if (row.authStatus !== 'active') {
    return { result: 'refused', code: 'AUTHORIZATION_NOT_ACTIVE', reason: 'The client revoked or replaced this authorization' };
  }
  const config = await getPaymentsConfig();
  if (!config.payeeName) return { result: 'refused', code: 'PAYEE_NOT_CONFIGURED', reason: 'Set the payee name in settings before printing drafts' };
  return null;
}

function audit(row: Loaded, clientId: string, action: string, input: Common) {
  return db.insert(paymentAuditLog).values({
    id: randomUUID(),
    clientId,
    invoiceId: row.invoiceId,
    action,
    details: JSON.stringify({ attempt_id: row.id }),
    performedById: input.actorUserId,
    ipAddress: input.ipAddress,
    createdAt: input.now,
  });
}

export async function openDraftReveal(input: Common): Promise<RevealResult> {
  const row = await load(input.attemptId, input.clientId);
  const refusal = await eligibility(row);
  if (refusal) return refusal;
  await db.update(paymentAttempts).set({ revealOpenedAt: input.now, updatedAt: input.now }).where(eq(paymentAttempts.id, input.attemptId));
  await audit(row!, input.clientId, 'bank_details_reveal_opened', input);
  return { result: 'ok' };
}

export async function loadDraftPrintData(input: Common & { actorEmail: string }): Promise<PrintResult> {
  const row = await load(input.attemptId, input.clientId);
  const refusal = await eligibility(row);
  if (refusal) return refusal;
  const attempt = row!;

  const opened = attempt.revealOpenedAt;
  if (!opened || input.now.getTime() - opened.getTime() > REVEAL_WINDOW_MS) {
    return { result: 'refused', code: 'REVEAL_NOT_OPEN', reason: 'The print window has closed. Open the print file again' };
  }

  const accountNumber = decrypt(attempt.accountNumberEncrypted);
  if (!accountNumber) return { result: 'refused', code: 'WRONG_STATE', reason: 'The stored account number could not be read' };

  const config = await getPaymentsConfig();
  await audit(attempt, input.clientId, 'draft_print_file_viewed', input);
  return {
    result: 'ok',
    data: {
      payeeName: config.payeeName,
      signerName: attempt.signerName,
      routingNumber: attempt.routingNumber,
      accountNumber,
      amountCents: attempt.amountCents,
      invoiceNumber: attempt.invoiceNumber,
      attemptId: attempt.id,
      printedBy: input.actorEmail,
      printedAt: input.now,
    },
  };
}
```

`src/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/draft/route.ts`:
```ts
import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadDraftPrintData, openDraftReveal } from '@/lib/payments/draft-print';
import { renderDraftHtml } from '@/lib/payments/draft-render';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string; attemptId: string }> };

function refusalStatus(code: string): number {
  return code === 'NOT_FOUND' ? 404 : 409;
}

/** Opens the 15-minute print window. */
export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:reveal_bank_details');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId, attemptId } = await context.params;
  const outcome = await openDraftReveal({ attemptId, clientId, actorUserId: user.id, ipAddress: requestIp(request.headers), now: new Date() });
  if (outcome.result === 'refused') return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: refusalStatus(outcome.code) });
  return NextResponse.json({ opened: true });
}

/** The print page. Never cached, never indexed. */
export async function GET(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:reveal_bank_details');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId, attemptId } = await context.params;
  const outcome = await loadDraftPrintData({ attemptId, clientId, actorUserId: user.id, actorEmail: user.email, ipAddress: requestIp(request.headers), now: new Date() });
  if (outcome.result === 'refused') return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: refusalStatus(outcome.code) });
  return new Response(renderDraftHtml(outcome.data), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/lib/payments/__tests__/draft-render.test.ts src/lib/payments/__tests__/draft-print.test.ts src/__tests__/api/workspace/payments-draft.test.ts` then `npm run typecheck`
Expected: PASS; clean.

- [ ] **Step 5: Commit**

```bash
git add src
git commit -m "feat(payments): add audited demand-draft print file with a 15-minute reveal window"
```

---

### Task 9: Staff payments API (state, collect, outcomes, revoke)

**Files:**
- Create: `src/lib/payments/payments-overview.ts`, `src/app/api/workspace/clients/[id]/payments/route.ts`, `.../payments/collect/route.ts`, `.../payments/attempts/[attemptId]/route.ts`, `.../payments/authorizations/[authId]/route.ts`
- Test: `src/lib/payments/__tests__/payments-overview.test.ts`, `src/__tests__/api/workspace/payments-routes.test.ts`

**Interfaces:**
- Consumes: Tasks 4, 6, 7; `requestIp`; `RETURN_REASONS`.
- Produces: `loadClientPayments(clientId: string, now: Date): Promise<ClientPayments>` and these routes:
  - `GET /payments` (capability `billing:client`): `ClientPayments`.
  - `POST /payments/collect` (`payments:collect`), body `{ invoiceId: string; method: 'ach' | 'demand_draft' }`; 201 with `{ attempt_id, amount_cents, hold_until }`; refusal 409 `{ code, error }`; unknown invoice 404.
  - `POST /payments/attempts/[attemptId]` (`payments:record_outcome`), body one of `{ action: 'mark_deposited' }`, `{ action: 'mark_settled', receivedAt: ISO string }`, `{ action: 'mark_returned', returnCode: string }`, `{ action: 'cancel', reason: string }`.
  - `DELETE /payments/authorizations/[authId]` (`payments:record_outcome`), body `{ reason: string }`, revokes with `by: 'staff'`.

```ts
export type ClientPayments = {
  enabled: boolean; achAvailable: boolean; holdDays: number;
  returnReasons: Array<{ code: string; label: string; channel: 'ach' | 'demand_draft' }>;
  authorizations: MaskedAuthorization[];
  invoices: Array<{
    invoiceId: string; invoiceNumber: string; status: string; amountCents: number; balanceCents: number; issuedAt: string | null;
    attempts: Array<{ id: string; method: 'ach' | 'demand_draft'; status: string; amountCents: number; attemptNumber: number; holdUntil: string; initiatedAt: string; returnCode: string | null }>;
    collect: { demand_draft: { ok: true; holdUntil: string } | { ok: false; code: string; reason: string }; ach: { ok: true; holdUntil: string } | { ok: false; code: string; reason: string } };
  }>;
};
```
Only `pending` invoices (issued, unpaid) get `collect` previews; other invoices appear with `collect` both `{ ok: false, code: 'INVOICE_NOT_PENDING', reason }` and are filtered to those with at least one attempt or status `pending`.

- [ ] **Step 1: Write the failing tests**

`src/lib/payments/__tests__/payments-overview.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryChain } from '@/__tests__/fixtures/compliance-gate';

const dbMock = vi.hoisted(() => ({ select: vi.fn() }));
const previewMock = vi.hoisted(() => ({ previewCollection: vi.fn() }));
const authMock = vi.hoisted(() => ({ listMaskedAuthorizations: vi.fn() }));
const configMock = vi.hoisted(() => ({ getPaymentsConfig: vi.fn() }));
vi.mock('@/db/client', () => ({ db: dbMock }));
vi.mock('@/lib/payments/collect-invoice', () => previewMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/config', () => configMock);
vi.mock('@/lib/payments/ach-processor', () => ({ achProcessor: { configured: false } }));

import { loadClientPayments } from '@/lib/payments/payments-overview';

const NOW = new Date('2027-03-20T12:00:00.000Z');

describe('loadClientPayments', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    configMock.getPaymentsConfig.mockResolvedValue({ enabled: true, holdDays: 10, payeeName: 'Top Tier' });
    authMock.listMaskedAuthorizations.mockResolvedValue([{ id: 'a1', last4: '6789' }]);
  });

  it('previews both methods for each pending invoice and lists attempts', async () => {
    dbMock.select
      .mockReturnValueOnce(queryChain([{ id: 'inv-1', invoiceNumber: 'INV-1', status: 'pending', amount: 25000, issuedAt: new Date('2027-03-01T00:00:00.000Z') }]))
      .mockReturnValueOnce(queryChain([{ id: 'att-1', invoiceId: 'inv-1', method: 'demand_draft', status: 'returned', amountCents: 25000, attemptNumber: 1, holdUntil: NOW, initiatedAt: NOW, returnCode: 'DRAFT_NSF' }]))
      .mockReturnValueOnce(queryChain([]));
    previewMock.previewCollection.mockImplementation(async ({ method }: { method: string }) =>
      method === 'demand_draft' ? { result: 'ok', amountCents: 25000, holdUntil: NOW } : { result: 'refused', code: 'ACH_NOT_AVAILABLE', reason: 'no processor' });
    const out = await loadClientPayments('c1', NOW);
    expect(out.enabled).toBe(true);
    expect(out.achAvailable).toBe(false);
    expect(out.invoices[0].collect.demand_draft).toEqual({ ok: true, holdUntil: NOW.toISOString() });
    expect(out.invoices[0].collect.ach).toMatchObject({ ok: false, code: 'ACH_NOT_AVAILABLE' });
    expect(out.invoices[0].attempts[0]).toMatchObject({ id: 'att-1', returnCode: 'DRAFT_NSF' });
    expect(JSON.stringify(out)).not.toMatch(/accountNumber|routing/i);
  });
});
```

`src/__tests__/api/workspace/payments-routes.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMock = vi.hoisted(() => ({ requireCapability: vi.fn() }));
const collectMock = vi.hoisted(() => ({ collectInvoice: vi.fn() }));
const outcomeMock = vi.hoisted(() => ({ markDeposited: vi.fn(), markSettled: vi.fn(), markReturned: vi.fn(), cancelPending: vi.fn() }));
const authMock = vi.hoisted(() => ({ revokeBankAuthorization: vi.fn() }));
const overviewMock = vi.hoisted(() => ({ loadClientPayments: vi.fn() }));
vi.mock('@/lib/admin-session', () => sessionMock);
vi.mock('@/lib/capability-denial', () => ({ capabilityDeniedResponse: (res: Response) => res }));
vi.mock('@/lib/payments/collect-invoice', () => collectMock);
vi.mock('@/lib/payments/attempt-outcomes', () => outcomeMock);
vi.mock('@/lib/payments/authorization-store', () => authMock);
vi.mock('@/lib/payments/payments-overview', () => overviewMock);

import { POST as collect } from '@/app/api/workspace/clients/[id]/payments/collect/route';
import { POST as outcome } from '@/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/route';
import { DELETE as revoke } from '@/app/api/workspace/clients/[id]/payments/authorizations/[authId]/route';
import { GET as overview } from '@/app/api/workspace/clients/[id]/payments/route';

const json = (body: unknown, method = 'POST') => new Request('http://x', { method, body: JSON.stringify(body) }) as never;
const admin = { id: 'u1', email: 'a@b.c', role: 'admin' };

describe('staff payments routes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('collect needs payments:collect', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    const res = await collect(json({ invoiceId: 'i', method: 'demand_draft' }), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:collect');
  });

  it('collect never accepts an amount from the caller', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValue({ result: 'created', attemptId: 'att-1', method: 'demand_draft', amountCents: 25000, status: 'pending', holdUntil: new Date('2027-03-11T00:00:00.000Z') });
    const res = await collect(json({ invoiceId: 'i', method: 'demand_draft', amountCents: 1 }), { params: Promise.resolve({ id: 'c1' }) });
    expect(res.status).toBe(400);
    expect(collectMock.collectInvoice).not.toHaveBeenCalled();
  });

  it('collect maps refusals to 409 and unknown invoices to 404', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'HOLD_ACTIVE', reason: 'wait' });
    expect((await collect(json({ invoiceId: 'i', method: 'demand_draft' }), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(409);
    collectMock.collectInvoice.mockResolvedValueOnce({ result: 'refused', code: 'NOT_FOUND', reason: 'x' });
    expect((await collect(json({ invoiceId: 'i', method: 'demand_draft' }), { params: Promise.resolve({ id: 'c1' }) })).status).toBe(404);
  });

  it('outcomes need payments:record_outcome and dispatch by action', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    outcomeMock.markReturned.mockResolvedValue({ result: 'ok' });
    const res = await outcome(json({ action: 'mark_returned', returnCode: 'DRAFT_NSF' }), { params: Promise.resolve({ id: 'c1', attemptId: 'att-1' }) });
    expect(res.status).toBe(200);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('payments:record_outcome');
    expect(outcomeMock.markReturned).toHaveBeenCalledWith(expect.objectContaining({ attemptId: 'att-1', clientId: 'c1', returnCode: 'DRAFT_NSF' }));
  });

  it('outcomes reject an unknown action and a bad settle date', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    expect((await outcome(json({ action: 'refund_everything' }), { params: Promise.resolve({ id: 'c1', attemptId: 'a' }) })).status).toBe(400);
    expect((await outcome(json({ action: 'mark_settled', receivedAt: 'nope' }), { params: Promise.resolve({ id: 'c1', attemptId: 'a' }) })).status).toBe(400);
  });

  it('revoke needs a reason and the record_outcome capability', async () => {
    sessionMock.requireCapability.mockResolvedValue(admin);
    expect((await revoke(json({}, 'DELETE'), { params: Promise.resolve({ id: 'c1', authId: 'a1' }) })).status).toBe(400);
    authMock.revokeBankAuthorization.mockResolvedValue({ result: 'revoked' });
    expect((await revoke(json({ reason: 'Client called' }, 'DELETE'), { params: Promise.resolve({ id: 'c1', authId: 'a1' }) })).status).toBe(200);
    expect(authMock.revokeBankAuthorization).toHaveBeenCalledWith(expect.objectContaining({ by: 'staff', reason: 'Client called', clientId: 'c1' }));
  });

  it('overview needs billing:client', async () => {
    sessionMock.requireCapability.mockResolvedValue(null);
    expect((await overview(new Request('http://x') as never, { params: Promise.resolve({ id: 'c1' }) })).status).toBe(403);
    expect(sessionMock.requireCapability).toHaveBeenCalledWith('billing:client');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/lib/payments/__tests__/payments-overview.test.ts src/__tests__/api/workspace/payments-routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

`src/lib/payments/payments-overview.ts`:
```ts
import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import { invoices, paymentAttempts } from '@/db/schema';
import { achProcessor } from '@/lib/payments/ach-processor';
import { listMaskedAuthorizations, type MaskedAuthorization } from '@/lib/payments/authorization-store';
import { previewCollection, type PreviewResult } from '@/lib/payments/collect-invoice';
import { getPaymentsConfig } from '@/lib/payments/config';
import type { PaymentMethodKind } from '@/lib/payments/decide-collection';
import { RETURN_REASONS } from '@/lib/payments/return-reasons';

type Preview = { ok: true; holdUntil: string } | { ok: false; code: string; reason: string };

export type ClientPayments = {
  enabled: boolean;
  achAvailable: boolean;
  holdDays: number;
  returnReasons: Array<{ code: string; label: string; channel: 'ach' | 'demand_draft' }>;
  authorizations: MaskedAuthorization[];
  invoices: Array<{
    invoiceId: string;
    invoiceNumber: string;
    status: string;
    amountCents: number;
    balanceCents: number;
    issuedAt: string | null;
    attempts: Array<{ id: string; method: PaymentMethodKind; status: string; amountCents: number; attemptNumber: number; holdUntil: string; initiatedAt: string; returnCode: string | null }>;
    collect: { demand_draft: Preview; ach: Preview };
  }>;
};

function toPreview(result: PreviewResult): Preview {
  return result.result === 'ok'
    ? { ok: true, holdUntil: result.holdUntil.toISOString() }
    : { ok: false, code: result.code, reason: result.reason };
}

/** No account or routing number ever appears here; screens get last4 only. */
export async function loadClientPayments(clientId: string, now: Date): Promise<ClientPayments> {
  const config = await getPaymentsConfig();
  const invoiceRows = await db
    .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber, status: invoices.status, amount: invoices.amount, issuedAt: invoices.issuedAt })
    .from(invoices)
    .where(eq(invoices.clientId, clientId))
    .orderBy(desc(invoices.createdAt));
  const ids = invoiceRows.map((row) => row.id);
  const attemptRows = ids.length === 0 ? [] : await db
    .select({
      id: paymentAttempts.id, invoiceId: paymentAttempts.invoiceId, method: paymentAttempts.method, status: paymentAttempts.status,
      amountCents: paymentAttempts.amountCents, attemptNumber: paymentAttempts.attemptNumber, holdUntil: paymentAttempts.holdUntil,
      initiatedAt: paymentAttempts.initiatedAt, returnCode: paymentAttempts.returnCode,
    })
    .from(paymentAttempts)
    .where(inArray(paymentAttempts.invoiceId, ids))
    .orderBy(desc(paymentAttempts.initiatedAt));

  const authorizations = await listMaskedAuthorizations(clientId);
  const shown = invoiceRows.filter((row) => row.status === 'pending' || attemptRows.some((attempt) => attempt.invoiceId === row.id));

  const out: ClientPayments['invoices'] = [];
  for (const row of shown) {
    const notPending: Preview = { ok: false, code: 'INVOICE_NOT_PENDING', reason: 'Only an issued, unpaid invoice can be collected' };
    const isPending = row.status === 'pending';
    const [draft, ach] = isPending
      ? await Promise.all([
          previewCollection({ invoiceId: row.id, clientId, method: 'demand_draft', now }),
          previewCollection({ invoiceId: row.id, clientId, method: 'ach', now }),
        ])
      : [null, null];
    out.push({
      invoiceId: row.id,
      invoiceNumber: row.invoiceNumber,
      status: row.status ?? 'draft',
      amountCents: row.amount,
      balanceCents: draft && draft.result === 'ok' ? draft.amountCents : row.amount,
      issuedAt: row.issuedAt ? row.issuedAt.toISOString() : null,
      attempts: attemptRows
        .filter((attempt) => attempt.invoiceId === row.id)
        .map((attempt) => ({
          id: attempt.id, method: attempt.method, status: attempt.status, amountCents: attempt.amountCents,
          attemptNumber: attempt.attemptNumber, holdUntil: attempt.holdUntil.toISOString(),
          initiatedAt: attempt.initiatedAt.toISOString(), returnCode: attempt.returnCode,
        })),
      collect: { demand_draft: draft ? toPreview(draft) : notPending, ach: ach ? toPreview(ach) : notPending },
    });
  }

  return {
    enabled: config.enabled && config.payeeName.length > 0,
    achAvailable: achProcessor.configured,
    holdDays: config.holdDays,
    returnReasons: RETURN_REASONS.map(({ code, label, channel }) => ({ code, label, channel })),
    authorizations,
    invoices: out,
  };
}
```
(`balanceCents` falls back to the invoice amount when the preview refuses, which only affects display; collection always recomputes the true balance.)

`src/app/api/workspace/clients/[id]/payments/route.ts`:
```ts
import { NextRequest, NextResponse } from 'next/server';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { loadClientPayments } from '@/lib/payments/payments-overview';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  const user = await requireCapability('billing:client');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
  const { id: clientId } = await context.params;
  return NextResponse.json(await loadClientPayments(clientId, new Date()));
}
```

`src/app/api/workspace/clients/[id]/payments/collect/route.ts`:
```ts
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { collectInvoice } from '@/lib/payments/collect-invoice';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string }> };

// .strict(): a caller can never name an amount. The amount is always the invoice's exact balance.
const bodySchema = z.object({ invoiceId: z.string().min(1), method: z.enum(['ach', 'demand_draft']) }).strict();

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:collect');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invoiceId and a method are required' }, { status: 400 });

  const { id: clientId } = await context.params;
  const outcome = await collectInvoice({
    invoiceId: parsed.data.invoiceId,
    clientId,
    method: parsed.data.method,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'refused') {
    return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: outcome.code === 'NOT_FOUND' ? 404 : 409 });
  }
  return NextResponse.json(
    { attempt_id: outcome.attemptId, amount_cents: outcome.amountCents, hold_until: outcome.holdUntil.toISOString() },
    { status: 201 },
  );
}
```

`src/app/api/workspace/clients/[id]/payments/attempts/[attemptId]/route.ts`:
```ts
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { cancelPending, markDeposited, markReturned, markSettled, type OutcomeResult } from '@/lib/payments/attempt-outcomes';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string; attemptId: string }> };

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('mark_deposited') }).strict(),
  z.object({ action: z.literal('mark_settled'), receivedAt: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'receivedAt must be a date') }).strict(),
  z.object({ action: z.literal('mark_returned'), returnCode: z.string().trim().min(1).max(40) }).strict(),
  z.object({ action: z.literal('cancel'), reason: z.string().trim().min(1).max(300) }).strict(),
]);

export async function POST(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:record_outcome');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }, { status: 400 });

  const { id: clientId, attemptId } = await context.params;
  const actor = { actorUserId: user.id, ipAddress: requestIp(request.headers), now: new Date() };
  const base = { attemptId, clientId, ...actor };
  const body = parsed.data;

  let outcome: OutcomeResult;
  switch (body.action) {
    case 'mark_deposited': outcome = await markDeposited(base); break;
    case 'mark_settled': outcome = await markSettled({ ...base, receivedAt: new Date(body.receivedAt) }); break;
    case 'mark_returned': outcome = await markReturned({ ...base, returnCode: body.returnCode }); break;
    case 'cancel': outcome = await cancelPending({ ...base, reason: body.reason }); break;
  }

  if (outcome.result === 'rejected') {
    return NextResponse.json({ code: outcome.code, error: outcome.reason }, { status: outcome.code === 'NOT_FOUND' ? 404 : 409 });
  }
  return NextResponse.json({ ok: true });
}
```
(A settle date in the future is rejected by the ledger as `RECEIVED_AT_IN_FUTURE`, surfaced as `LEDGER_REJECTED`.)

`src/app/api/workspace/clients/[id]/payments/authorizations/[authId]/route.ts`:
```ts
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireCapability } from '@/lib/admin-session';
import { capabilityDeniedResponse } from '@/lib/capability-denial';
import { revokeBankAuthorization } from '@/lib/payments/authorization-store';
import { requestIp } from '@/app/api/workspace/billing/invoices/ledger-response';

type RouteContext = { params: Promise<{ id: string; authId: string }> };

export async function DELETE(request: NextRequest, context: RouteContext) {
  const user = await requireCapability('payments:record_outcome');
  if (!user) return capabilityDeniedResponse(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));

  const parsed = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'A reason is required' }, { status: 400 });

  const { id: clientId, authId } = await context.params;
  const outcome = await revokeBankAuthorization({
    authorizationId: authId,
    clientId,
    by: 'staff',
    reason: parsed.data.reason,
    actorUserId: user.id,
    ipAddress: requestIp(request.headers),
    now: new Date(),
  });
  if (outcome.result === 'not_active') return NextResponse.json({ error: 'That authorization is not active' }, { status: 409 });
  return NextResponse.json({ revoked: true });
}
```

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/lib/payments/__tests__/payments-overview.test.ts src/__tests__/api/workspace/payments-routes.test.ts` then `npm run typecheck`
Expected: PASS; clean.

- [ ] **Step 5: Commit**

```bash
git add src
git commit -m "feat(payments): add staff payments state, collect, outcome and revoke routes"
```

---

### Task 10: Staff Payments panel and the invoice notice date

**Files:**
- Create: `src/components/workspace/client-detail/PaymentsPanel.tsx`
- Modify: `src/components/workspace/client-detail/BillingTab.tsx` (render the panel), `src/lib/round-invoice-store.ts` (add `earliest_collection_date` to the `invoice_issued` email variables)
- Test: `src/components/workspace/client-detail/__tests__/PaymentsPanel.test.tsx`, extend `src/lib/__tests__/round-invoice-store-draft-issue.test.ts`

**Interfaces:**
- Consumes: the `ClientPayments` shape from Task 9 (import the type from `@/lib/payments/payments-overview`), the routes from Tasks 8 and 9.
- Produces: `PaymentsPanel({ clientId }: { clientId: string })`, a client component.

The panel must:
1. Fetch `GET /api/workspace/clients/${clientId}/payments`. Show loading and error states. When `enabled` is false, show "Bank collection is turned off." and nothing else interactive.
2. List authorizations masked: "Checking ••••6789, active, signed YYYY-MM-DD" with a **Revoke** button for active ones that opens the shared `Dialog` (`@/components/ui/Dialog`) asking for a reason, then `DELETE .../authorizations/{id}` with `{ reason }`.
3. For each invoice: number, status, amount, hold expiry from the demand-draft preview, and two buttons, **Collect by demand draft** and **Collect by ACH**. A button is `disabled` when its `collect` preview is `ok: false`, with the refusal `reason` shown beneath it as visible text (and `aria-describedby` on the button). The ACH button is always disabled while `achAvailable` is false with the text "ACH is not available yet." Pressing Collect opens a confirmation `Dialog` that states the exact amount and method ("Collect $250.00 by demand draft for invoice INV-…?"); only its confirm button sends `POST .../payments/collect` with `{ invoiceId, method }`. Show server `error` text on failure.
4. For each attempt: method, status, attempt number, amount. By status: `pending` shows **Open print file** (POST `.../draft` then `window.open('.../draft', '_blank', 'noopener')`), **Mark deposited**, and **Cancel** (reason dialog); `submitted` shows **Mark settled** (date input defaulting to today's local date, maximum today) and **Record return** (a `<select>` of `returnReasons` filtered to the attempt's method, then confirm). All actions `POST .../attempts/{id}` and then re-fetch.
5. Buttons that change money state use a pending flag so a double click cannot send two requests; use `type="button"`; minimum 44px tap targets; usable at 375px.
6. Never display or request a full account or routing number. The only place numbers exist is the print page.

- [ ] **Step 1: Write the failing tests**

`src/components/workspace/client-detail/__tests__/PaymentsPanel.test.tsx` (React Testing Library, `vi.stubGlobal('fetch', ...)`; follow the setup used in `BillingTab.test.tsx` in the same folder for imports and `render`):
```tsx
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaymentsPanel } from '../PaymentsPanel';

const state = (overrides: Record<string, unknown> = {}) => ({
  enabled: true, achAvailable: false, holdDays: 10,
  returnReasons: [{ code: 'DRAFT_NSF', label: 'Insufficient funds', channel: 'demand_draft' }],
  authorizations: [{ id: 'a1', engagementId: 'e1', last4: '6789', accountType: 'checking', status: 'active', signedAt: '2027-03-01T00:00:00.000Z', revokedAt: null, revokedReason: null }],
  invoices: [{
    invoiceId: 'inv-1', invoiceNumber: 'INV-1', status: 'pending', amountCents: 25000, balanceCents: 25000, issuedAt: '2027-03-01T00:00:00.000Z', attempts: [],
    collect: { demand_draft: { ok: true, holdUntil: '2027-03-11T00:00:00.000Z' }, ach: { ok: false, code: 'ACH_NOT_AVAILABLE', reason: 'ACH is not available' } },
  }],
  ...overrides,
});

describe('PaymentsPanel', () => {
  const fetchMock = vi.fn();
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockReset(); });
  afterEach(() => vi.unstubAllGlobals());

  it('says collection is off and shows no actions', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state({ enabled: false }) });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByText(/Bank collection is turned off/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Collect/i })).toBeNull();
  });

  it('masks the account and disables a method that is refused, showing why', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByText(/••••6789/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Collect by ACH/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Collect by demand draft/i })).toBeEnabled();
  });

  it('sends a collect request only after the confirmation names the exact amount', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => state() });
    render(<PaymentsPanel clientId="c1" />);
    await userEvent.click(await screen.findByRole('button', { name: /Collect by demand draft/i }));
    expect(await screen.findByText(/Collect \$250\.00 by demand draft for invoice INV-1/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ attempt_id: 'att-1' }) });
    await userEvent.click(screen.getByRole('button', { name: /^Confirm/i }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(post?.[0]).toBe('/api/workspace/clients/c1/payments/collect');
      expect(JSON.parse(post![1].body)).toEqual({ invoiceId: 'inv-1', method: 'demand_draft' });
    });
  });

  it('offers settle and return only on a deposited attempt', async () => {
    const attempts = [{ id: 'att-1', method: 'demand_draft', status: 'submitted', amountCents: 25000, attemptNumber: 1, holdUntil: '2027-03-11T00:00:00.000Z', initiatedAt: '2027-03-12T00:00:00.000Z', returnCode: null }];
    const s = state();
    (s.invoices[0] as { attempts: unknown[] }).attempts = attempts;
    fetchMock.mockResolvedValue({ ok: true, json: async () => s });
    render(<PaymentsPanel clientId="c1" />);
    expect(await screen.findByRole('button', { name: /Mark settled/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Record return/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open print file/i })).toBeNull();
  });
});
```
Add to `src/lib/__tests__/round-invoice-store-draft-issue.test.ts`, in the existing issue test that asserts `triggerAutomation` was called with `invoice_issued`, a mock for `@/lib/payments/config` returning `{ enabled: true, holdDays: 10, payeeName: 'x' }` and an assertion that the variables include `earliest_collection_date` equal to the issue date plus 10 days as `YYYY-MM-DD`. (Read the existing issue test to match its `NOW` and mock names; add the `vi.mock('@/lib/payments/config', ...)` next to the other mocks.)

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/components/workspace/client-detail/__tests__/PaymentsPanel.test.tsx src/lib/__tests__/round-invoice-store-draft-issue.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Implement `PaymentsPanel.tsx` to the behaviour list above (follow the structure and Tailwind patterns of `BillingTab.tsx`, and import `Dialog` from `@/components/ui/Dialog`; open that file first to match its props). In `BillingTab.tsx`, render `<PaymentsPanel clientId={clientId} />` below the invoices section, using whatever prop name `BillingTab` already uses for the client id.

In `src/lib/round-invoice-store.ts`, in `issueRoundInvoice` where `triggerAutomation('invoice_issued', ...)` is called, compute the date and add the variable. Add the imports `getPaymentsConfig` from `@/lib/payments/config` and `holdExpiresAt` from `@/lib/payments/hold`, and change the call to:
```ts
  try {
    const config = await getPaymentsConfig();
    await triggerAutomation('invoice_issued', issued.clientId, {
      invoice_number: issued.invoiceNumber,
      amount: money(issued.amountCents),
      earliest_collection_date: holdExpiresAt(input.now, config.holdDays).toISOString().slice(0, 10),
    }, { invoice_id: input.invoiceId });
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.round_invoice.issue_email_failed', error });
  }
```
(An unused variable in an existing template is ignored by the renderer; the owner updates the template text in the release notes.)

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/components/workspace/client-detail src/lib/__tests__/round-invoice-store-draft-issue.test.ts` then `npm run typecheck && npm run lint`
Expected: PASS; clean.

- [ ] **Step 5: Commit**

```bash
git add src
git commit -m "feat(payments): add staff payments panel and the earliest collection date in the issue notice"
```

---

### Task 11: ADR 0007, glossary, release notes, spec amendment, full verification

**Files:**
- Create: `docs/adr/0007-collect-invoices-from-bank-accounts.md`, `docs/superpowers/plans/2026-12-04-phase-2-release-notes.md`
- Modify: `CONTEXT.md` (the "Payment Collection" section, around line 326), `docs/adr/0002-gate-billing-by-services-rendered.md` and `docs/adr/0006-bill-deletions-per-bureau.md` (status lines), `docs/superpowers/specs/2026-12-04-bank-payments-design.md`

- [ ] **Step 1: Write ADR 0007**

Create `docs/adr/0007-collect-invoices-from-bank-accounts.md` with sections Status, Context, Decision, Consequences, Rollout. Content requirements:
- Status: Accepted. Amends ADR 0002 (live collection no longer deferred, but only behind the gates) and ADR 0006 (its "Phase 2 deferred" note).
- Context: ADR 0002 deferred collection until the billing gates existed; ADR 0006 made the per-charge rule and the gates enforceable; Phase 1 and Phase 3 are done.
- Decision: staff-clicked collection per invoice, never automatic; exact balance only; every collection passes `decideInvoicePayable` and the guards in `decideCollection`; fixed notice hold (default 10 days, floor 10) anchored on `invoices.issuedAt`; demand drafts blocked unless the sales channel is `online` or `in_person`; client enters bank details in the portal and e-signs; a recording-only ACH stub is rejected in favour of an interface that refuses until a processor exists; returns: retryable codes get up to 2 re-attempts within 180 days each after a new notice and hold, all other and unknown codes revoke the authorization; settling goes through the existing ledger.
- Consequences: a returned payment after settlement is handled manually with a ledger refund (no automatic reversal); refunds stay manual; `payments_enabled` stays off until legal review of the wording, hold and retry rules.
- Rollout: apply migration 0064 after a production backup; set the settings; create the email templates; the order is in the Phase 2 release notes.

Add to ADR 0002's Status block one line: `Amended by ADR 0007: live bank collection is now allowed behind the Services Rendered and per-charge gates.` Replace ADR 0006's sentence "Phase 2 (live bank-account collection) remains deferred and requires its own ADR." in the Status block with "Phase 2 (live bank-account collection) is covered by ADR 0007." and the final Consequences sentence "Billing remains tracked, not collected. Phase 2, live bank-account collection, is deferred and needs its own ADR." with "Billing is tracked; bank collection is governed by ADR 0007."

- [ ] **Step 2: Update CONTEXT.md**

Open the "Payment Collection" section (around line 326). Replace its deferral paragraph with definitions of: **Bank Authorization** (a client's signed, versioned authorization to debit one account for one engagement; superseded or revoked, never edited), **Payment Attempt** (one try to collect an invoice, with a method and status; at most one in flight per invoice), **Notice Hold** (the days between the invoice notice and the earliest collection, default and minimum 10), **Demand Draft** (a remotely created check printed by staff from an audited, 15-minute print window), **Return** (a payment the bank sent back, classified retryable or not). State that collection is a staff action per invoice and never automatic.

- [ ] **Step 3: Write the release notes**

Create `docs/superpowers/plans/2026-12-04-phase-2-release-notes.md` as a numbered owner checklist (steps only the owner can do), in this order:
1. Read-only: back up production. Apply migration 0064 only after Phase 1 (0055-0057) and Phase 3 (0058-0063) migrations are applied; rehearse on a production copy first.
2. Choose who gets the three payment capabilities (they default to admin and super admin only; edit `ADMIN` in `src/lib/capabilities.ts` to widen).
3. Create four email templates with trigger types `bank_authorization_received`, `payment_settled`, `payment_returned`, `bank_authorization_revoked`, each with an active automation rule. List the variables each receives (`account_last4`; `invoice_number`, `amount`; `invoice_number`, `amount`, `reason`, `earliest_retry_date`).
4. Edit the existing `invoice_issued` template to say the earliest collection date using `{{earliest_collection_date}}` (match the variable syntax of the existing templates), because that email is the advance notice.
5. Set `payments_payee_name` (the exact name that goes on drafts) and, optionally, `payments_notice_hold_days` (10 or more) through the settings API. Leave `payments_enabled` false.
6. Send the authorization wording in `src/lib/payments/authorization-text.ts`, the 10-day hold, the retry limits and the demand-draft layout to counsel (state-law and Regulation E review). Do not set `payments_enabled` to true until counsel approves; record the approval date in this file.
7. Confirm with the firm's bank how it accepts demand drafts and how it reports returns.
8. Browser check at 375px and 1280px on a seeded local database: portal payment-method page, staff panel, print page.
9. Insert-twice check of `payment_attempts_one_in_flight` on a local Postgres.
10. Known limits: a return that arrives after a payment was marked settled is handled by recording a refund in the ledger (there is no automatic reversal); refunds stay manual; the generic settings route can set `payments_enabled`, so restrict who has `settings:write`; ACH needs Phase 2b and a processor that accepts credit repair.

- [ ] **Step 4: Amend the spec**

In `docs/superpowers/specs/2026-12-04-bank-payments-design.md`: (a) in "Collection flow" step 3, move `payments_enabled` to guard 1 (renumber the others) and add a guard "ACH is available" after it, noting the ACH collector refuses until a processor is connected; (b) replace "ACH: the attempt becomes `submitted` through the processor interface (a stub that only records in 2a)." with "ACH: refused with `ACH_NOT_AVAILABLE` until Phase 2b connects a processor. A stub that only recorded the attempt would show money in flight that was never sent."; (c) in "Returns", add "A return that arrives after settlement is recorded as a ledger refund by hand in 2a."

- [ ] **Step 5: Verify everything**

Run these separately, in this order, with `NODE_OPTIONS=--max-old-space-size=8192`:
1. `npm run lint`
2. `npm run build`
3. `npm run typecheck`
4. `npx vitest run`
Expected: all pass. Report the real exit codes and test counts. If a step is killed for low memory, say so and re-run it alone.

- [ ] **Step 6: Commit**

```bash
git add docs CONTEXT.md
git commit -m "docs(payments): add ADR 0007, glossary, release notes and spec amendments"
```

---

## Self-review notes

- Spec coverage: data (Task 2), authorization capture and masking (Tasks 4, 5), guards and double-click backstop (Tasks 1, 6), notice hold and retry restart (Task 1), returns, retries, revocation (Tasks 1, 7), print file with reveal window, audit and watermark (Task 8), capabilities (Task 3), screens (Tasks 5, 10), emails (Tasks 3, 4, 10), key rotation (Task 3), ADR, glossary and release notes (Task 11), `payments_enabled` (Tasks 3, 6). Parked per spec: card payments, automatic collection, partial payments, bank refunds, real ACH adapter.
- Deliberate deviations from the spec, recorded in Task 11: `payments_enabled` is guard 1, and the ACH collector refuses instead of recording.
- Type names used across tasks: `PaymentMethodKind`, `CollectionRefusalCode`, `MaskedAuthorization`, `OutcomeResult`, `ClientPayments`, `DraftPrintData` are each defined once and imported by later tasks.
