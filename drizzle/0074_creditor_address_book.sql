CREATE TYPE "public"."creditor_address_entity_type" AS ENUM('furnisher', 'collector');--> statement-breakpoint
CREATE TABLE "creditor_addresses" (
	"id" text PRIMARY KEY NOT NULL,
	"normalized_name" text NOT NULL,
	"entity_type" "creditor_address_entity_type" NOT NULL,
	"street" text NOT NULL,
	"city" text NOT NULL,
	"state" text NOT NULL,
	"zip" text NOT NULL,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "dunning_notice_date" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "creditor_addresses_name_entity_uidx" ON "creditor_addresses" USING btree ("normalized_name","entity_type");--> statement-breakpoint
CREATE INDEX "creditor_addresses_name_idx" ON "creditor_addresses" USING btree ("normalized_name");
