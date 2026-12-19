CREATE TABLE "public_records" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"credit_report_id" text NOT NULL,
	"bureau" text,
	"record_type" text NOT NULL,
	"status" text,
	"filed_date" timestamp,
	"amount" integer,
	"court_name" text,
	"reference_number" text,
	"plaintiff" text,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "credit_analyses" ADD COLUMN "credit_report_id" text;--> statement-breakpoint
ALTER TABLE "credit_reports" ADD COLUMN "file_hash" text;--> statement-breakpoint
ALTER TABLE "credit_reports" ADD COLUMN "parse_started_at" timestamp;--> statement-breakpoint
ALTER TABLE "public_records" ADD CONSTRAINT "public_records_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_records" ADD CONSTRAINT "public_records_credit_report_id_credit_reports_id_fk" FOREIGN KEY ("credit_report_id") REFERENCES "public"."credit_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "public_records_clientId_idx" ON "public_records" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "public_records_creditReportId_idx" ON "public_records" USING btree ("credit_report_id");--> statement-breakpoint
ALTER TABLE "credit_analyses" ADD CONSTRAINT "credit_analyses_credit_report_id_credit_reports_id_fk" FOREIGN KEY ("credit_report_id") REFERENCES "public"."credit_reports"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_analyses_credit_report_key" ON "credit_analyses" USING btree ("credit_report_id") WHERE "credit_analyses"."credit_report_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_reports_client_file_hash_live_key" ON "credit_reports" USING btree ("client_id","file_hash") WHERE "credit_reports"."file_hash" is not null and "credit_reports"."parse_status" is distinct from 'failed' and "credit_reports"."parser_review_status" is distinct from 'rejected';