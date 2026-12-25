# 16: Build merged PDF Dispute Packets and MailDispatchConnector interface

Spec: [05-pdf-packets-mail-connector-and-dispute-parity.md](../../specs/05-pdf-packets-mail-connector-and-dispute-parity.md#1-as-an-operator-i-want-single-click-print-ready-merged-pdf-dispute-packets-with-enclosures-behind-a-pluggable-maildispatchconnector)
Blocked by: 13, 15
Size: medium

## Goal

Deliver single-click US Letter #10 double-window merged PDF Dispute Packets (letter + accepted ID + accepted proof of address + linked evidence) behind a clean `MailDispatchConnector` registry (`manual_pdf` default) ready for future Lob/PostGrid/DocuPost/LetterStream plugins.

## Done when

- [x] Run Shipwright `vet-dependency` before installing `pdf-lib` (or equivalent pure-JS PDF library).
  - Evidence: recorded in #80 (`pdf-lib` 1.17.1) and #111 (`@pdf-lib/fontkit` 1.1.1).
- [x] Migration adds `mail_connector_id`, `external_mail_id`, and `delivery_status` columns (`ready_to_mail`, `mailed`, `in_transit`, `delivered`, `returned`) on `disputes`.
  - Evidence: `drizzle/0072_low_omega_sentinel.sql`.
- [x] `src/lib/mail-dispatch/` implements `MailDispatchConnector`, a registry with `manual_pdf` as default, and clean `CONNECTOR_NOT_CONFIGURED` refusal for unconfigured vendor IDs (`lob`, `postgrid`, `docupost`, `letterstream`) without mutating dispute state.
  - Evidence: `packet.test.ts` "refuses lob" and the other vendors; `routes.test.ts` "refuses unconfigured connectors before reading or writing".
- [x] `GET /api/workspace/disputes/[id]/packet` and `GET /api/workspace/dispute-cycles/[id]/packets` call `recordSensitiveRead()`, render US Letter (612 x 792 pt) letters positioned for a #10 double-window envelope (return address x: 0.625–3.75 in, y: 0.5–1.5 in; recipient x: 0.625–4.25 in, y: 2.0–3.25 in), and merge accepted government ID, accepted proof of address, and linked Evidence Packet files (PNG/JPEG converted to pages, PDFs appended).
  - Evidence: `routes.test.ts` "audits all protected reads"; `packet.test.ts` "prints Letter pages"; address positions in `src/lib/mail-dispatch/pdf.ts`. The fit in a real #10 envelope has not been checked on paper.
- [x] Unhappy paths handled: missing or unaccepted ID/POA returns HTTP 409 naming the missing document; uncleared Compliance Gate returns HTTP 409 for final mail dispatch (while `?draft=true` during Cancellation Window stamps `"DRAFT - DO NOT MAIL"` watermark); non-mergeable formats (`.docx`, `.gif`, `.txt`, encrypted/corrupt PDF) return HTTP 422 `UNSUPPORTED_ENCLOSURE_FORMAT` naming the exact document ID and filename (atomic refusal on round bundles).
  - Evidence: `routes.test.ts` "lists missing accepted enclosures", "blocks final downloads when the gate refuses", "rejects a corrupt round atomically"; `packet.test.ts` "refuses the entire bundle and identifies every incompatible file".
- [x] UI adds "Download PDF Packet" on Dispute Detail / Letter Studio and "Download Round PDF Bundle" on the Dispute Wizard review/sent step.
  - Evidence: `PacketDownload.tsx`, used in `LetterStudio.tsx` and `StepReview.tsx`; `LetterStudio.test.tsx`.
- [x] Tests verify `%PDF-` output, US Letter dimensions, page counts with PNG/JPEG/PDF enclosures, 409 missing-enclosure/gate refusals, 422 unsupported-format refusal, draft watermark, `recordSensitiveRead()`, and connector registry, and the full check suite passes.
  - Evidence: the tests above. CI runs the full suite and the build, green on `main` at `460c924`.

## Notes

- Governed by [ADR 0009](../../adr/0009-mail-dispatch-connectors-and-pdf-packets.md).
- Keep `.txt` copy-to-clipboard alongside PDF download, but make PDF Packet the primary export action.
