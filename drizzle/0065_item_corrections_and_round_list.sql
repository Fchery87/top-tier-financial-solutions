DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "dispute_cycles" WHERE "status" NOT IN ('draft', 'ready', 'sent', 'closed')) THEN
    RAISE EXCEPTION 'dispute_cycles.status has values outside dispute_cycle_status; run scripts/enum-precheck.ts';
  END IF;
  IF EXISTS (SELECT 1 FROM "dispute_cycles" WHERE "status" = 'draft' AND "service_engagement_id" IS NOT NULL GROUP BY "service_engagement_id" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'An engagement has more than one draft dispute cycle; run scripts/enum-precheck.ts';
  END IF;
END $$;
--> statement-breakpoint
CREATE TYPE "public"."correction_field" AS ENUM('creditor_name', 'original_creditor', 'account_number', 'item_type', 'balance', 'date_opened', 'date_of_first_delinquency', 'on_transunion', 'on_experian', 'on_equifax');--> statement-breakpoint
CREATE TYPE "public"."correction_target_kind" AS ENUM('credit_account', 'negative_item');--> statement-breakpoint
CREATE TYPE "public"."dispute_cycle_status" AS ENUM('draft', 'ready', 'sent', 'closed');--> statement-breakpoint
CREATE TYPE "public"."negative_item_disposition" AS ENUM('disputable', 'not_disputing');--> statement-breakpoint
CREATE TYPE "public"."negative_item_source" AS ENUM('parsed', 'manual');--> statement-breakpoint
CREATE TABLE "item_corrections" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"credit_report_id" text NOT NULL,
	"target_kind" "correction_target_kind" NOT NULL,
	"target_id" text NOT NULL,
	"field" "correction_field" NOT NULL,
	"original_value" text,
	"corrected_value" text,
	"reason" text NOT NULL,
	"created_by_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"superseded_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "dispute_cycles" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "dispute_cycles" ALTER COLUMN "status" SET DATA TYPE "public"."dispute_cycle_status" USING "status"::"public"."dispute_cycle_status";--> statement-breakpoint
ALTER TABLE "dispute_cycles" ALTER COLUMN "status" SET DEFAULT 'draft';--> statement-breakpoint
ALTER TABLE "credit_reports" ADD COLUMN "connector_id" text DEFAULT 'file_upload' NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_reports" ADD COLUMN "source_provider" text;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "dispute_cycle_id" text;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "source" "negative_item_source" DEFAULT 'parsed' NOT NULL;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "created_by_id" text;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "manual_reason" text;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "disposition" "negative_item_disposition" DEFAULT 'disputable' NOT NULL;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "disposition_reason" text;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "disposition_by_id" text;--> statement-breakpoint
ALTER TABLE "negative_items" ADD COLUMN "disposition_at" timestamp;--> statement-breakpoint
ALTER TABLE "item_corrections" ADD CONSTRAINT "item_corrections_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_corrections" ADD CONSTRAINT "item_corrections_credit_report_id_credit_reports_id_fk" FOREIGN KEY ("credit_report_id") REFERENCES "public"."credit_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_corrections" ADD CONSTRAINT "item_corrections_created_by_id_user_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "item_corrections_report_idx" ON "item_corrections" USING btree ("credit_report_id");--> statement-breakpoint
CREATE INDEX "item_corrections_target_idx" ON "item_corrections" USING btree ("target_kind","target_id");--> statement-breakpoint
CREATE UNIQUE INDEX "item_corrections_one_live" ON "item_corrections" USING btree ("target_kind","target_id","field") WHERE "item_corrections"."superseded_at" is null;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_dispute_cycle_id_dispute_cycles_id_fk" FOREIGN KEY ("dispute_cycle_id") REFERENCES "public"."dispute_cycles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negative_items" ADD CONSTRAINT "negative_items_created_by_id_user_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negative_items" ADD CONSTRAINT "negative_items_disposition_by_id_user_id_fk" FOREIGN KEY ("disposition_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dispute_cycles_one_draft_per_engagement" ON "dispute_cycles" USING btree ("service_engagement_id") WHERE "dispute_cycles"."status" = 'draft';