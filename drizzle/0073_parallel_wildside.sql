CREATE TYPE "public"."dispute_item_kind" AS ENUM('tradeline', 'personal_info', 'inquiry', 'secondary_bureau');--> statement-breakpoint
CREATE TYPE "public"."secondary_bureau_freeze_status" AS ENUM('not_requested', 'requested', 'active', 'lifted', 'declined');--> statement-breakpoint
CREATE TABLE "client_secondary_bureau_freezes" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"bureau" text NOT NULL,
	"freeze_status" "secondary_bureau_freeze_status" DEFAULT 'not_requested' NOT NULL,
	"opt_out_requested" boolean DEFAULT false NOT NULL,
	"requested_at" timestamp,
	"confirmed_at" timestamp,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "item_kind" "dispute_item_kind" DEFAULT 'tradeline' NOT NULL;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "item_id" text;--> statement-breakpoint
ALTER TABLE "client_secondary_bureau_freezes" ADD CONSTRAINT "client_secondary_bureau_freezes_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "client_secondary_bureau_freezes_client_idx" ON "client_secondary_bureau_freezes" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "client_secondary_bureau_freezes_client_bureau" ON "client_secondary_bureau_freezes" USING btree ("client_id","bureau");--> statement-breakpoint
CREATE INDEX "disputes_item_idx" ON "disputes" USING btree ("item_kind","item_id");