CREATE TYPE "public"."document_review_status" AS ENUM('pending_review', 'accepted', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."uploader_kind" AS ENUM('client', 'staff');--> statement-breakpoint
-- Hand-edited: drizzle generated ALTER TYPE ... ADD VALUE for agreement_copy, bureau_letter and
-- correspondence. drizzle-kit migrate runs every pending migration in one transaction, and Postgres
-- refuses to use a value added by ADD VALUE before that transaction commits, so the legacy copy below
-- (which writes 'correspondence') would fail. Recreating the type makes the new values usable at once.
ALTER TYPE "public"."identity_doc_type" RENAME TO "identity_doc_type_old";--> statement-breakpoint
CREATE TYPE "public"."identity_doc_type" AS ENUM('government_id', 'ssn_card', 'proof_of_address', 'credit_report', 'agreement_copy', 'bureau_letter', 'correspondence', 'other');--> statement-breakpoint
ALTER TABLE "client_identity_documents" ALTER COLUMN "document_type" SET DATA TYPE "public"."identity_doc_type" USING "document_type"::text::"public"."identity_doc_type";--> statement-breakpoint
DROP TYPE "public"."identity_doc_type_old";--> statement-breakpoint
-- Existing rows were all staff uploads that the Compliance Gate already counts: the defaults keep them
-- 'staff' and 'accepted' (reviewed_at stays null because nobody reviewed them under this workflow).
ALTER TABLE "client_identity_documents" ADD COLUMN "uploaded_by_kind" "uploader_kind" DEFAULT 'staff' NOT NULL;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN "review_status" "document_review_status" DEFAULT 'accepted' NOT NULL;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN "reviewed_by_id" text;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN "reviewed_at" timestamp;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN "rejection_reason" text;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN "client_request_id" text;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD COLUMN "legacy_client_document_id" text;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD CONSTRAINT "client_identity_documents_reviewed_by_id_user_id_fk" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD CONSTRAINT "client_identity_documents_legacy_client_document_id_unique" UNIQUE("legacy_client_document_id");--> statement-breakpoint
-- Copy every legacy portal document into client_identity_documents. The CASE mirrors
-- mapLegacyFileType (src/lib/client-documents/legacy-mapping.ts). Copies are 'accepted' because the
-- Compliance Gate counts them today. The client is resolved the way the gate resolved it
-- (client_documents.user_id = clients.user_id); when one user has several clients the oldest one
-- wins. Rows with no client stay behind (scripts/enum-precheck.ts counts them). client_documents is
-- left untouched, and ON CONFLICT makes the copy safe to run again.
INSERT INTO "client_identity_documents"
  ("id", "client_id", "document_type", "file_name", "file_url", "file_size", "mime_type", "uploaded_by_id", "uploaded_by_kind", "review_status", "legacy_client_document_id", "notes", "created_at")
SELECT DISTINCT ON (d."id")
  gen_random_uuid()::text, c."id",
  CASE
    WHEN d."file_type" IN ('government_id', 'ssn_card', 'proof_of_address', 'credit_report', 'agreement_copy', 'bureau_letter', 'correspondence', 'other')
      THEN d."file_type"::text::"public"."identity_doc_type"
    WHEN d."file_type" IN ('id_document', 'identity_document') THEN 'government_id'::"public"."identity_doc_type"
    WHEN d."file_type" = 'dispute_letter' THEN 'correspondence'::"public"."identity_doc_type"
    ELSE 'other'::"public"."identity_doc_type"
  END,
  d."file_name", d."file_url", d."file_size", NULL,
  CASE WHEN d."uploaded_by" = 'admin' THEN NULL ELSE d."user_id" END,
  CASE WHEN d."uploaded_by" = 'admin' THEN 'staff'::"public"."uploader_kind" ELSE 'client'::"public"."uploader_kind" END,
  'accepted'::"public"."document_review_status", d."id", d."notes", COALESCE(d."created_at", now())
FROM "client_documents" d
JOIN "clients" c ON c."user_id" = d."user_id"
ORDER BY d."id", c."created_at" ASC NULLS LAST, c."id" ASC
ON CONFLICT ("legacy_client_document_id") DO NOTHING;
