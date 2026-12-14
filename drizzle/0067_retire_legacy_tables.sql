-- Retire the legacy CMS-era case, billing, SLA and template tables (ADR 0010, ticket 06).
--
-- Hand-edited after `drizzle-kit generate`:
--   1. The generated file dropped every retired table with CASCADE first and then dropped the FK
--      constraints on disputes, invoices and letter_approvals. CASCADE had already removed those
--      constraints, so the later DROP CONSTRAINT failed. The column/constraint drops now run first and the
--      tables drop child-before-parent WITHOUT CASCADE, so an unexpected dependent object (a view, a new
--      FK) stops the migration instead of being silently dropped.
--   2. The generated "DISABLE ROW LEVEL SECURITY" statements were removed: RLS was never enabled on these
--      tables and the tables are dropped right after.
--   3. A guarded data remap runs BEFORE client_documents is dropped (see below).
--   4. IF EXISTS everywhere, so a partially applied run can be repeated.
--
-- Remap of retired client_documents ids (deterministic): migration 0059 copied every legacy
-- client_documents row into client_identity_documents and recorded the source id in
-- client_identity_documents.legacy_client_document_id (UNIQUE). Every place that may still hold a legacy
-- id is rewritten to the id of that copy:
--   - disputes.response_document_id          (text, no FK since 0060)
--   - disputes.evidence_document_ids         (JSON text array)
--   - evidence_packets.document_ids          (JSON text array, NOT NULL)
-- A legacy id is mapped only when the copy belongs to the SAME client as the dispute/packet, so a
-- remap can never attach another client's document. A legacy id that cannot be mapped (0059 left the row
-- behind because no client matched its user, or the copy belongs to a different client of the same user)
-- is cleared: response_document_id is set to NULL, and the id is removed from the JSON arrays. Rows are
-- never deleted. A JSON array that does not parse but contains a legacy id is cleared the same way
-- (NULL for disputes.evidence_document_ids, '[]' for evidence_packets.document_ids).
-- Ids that are not legacy ids (uploads since 0059) are left untouched, in order; a duplicate created by
-- mapping a legacy id onto a copy that is already listed is dropped.
-- On an empty database (CI replay) every UPDATE is a no-op. The whole remap is skipped when
-- client_documents no longer exists.
CREATE OR REPLACE FUNCTION pg_temp.remap_legacy_document_ids(ids jsonb, owner_client_id text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  elem jsonb;
  mapped text;
  is_legacy boolean;
  result jsonb := '[]'::jsonb;
BEGIN
  FOR elem IN SELECT value FROM jsonb_array_elements(ids) WITH ORDINALITY AS t(value, ord) ORDER BY ord LOOP
    is_legacy := jsonb_typeof(elem) = 'string'
      AND EXISTS (SELECT 1 FROM legacy_document_map m WHERE m.legacy_id = elem #>> '{}');
    IF is_legacy THEN
      SELECT CASE WHEN m.client_id = owner_client_id THEN m.new_id END INTO mapped
      FROM legacy_document_map m WHERE m.legacy_id = elem #>> '{}';
      IF mapped IS NOT NULL AND NOT result @> jsonb_build_array(mapped) THEN
        result := result || jsonb_build_array(mapped);
      END IF;
    ELSIF NOT result @> jsonb_build_array(elem) THEN
      result := result || jsonb_build_array(elem);
    END IF;
  END LOOP;
  RETURN result;
END;
$$;--> statement-breakpoint
DO $$
DECLARE
  r record;
  parsed jsonb;
BEGIN
  IF to_regclass('public.client_documents') IS NULL THEN
    RETURN;
  END IF;

  -- legacy id -> its 0059 copy (NULL when 0059 left the row behind). An id that is also a
  -- client_identity_documents id is not treated as legacy.
  CREATE TEMP TABLE legacy_document_map ON COMMIT DROP AS
    SELECT cd."id" AS legacy_id, cid."id" AS new_id, cid."client_id" AS client_id
    FROM "client_documents" cd
    LEFT JOIN "client_identity_documents" cid ON cid."legacy_client_document_id" = cd."id"
    WHERE NOT EXISTS (SELECT 1 FROM "client_identity_documents" x WHERE x."id" = cd."id");

  UPDATE "disputes" d
  SET "response_document_id" = CASE WHEN m.client_id = d."client_id" THEN m.new_id ELSE NULL END
  FROM legacy_document_map m
  WHERE d."response_document_id" = m.legacy_id;

  FOR r IN
    SELECT d."id", d."client_id", d."evidence_document_ids" AS ids
    FROM "disputes" d
    WHERE d."evidence_document_ids" IS NOT NULL
      AND EXISTS (SELECT 1 FROM legacy_document_map m WHERE strpos(d."evidence_document_ids", m.legacy_id) > 0)
  LOOP
    BEGIN
      parsed := r.ids::jsonb;
    EXCEPTION WHEN others THEN
      parsed := NULL;
    END;
    UPDATE "disputes"
    SET "evidence_document_ids" = CASE
      WHEN parsed IS NULL OR jsonb_typeof(parsed) <> 'array' THEN NULL
      ELSE pg_temp.remap_legacy_document_ids(parsed, r."client_id")::text
    END
    WHERE "id" = r."id";
  END LOOP;

  FOR r IN
    SELECT p."id", p."client_id", p."document_ids" AS ids
    FROM "evidence_packets" p
    WHERE EXISTS (SELECT 1 FROM legacy_document_map m WHERE strpos(p."document_ids", m.legacy_id) > 0)
  LOOP
    BEGIN
      parsed := r.ids::jsonb;
    EXCEPTION WHEN others THEN
      parsed := NULL;
    END;
    UPDATE "evidence_packets"
    SET "document_ids" = CASE
      WHEN parsed IS NULL OR jsonb_typeof(parsed) <> 'array' THEN '[]'
      ELSE pg_temp.remap_legacy_document_ids(parsed, r."client_id")::text
    END
    WHERE "id" = r."id";
  END LOOP;

  DROP TABLE legacy_document_map;
END;
$$;--> statement-breakpoint
DROP FUNCTION IF EXISTS pg_temp.remap_legacy_document_ids(jsonb, text);--> statement-breakpoint
ALTER TABLE "disputes" DROP CONSTRAINT IF EXISTS "disputes_batch_id_dispute_batches_id_fk";--> statement-breakpoint
ALTER TABLE "invoices" DROP CONSTRAINT IF EXISTS "invoices_billing_profile_id_client_billing_profiles_id_fk";--> statement-breakpoint
ALTER TABLE "letter_approvals" DROP CONSTRAINT IF EXISTS "letter_approvals_batch_id_dispute_batches_id_fk";--> statement-breakpoint
DROP INDEX IF EXISTS "disputes_batchId_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "letter_approvals_batchId_idx";--> statement-breakpoint
ALTER TABLE "disputes" DROP COLUMN IF EXISTS "batch_id";--> statement-breakpoint
ALTER TABLE "invoices" DROP COLUMN IF EXISTS "billing_profile_id";--> statement-breakpoint
ALTER TABLE "letter_approvals" DROP COLUMN IF EXISTS "batch_id";--> statement-breakpoint
DROP TABLE IF EXISTS "sla_instances";--> statement-breakpoint
DROP TABLE IF EXISTS "sla_definitions";--> statement-breakpoint
DROP TABLE IF EXISTS "case_updates";--> statement-breakpoint
DROP TABLE IF EXISTS "client_documents";--> statement-breakpoint
DROP TABLE IF EXISTS "client_cases";--> statement-breakpoint
DROP TABLE IF EXISTS "client_billing_profiles";--> statement-breakpoint
DROP TABLE IF EXISTS "fee_configurations";--> statement-breakpoint
DROP TABLE IF EXISTS "dispute_batches";--> statement-breakpoint
DROP TABLE IF EXISTS "dispute_letter_templates";--> statement-breakpoint
DROP TABLE IF EXISTS "bookings";--> statement-breakpoint
DROP TYPE IF EXISTS "public"."billing_status";--> statement-breakpoint
DROP TYPE IF EXISTS "public"."fee_model";
