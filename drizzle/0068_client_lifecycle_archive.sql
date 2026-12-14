-- Ticket 07: client lifecycle, soft archiving and CROA-safe foreign keys.
-- Each statement stands alone. ADD VALUE is first and nothing in this file uses 'converted', so it is safe even when
-- the migrator runs every statement in one transaction (a new enum value cannot be used in the transaction that adds it).
ALTER TYPE "public"."consultationstatus" ADD VALUE 'converted';--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "archived_at" timestamp;--> statement-breakpoint
CREATE INDEX "clients_archivedAt_idx" ON "clients" USING btree ("archived_at");--> statement-breakpoint
-- CROA and billing records never cascade-delete with their client: each FK is swapped to RESTRICT in one statement, so
-- there is no moment without the constraint.
ALTER TABLE "client_agreements" DROP CONSTRAINT "client_agreements_client_id_clients_id_fk", ADD CONSTRAINT "client_agreements_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disclosure_acknowledgments" DROP CONSTRAINT "disclosure_acknowledgments_agreement_id_client_agreements_id_fk", ADD CONSTRAINT "disclosure_acknowledgments_agreement_id_client_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."client_agreements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_client_id_clients_id_fk", ADD CONSTRAINT "invoices_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "services_rendered_events" DROP CONSTRAINT "services_rendered_events_client_id_clients_id_fk", ADD CONSTRAINT "services_rendered_events_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_fee_terms" DROP CONSTRAINT "client_fee_terms_client_id_clients_id_fk", ADD CONSTRAINT "client_fee_terms_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- clients.stage is retired: service_engagements.lifecycle_stage is canonical. The column was a six-group mirror written
-- by setEngagementStage, so clients with an engagement lose nothing. It is not copied into new engagements for clients
-- without one: that would guess a service type and could place a client past the Compliance Gate with no attested checks.
DROP INDEX "clients_stage_idx";--> statement-breakpoint
ALTER TABLE "clients" DROP COLUMN "stage";--> statement-breakpoint
DROP TYPE "public"."client_stage";
