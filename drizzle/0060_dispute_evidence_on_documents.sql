-- disputes.response_document_id can now point at client_identity_documents (new uploads) or at a
-- legacy client_documents row (responses recorded before 0059), so the FK to client_documents goes.
-- The column, its values and its index are kept. IF EXISTS / IF NOT EXISTS make this safe to repeat.
ALTER TABLE "disputes" DROP CONSTRAINT IF EXISTS "disputes_response_document_id_client_documents_id_fk";
--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN IF NOT EXISTS "evidence_type" text;
