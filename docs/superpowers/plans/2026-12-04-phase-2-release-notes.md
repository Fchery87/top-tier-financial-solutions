# Phase 2 Release Notes: Bank Payments

Owner checklist. These steps can only be done by the owner. Do them in order.

Phase 2 is mock-tested only. Nothing was verified against a real database, bank or processor.

1. Read-only first: back up production. Apply migration 0064 only after the Phase 1 migrations (0055-0057) and Phase 3 migrations (0058-0063) are applied. Rehearse on a production copy first.
2. Choose who gets the three payment capabilities (`payments:collect`, `payments:reveal_bank_details`, `payments:record_outcome`). They default to admin and super admin only. Edit `ADMIN` in `src/lib/capabilities.ts` to widen.
3. Create four email templates, each with an active automation rule. The trigger types and the variables each receives:
   - `bank_authorization_received`: `account_last4`
   - `payment_settled`: `invoice_number`, `amount`
   - `payment_returned`: `invoice_number`, `amount`, `reason`, `earliest_retry_date`
   - `bank_authorization_revoked`: `account_last4`

   These match `src/lib/payments/notices.ts`. When there is no retry date, `earliest_retry_date` says to update the bank account in the portal.
4. Edit the existing `invoice_issued` template to state the earliest collection date with `{{earliest_collection_date}}`. That email is the advance notice, and it is sent only when there is an ACTIVE `invoice_issued` automation rule and an active template for it. When the email is sent, the system records the notice date as an `invoice_notice_sent` audit row; Collect is refused with `NOTICE_MISSING` for any invoice without one. Invoices issued before this release have no notice row and must have the notice re-sent before they can be collected. If the settings read for the notice hold fails, or the email cannot be sent, the invoice still issues but no notice is recorded for it. Staff should re-send it or tell the client.
5. Set `payments_payee_name` (the exact name that goes on drafts) and, optionally, `payments_notice_hold_days` (10 or more) through the settings API. Leave `payments_enabled` false.
6. Send the authorization wording in `src/lib/payments/authorization-text.ts`, the 10-day hold, the retry limits and the demand-draft layout to counsel (state-law and Regulation E review). Do not set `payments_enabled` to true until counsel approves. Record the approval date here: ____________.
7. Confirm with the firm's bank how it accepts demand drafts and how it reports returns.
8. Browser check at 375px and 1280px on a seeded local database: the portal payment-method page, the staff payments panel and the print page.
9. Insert-twice check of `payment_attempts_one_in_flight` on a local Postgres.
10. Known limits:
    - A return that arrives after a payment was marked settled is handled by recording a refund in the ledger. There is no automatic reversal.
    - Refunds stay manual.
    - The generic settings route can set `payments_enabled`, so restrict who has `settings:write`.
    - ACH needs Phase 2b and a processor that accepts credit repair. Until then the ACH collector refuses.
    - The demand-draft print file is the only place a full account number is shown. Each reveal and view is audited. The reveal window is 15 minutes.
    - The staff Collect confirmation shows the exact outstanding balance read when the page loaded. The server charges the live outstanding balance, the confirmation sends the amount shown, and Collect is refused with `AMOUNT_CHANGED` if they differ.
    - After a non-retryable return and a new authorization, the system does not send a new dated notice. Staff must send one by hand before collecting again (counsel to decide the rule).
    - The notice date is a UTC date. Counsel should review business-day and time-zone handling.
    - The print file opens in a new tab, and a popup blocker can hide it.
    - The ACH collector refuses until Phase 2b.
    - Verified only by mocks: the row lock over the Neon serverless pool, the Drizzle error cause chain used to detect the unique violation, both partial unique indexes, the MICR layout on real check stock, and whether the bank accepts drafts with no date line.
