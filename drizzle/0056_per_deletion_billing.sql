CREATE TYPE "public"."audit_release_status" AS ENUM('draft', 'released');--> statement-breakpoint
CREATE TYPE "public"."client_fee_terms_status" AS ENUM('draft', 'locked', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."deletion_charge_status" AS ENUM('detected', 'needs_review', 'verified', 'rejected', 'invoiced', 'reversed', 'waived');--> statement-breakpoint
CREATE TYPE "public"."deletion_proof_kind" AS ENUM('report_absence', 'bureau_letter');--> statement-breakpoint
CREATE TYPE "public"."fee_charge_kind" AS ENUM('deletion', 'credit_audit');--> statement-breakpoint
CREATE TYPE "public"."fee_schedule_status" AS ENUM('draft', 'active', 'retired');--> statement-breakpoint
CREATE TYPE "public"."invoice_line_kind" AS ENUM('deletion', 'credit_audit', 'reinsertion_credit', 'legacy');--> statement-breakpoint
CREATE TYPE "public"."specific_bureau" AS ENUM('transunion', 'experian', 'equifax');--> statement-breakpoint
CREATE TABLE "client_fee_terms" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"service_engagement_id" text NOT NULL,
	"source_fee_schedule_id" text,
	"source_fee_schedule_version" integer,
	"prices" text NOT NULL,
	"status" "client_fee_terms_status" DEFAULT 'draft' NOT NULL,
	"locked_at" timestamp,
	"client_agreement_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deletion_charges" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"service_engagement_id" text NOT NULL,
	"negative_item_id" text,
	"bureau" "specific_bureau" NOT NULL,
	"tradeline_identity" text NOT NULL,
	"dispute_id" text,
	"dispute_round" integer NOT NULL,
	"item_type" "negative_item_type" NOT NULL,
	"creditor_name" text NOT NULL,
	"account_number_masked" text,
	"amount_cents" integer NOT NULL,
	"status" "deletion_charge_status" NOT NULL,
	"proof_kind" "deletion_proof_kind" NOT NULL,
	"baseline_report_id" text,
	"proof_report_id" text,
	"proof_document_url" text,
	"proof_document_name" text,
	"match_confidence" integer,
	"match_signals" text,
	"detected_at" timestamp NOT NULL,
	"verified_by_id" text,
	"verified_at" timestamp,
	"rejected_by_id" text,
	"rejection_reason" text,
	"invoice_line_item_id" text,
	"reinsertion_flagged_at" timestamp,
	"reinsertion_report_id" text,
	"reversed_by_id" text,
	"reversed_at" timestamp,
	"reversal_reason" text,
	"credit_line_item_id" text,
	"refund_payment_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_charges_amount_positive" CHECK ("deletion_charges"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "fee_schedule_items" (
	"id" text PRIMARY KEY NOT NULL,
	"fee_schedule_id" text NOT NULL,
	"charge_kind" "fee_charge_kind" NOT NULL,
	"item_type" "negative_item_type",
	"amount_cents" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "fee_schedule_items_amount_positive" CHECK ("fee_schedule_items"."amount_cents" > 0),
	CONSTRAINT "fee_schedule_items_item_type_matches_kind" CHECK (("fee_schedule_items"."charge_kind" = 'deletion') = ("fee_schedule_items"."item_type" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "fee_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"version" integer NOT NULL,
	"status" "fee_schedule_status" DEFAULT 'draft' NOT NULL,
	"activated_at" timestamp,
	"created_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoice_line_items" (
	"id" text PRIMARY KEY NOT NULL,
	"invoice_id" text NOT NULL,
	"kind" "invoice_line_kind" NOT NULL,
	"description" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"deletion_charge_id" text,
	"services_rendered_event_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_line_items_sign" CHECK (("invoice_line_items"."kind" = 'reinsertion_credit' AND "invoice_line_items"."amount_cents" < 0) OR ("invoice_line_items"."kind" <> 'reinsertion_credit' AND "invoice_line_items"."amount_cents" > 0))
);
--> statement-breakpoint
ALTER TABLE "audit_reports" ADD COLUMN "service_engagement_id" text;--> statement-breakpoint
ALTER TABLE "audit_reports" ADD COLUMN "release_status" "audit_release_status" DEFAULT 'draft' NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_reports" ADD COLUMN "released_by_id" text;--> statement-breakpoint
ALTER TABLE "audit_reports" ADD COLUMN "released_at" timestamp;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "dispute_round" integer;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "issued_at" timestamp;--> statement-breakpoint
ALTER TABLE "client_fee_terms" ADD CONSTRAINT "client_fee_terms_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_fee_terms" ADD CONSTRAINT "client_fee_terms_service_engagement_id_service_engagements_id_fk" FOREIGN KEY ("service_engagement_id") REFERENCES "public"."service_engagements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_fee_terms" ADD CONSTRAINT "client_fee_terms_source_fee_schedule_id_fee_schedules_id_fk" FOREIGN KEY ("source_fee_schedule_id") REFERENCES "public"."fee_schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_fee_terms" ADD CONSTRAINT "client_fee_terms_client_agreement_id_client_agreements_id_fk" FOREIGN KEY ("client_agreement_id") REFERENCES "public"."client_agreements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_service_engagement_id_service_engagements_id_fk" FOREIGN KEY ("service_engagement_id") REFERENCES "public"."service_engagements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_negative_item_id_negative_items_id_fk" FOREIGN KEY ("negative_item_id") REFERENCES "public"."negative_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_dispute_id_disputes_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."disputes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_baseline_report_id_credit_reports_id_fk" FOREIGN KEY ("baseline_report_id") REFERENCES "public"."credit_reports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_proof_report_id_credit_reports_id_fk" FOREIGN KEY ("proof_report_id") REFERENCES "public"."credit_reports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_verified_by_id_user_id_fk" FOREIGN KEY ("verified_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_rejected_by_id_user_id_fk" FOREIGN KEY ("rejected_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_invoice_line_item_id_invoice_line_items_id_fk" FOREIGN KEY ("invoice_line_item_id") REFERENCES "public"."invoice_line_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_reinsertion_report_id_credit_reports_id_fk" FOREIGN KEY ("reinsertion_report_id") REFERENCES "public"."credit_reports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_reversed_by_id_user_id_fk" FOREIGN KEY ("reversed_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_credit_line_item_id_invoice_line_items_id_fk" FOREIGN KEY ("credit_line_item_id") REFERENCES "public"."invoice_line_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_charges" ADD CONSTRAINT "deletion_charges_refund_payment_id_invoice_payments_id_fk" FOREIGN KEY ("refund_payment_id") REFERENCES "public"."invoice_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedule_items" ADD CONSTRAINT "fee_schedule_items_fee_schedule_id_fee_schedules_id_fk" FOREIGN KEY ("fee_schedule_id") REFERENCES "public"."fee_schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedules" ADD CONSTRAINT "fee_schedules_created_by_id_user_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_line_items" ADD CONSTRAINT "invoice_line_items_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_line_items" ADD CONSTRAINT "invoice_line_items_deletion_charge_id_deletion_charges_id_fk" FOREIGN KEY ("deletion_charge_id") REFERENCES "public"."deletion_charges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_line_items" ADD CONSTRAINT "invoice_line_items_services_rendered_event_id_services_rendered_events_id_fk" FOREIGN KEY ("services_rendered_event_id") REFERENCES "public"."services_rendered_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "client_fee_terms_clientId_idx" ON "client_fee_terms" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "client_fee_terms_one_current_per_engagement" ON "client_fee_terms" USING btree ("service_engagement_id") WHERE "client_fee_terms"."status" <> 'superseded';--> statement-breakpoint
CREATE INDEX "deletion_charges_clientId_idx" ON "deletion_charges" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "deletion_charges_engagement_status_idx" ON "deletion_charges" USING btree ("service_engagement_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "deletion_charges_one_live_per_tradeline" ON "deletion_charges" USING btree ("service_engagement_id","tradeline_identity") WHERE "deletion_charges"."status" <> 'rejected';--> statement-breakpoint
CREATE UNIQUE INDEX "fee_schedule_items_unique_price" ON "fee_schedule_items" USING btree ("fee_schedule_id","charge_kind","item_type");--> statement-breakpoint
CREATE UNIQUE INDEX "fee_schedule_items_one_audit_price" ON "fee_schedule_items" USING btree ("fee_schedule_id") WHERE "fee_schedule_items"."item_type" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "fee_schedules_one_active" ON "fee_schedules" USING btree ("status") WHERE "fee_schedules"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "fee_schedules_version_unique" ON "fee_schedules" USING btree ("version");--> statement-breakpoint
CREATE INDEX "invoice_line_items_invoiceId_idx" ON "invoice_line_items" USING btree ("invoice_id");--> statement-breakpoint
ALTER TABLE "audit_reports" ADD CONSTRAINT "audit_reports_service_engagement_id_service_engagements_id_fk" FOREIGN KEY ("service_engagement_id") REFERENCES "public"."service_engagements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_reports" ADD CONSTRAINT "audit_reports_released_by_id_user_id_fk" FOREIGN KEY ("released_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_one_live_per_round" ON "invoices" USING btree ("service_engagement_id","dispute_round") WHERE "invoices"."dispute_round" IS NOT NULL AND "invoices"."status" <> 'void';
--> statement-breakpoint
UPDATE "audit_reports" SET "release_status" = 'released', "released_at" = COALESCE("generated_at", "created_at", now());
--> statement-breakpoint
UPDATE "invoices" SET "issued_at" = "created_at" WHERE "status" <> 'draft' AND "issued_at" IS NULL;
--> statement-breakpoint
INSERT INTO "invoice_line_items" ("id", "invoice_id", "kind", "description", "amount_cents", "services_rendered_event_id", "created_at")
SELECT gen_random_uuid()::text, i."id", 'legacy', COALESCE(NULLIF(i."description", ''), 'Services rendered'), i."amount", i."services_rendered_event_id", COALESCE(i."created_at", now())
FROM "invoices" i
WHERE i."amount" > 0
  AND NOT EXISTS (SELECT 1 FROM "invoice_line_items" l WHERE l."invoice_id" = i."id");
