# 16: Build merged PDF Dispute Packets and MailDispatchConnector interface

Spec: [05-pdf-packets-mail-connector-and-dispute-parity.md](../../specs/05-pdf-packets-mail-connector-and-dispute-parity.md#1-as-an-operator-i-want-single-click-print-ready-merged-pdf-dispute-packets-with-enclosures-behind-a-pluggable-maildispatchconnector)
Blocked by: 13, 15
Size: medium

## Goal

Deliver single-click US Letter #10 double-window merged PDF Dispute Packets (letter + accepted ID + accepted proof of address + linked evidence) behind a clean `MailDispatchConnector` registry (`manual_pdf` default) ready for future Lob/PostGrid/DocuPost/LetterStream plugins.

## Done when

- [ ] Run Shipwright `vet-dependency` before installing `pdf-lib` (or equivalent pure-JS PDF library).
- [ ] Migration adds `mail_connector_id`, `external_mail_id`, and `delivery_status` columns (`ready_to_mail`, `mailed`, `in_transit`, `delivered`, `returned`) on `disputes`.
- [ ] `src/lib/mail-dispatch/` implements `MailDispatchConnector`, a registry with `manual_pdf` as default, and clean `CONNECTOR_NOT_CONFIGURED` refusal for unconfigured vendor IDs (`lob`, `postgrid`, `docupost`, `letterstream`) without mutating dispute state.
- [ ] `GET /api/workspace/disputes/[id]/packet` and `GET /api/workspace/dispute-cycles/[id]/packets` call `recordSensitiveRead()`, render US Letter (612 x 792 pt) letters positioned for a #10 double-window envelope (return address x: 0.625–3.75 in, y: 0.5–1.5 in; recipient x: 0.625–4.25 in, y: 2.0–3.25 in), and merge accepted government ID, accepted proof of address, and linked Evidence Packet files (PNG/JPEG converted to pages, PDFs appended).
- [ ] Unhappy paths handled: missing or unaccepted ID/POA returns HTTP 409 naming the missing document; uncleared Compliance Gate returns HTTP 409 for final mail dispatch (while `?draft=true` during Cancellation Window stamps `"DRAFT - DO NOT MAIL"` watermark); non-mergeable formats (`.docx`, `.gif`, `.txt`, encrypted/corrupt PDF) return HTTP 422 `UNSUPPORTED_ENCLOSURE_FORMAT` naming the exact document ID and filename (atomic refusal on round bundles).
- [ ] UI adds "Download PDF Packet" on Dispute Detail / Letter Studio and "Download Round PDF Bundle" on the Dispute Wizard review/sent step.
- [ ] Tests verify `%PDF-` output, US Letter dimensions, page counts with PNG/JPEG/PDF enclosures, 409 missing-enclosure/gate refusals, 422 unsupported-format refusal, draft watermark, `recordSensitiveRead()`, and connector registry, and the full check suite passes.

## Notes

- Governed by [ADR 0009](../../adr/0009-mail-dispatch-connectors-and-pdf-packets.md).
- Keep `.txt` copy-to-clipboard alongside PDF download, but make PDF Packet the primary export action.
