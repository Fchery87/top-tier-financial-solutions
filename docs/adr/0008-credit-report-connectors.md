# ADR 0008: Credit Report Connectors

## Status

Accepted

## Context

Credit reports reach the system only as uploaded files. The owner wants one-click import from a credit-data provider later. No provider has been chosen.

Report import was wired directly into the upload route. A provider import would have needed a second copy of the storage, row creation and source recording.

## Decision

A `CreditReportConnector` interface has two entry points, `ingestUpload` and `pull`. Connectors are looked up in a registry by id. File upload is the first connector and the only one.

Every import goes through `importCreditReport`. It checks the connector id, stores the file, and inserts a `credit_reports` row with `parse_status` set to `pending`. It does not start parsing. Parsing is started separately, as it was before.

`credit_reports` records `connector_id` (default `file_upload`) and `source_provider`. For file upload, `source_provider` is detected from the file content at upload time for HTML and TXT files, and backfilled after PDF text extraction when a supported provider (IdentityIQ or SmartCredit) is detected. An unrecognised file stores no `source_provider`. A failed detection never fails the import.

## Consequences

A provider connector is one new module and one registry line. Parsing, review and billing do not change.

Storing client credentials for any provider needs its own ADR. It must use the existing field encryption and a dedicated capability, and credentials must never be logged.

`source_provider` is blank for PDFs and unrecognised files, so it cannot be used as a complete list of where reports came from. `connector_id` is always set.

## Rollout

The columns arrive with migration 0065. Existing rows read `file_upload` and a blank `source_provider`. Run `scripts/enum-precheck.ts` and back up production before applying migration 0065.
