CREATE TYPE "public"."client_request_kind" AS ENUM('sign_agreement', 'upload_document', 'upload_credit_report');--> statement-breakpoint
CREATE TYPE "public"."client_request_status" AS ENUM('open', 'fulfilled', 'cancelled', 'escalated');--> statement-breakpoint
CREATE TABLE "client_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"service_engagement_id" text,
	"kind" "client_request_kind" NOT NULL,
	"document_type" "identity_doc_type",
	"dispute_round" integer,
	"status" "client_request_status" DEFAULT 'open' NOT NULL,
	"requested_at" timestamp NOT NULL,
	"requested_by_id" text,
	"reminders_sent" integer DEFAULT 0 NOT NULL,
	"last_reminder_at" timestamp,
	"escalated_at" timestamp,
	"escalation_task_id" text,
	"fulfilled_at" timestamp,
	"fulfilled_by_kind" text,
	"cancellation_reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_service_engagement_id_service_engagements_id_fk" FOREIGN KEY ("service_engagement_id") REFERENCES "public"."service_engagements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_requested_by_id_user_id_fk" FOREIGN KEY ("requested_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_escalation_task_id_tasks_id_fk" FOREIGN KEY ("escalation_task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "client_requests_status_idx" ON "client_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "client_requests_clientId_idx" ON "client_requests" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "client_requests_one_open" ON "client_requests" USING btree ("client_id","kind",coalesce("document_type", 'other'::"identity_doc_type"),coalesce("dispute_round", 0)) WHERE "client_requests"."status" in ('open', 'escalated');--> statement-breakpoint
-- client_requests is new and empty, so any existing value would dangle and block the FK.
UPDATE "client_identity_documents" SET "client_request_id" = NULL WHERE "client_request_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "client_identity_documents" ADD CONSTRAINT "client_identity_documents_client_request_id_client_requests_id_fk" FOREIGN KEY ("client_request_id") REFERENCES "public"."client_requests"("id") ON DELETE set null ON UPDATE no action;