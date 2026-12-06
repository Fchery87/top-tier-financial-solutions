# 18: Wire Round-0 personal info, hard inquiry, and 7 secondary bureau workflows into dispute tracking

Spec: [05-pdf-packets-mail-connector-and-dispute-parity.md](../../specs/05-pdf-packets-mail-connector-and-dispute-parity.md#3-as-an-operator-i-want-round-0-personal-info-suppression-hard-inquiry-disputes-and-secondary-bureau-workflows-integrated-cleanly-into-dispute-tracking)
Blocked by: 11, 12, 13
Size: medium

## Goal

Bring Round-0 personal info suppression, hard inquiry challenges, and all 7 secondary consumer reporting agencies into the canonical dispute cycle, response tracking, and results reporting workflows.

## Done when

- [ ] Migration adds `disputes.item_kind` (`tradeline`, `personal_info`, `inquiry`, `secondary_bureau`) and `disputes.item_id`, plus a `client_secondary_bureau_freezes` table (tracking freeze/opt-out status and dates per agency).
- [ ] `POST /api/workspace/dispute-cycles` accepts typed item selections (`tradeline`, `personal_info`, `inquiry`, `secondary_bureau`) with strict client-ownership checks per table, and Round-0 disputes appear in `/workspace/disputes`, `DisputesTab`, `quick-redispute`, and response logging.
- [ ] `config/dispute-strategies.yaml` defines canonical mailing addresses for all 7 secondary bureaus (`lexisnexis`, `innovis`, `sagestream`, `ars`, `corelogic`, `chexsystems`, `ews`) as the single source of truth, consumed by letter rendering, wizard utilities, and settings.
- [ ] Client workspace exposes a Secondary Bureaus freeze/opt-out and dispute checklist generating accurate freeze/opt-out or factual dispute letters, and `/workspace/disputes`, `next-round.ts`, `dispute-wizard-utils.ts`, and `GET /api/workspace/results` support all 10 agencies (big 3 + 7 secondary) without big-3-only hardcoding.
- [ ] Unhappy path handled: attempting to enroll another client's `personal_info_disputes` or `inquiry_disputes` ID into a cycle returns HTTP 400/404; selecting an unknown bureau ID returns HTTP 400.
- [ ] Tests cover typed Round-0 cycle enrollment, client-scoping refusal, all 7 secondary bureau address resolutions, and results aggregation, and the full check suite passes.

## Notes

- Keep `disputes.negative_item_id` populated for `item_kind === 'tradeline'` so existing per-deletion billing queries remain unchanged.
