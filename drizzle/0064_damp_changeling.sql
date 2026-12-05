CREATE TYPE "public"."bank_account_type" AS ENUM('checking', 'savings');--> statement-breakpoint
CREATE TYPE "public"."bank_authorization_status" AS ENUM('active', 'revoked', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."payment_attempt_method" AS ENUM('ach', 'demand_draft');--> statement-breakpoint
CREATE TYPE "public"."payment_attempt_status" AS ENUM('pending', 'submitted', 'settled', 'returned', 'failed');--> statement-breakpoint
ALTER TYPE "public"."email_trigger_type" ADD VALUE 'bank_authorization_received';--> statement-breakpoint
ALTER TYPE "public"."email_trigger_type" ADD VALUE 'payment_settled';--> statement-breakpoint
ALTER TYPE "public"."email_trigger_type" ADD VALUE 'payment_returned';--> statement-breakpoint
ALTER TYPE "public"."email_trigger_type" ADD VALUE 'bank_authorization_revoked';--> statement-breakpoint
CREATE TABLE "bank_authorizations" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"service_engagement_id" text NOT NULL,
	"routing_number" text NOT NULL,
	"account_number_encrypted" text NOT NULL,
	"last4" text NOT NULL,
	"account_type" "bank_account_type" NOT NULL,
	"authorization_version" text NOT NULL,
	"authorization_text" text NOT NULL,
	"signer_name" text NOT NULL,
	"signed_at" timestamp NOT NULL,
	"signed_ip" text,
	"signed_user_agent" text,
	"status" "bank_authorization_status" DEFAULT 'active' NOT NULL,
	"revoked_at" timestamp,
	"revoked_reason" text,
	"revoked_by_kind" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"invoice_id" text NOT NULL,
	"client_id" text NOT NULL,
	"authorization_id" text NOT NULL,
	"method" "payment_attempt_method" NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" "payment_attempt_status" DEFAULT 'pending' NOT NULL,
	"attempt_number" integer NOT NULL,
	"notice_sent_at" timestamp NOT NULL,
	"hold_until" timestamp NOT NULL,
	"initiated_by_id" text,
	"initiated_at" timestamp NOT NULL,
	"submitted_at" timestamp,
	"settled_at" timestamp,
	"returned_at" timestamp,
	"return_code" text,
	"failed_reason" text,
	"reveal_opened_at" timestamp,
	"ledger_entry_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "payment_attempts_amount_positive" CHECK ("payment_attempts"."amount_cents" > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_authorizations" ADD CONSTRAINT "bank_authorizations_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_authorizations" ADD CONSTRAINT "bank_authorizations_service_engagement_id_service_engagements_id_fk" FOREIGN KEY ("service_engagement_id") REFERENCES "public"."service_engagements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_authorization_id_bank_authorizations_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "public"."bank_authorizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_initiated_by_id_user_id_fk" FOREIGN KEY ("initiated_by_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_authorizations_clientId_idx" ON "bank_authorizations" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_authorizations_one_active_per_engagement" ON "bank_authorizations" USING btree ("service_engagement_id") WHERE "bank_authorizations"."status" = 'active';--> statement-breakpoint
CREATE INDEX "payment_attempts_invoiceId_idx" ON "payment_attempts" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "payment_attempts_clientId_idx" ON "payment_attempts" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_one_in_flight" ON "payment_attempts" USING btree ("invoice_id") WHERE "payment_attempts"."status" IN ('pending', 'submitted');