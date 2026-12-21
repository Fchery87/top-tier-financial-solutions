CREATE TYPE "public"."delivery_status" AS ENUM('ready_to_mail', 'mailed', 'in_transit', 'delivered', 'returned');--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "mail_connector_id" text;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "external_mail_id" text;--> statement-breakpoint
ALTER TABLE "disputes" ADD COLUMN "delivery_status" "delivery_status";