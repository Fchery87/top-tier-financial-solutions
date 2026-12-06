# 0009: Mail-Dispatch Connectors and Merged PDF Dispute Packets

Status: accepted
Date: 2026-12-06

## Context

Dispute letters today export only as individual `.txt` files. Staff must copy text into a word processor, manually append the client's government ID, proof of address, and claim-specific evidence, format for window envelopes, and log tracking numbers by hand. The firm does not yet have an active commercial print-and-mail API account (such as Lob, PostGrid, DocuPost, or LetterStream), but needs print-ready output immediately and wants to plug in an external mail provider later without rewriting dispute submission or tracking.

## Decision

1. **Print-ready merged PDF packets come first.** Every generated dispute produces a deterministic, window-envelope formatted PDF (`Dispute Packet`) merging the rendered dispute letter with its required enclosures (accepted government ID, accepted proof of address, and linked Evidence Packet attachments for high-risk or new-fact claims), downloadable per dispute or as a single round bundle.
2. **All mailing goes through a `MailDispatchConnector` interface**, mirroring ADR 0008 (`CreditReportConnector`). Connectors register by ID (`manual_pdf` is the initial and default connector; future providers such as `lob`, `postgrid`, `docupost`, or `letterstream` implement the same contract).
3. **Delivery tracking is first-class on `disputes`.** Record `mailConnectorId`, `externalMailId`, and `deliveryStatus` alongside `submissionMethod`, `trackingNumber`, `sentAt`, and `responseDeadline` so both manual certified mail and future webhook updates populate the same timeline and CROA `First Dispute Package Submitted` audit record.

## Options considered

1. **PDF packets first behind a connector seam (chosen):** Unblocks daily mailing immediately with zero vendor dependency, guarantees enclosures are never forgotten, and keeps future API integration isolated to one adapter module plus a webhook route. Cost: staff print and mail manually until a vendor is connected.
2. **Build directly against Lob or PostGrid now:** Faster to zero-touch mail once keys exist. Cost: blocks daily use until vendor onboarding, KYC, and per-letter funding are configured, and risks lock-in before selecting a vendor.
3. **Keep plain-text export until a mail API is chosen:** Zero short-term work. Cost: leaves the core daily workflow unusable and error-prone when attaching ID and proof of address.

## Consequences

- Adding a print-and-mail vendor later requires one connector module, one registry entry, encrypted API key storage, and a signed webhook handler; dispute generation, CROA gating, and submission tracking do not change.
- Selecting a PDF library for server-side letter rendering and PDF/image merging requires running Shipwright `vet-dependency` before installation.
- Enclosures merged into PDF packets must only pull `accepted` client documents and validated safe images/PDFs so unreviewed or unsafe files never enter a mailed packet.
