# ADR 0007: Collect Invoices from Bank Accounts

## Status

Accepted

Amends ADR 0002: live collection is no longer deferred, but it is allowed only behind the Services Rendered and per-charge gates. Amends ADR 0006: its note that Phase 2 is deferred is replaced by this ADR.

## Context

ADR 0002 deferred live collection until the billing gates existed. ADR 0006 made the per-charge rule and the gates enforceable. Phase 1 (per-deletion billing) and Phase 3 (client workspace) are done, so the gates now exist in code.

The owner principle is: "We don't wanna have any wrong charges."

## Decision

Collection is a staff action. Staff click Collect on one invoice. The system never collects automatically.

Only the exact outstanding balance is collected. There are no partial charges.

Every collection passes `decideInvoicePayable` and the guards in `decideCollection`. A failed guard creates nothing and writes the refusal to the audit log.

A fixed notice hold runs before the earliest collection date. The default is 10 days and the floor is 10. It is anchored on `invoices.issuedAt`. The `invoice_issued` email is the advance notice.

Demand drafts are blocked unless the engagement sales channel is `online` or `in_person`.

The client enters bank details in the portal and e-signs the authorization. Staff never type or see full account numbers outside the demand-draft print file.

ACH collection is refused until a processor is connected. A stub that only recorded the attempt was rejected, because it would show money in flight that was never sent. The collector is an interface that refuses with `ACH_NOT_AVAILABLE` until Phase 2b.

Returns are classified. Retryable codes allow up to 2 re-attempts within 180 days, each after a new notice and hold. All other codes, and unknown codes, revoke the authorization.

Settling an attempt goes through the existing invoice ledger code.

Manual ledger payments and voids are blocked while a bank payment attempt is in flight for the invoice; only that attempt's own settle is recorded.

Collection requires a recorded advance notice (`invoice_notice_sent`), and never starts before the date that notice promised.

## Consequences

A return that arrives after settlement is handled by hand. Staff record a refund in the ledger. There is no automatic reversal.

Refunds stay manual.

`payments_enabled` stays off until counsel reviews the authorization wording, the notice hold and the retry rules.

The demand-draft print file is the only place a full account number is shown. Each reveal and view is audited.

ACH needs Phase 2b and a processor that accepts credit repair.

## Rollout

Apply migration 0064 after a production backup. Set the settings (`payments_payee_name`, `payments_notice_hold_days`, leaving `payments_enabled` false until legal review) and create the four payment email templates plus active automation rules.
