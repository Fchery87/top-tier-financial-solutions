CREATE TYPE "public"."billing_status" AS ENUM('active', 'paused', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."dispute_outcome" AS ENUM('deleted', 'verified', 'updated', 'no_response', 'frivolous');--> statement-breakpoint
CREATE TYPE "public"."negative_item_type" AS ENUM('late_payment', 'collection', 'charge_off', 'repossession', 'foreclosure', 'bankruptcy', 'judgment', 'tax_lien', 'inquiry', 'other');--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM negative_items WHERE item_type NOT IN ('late_payment','collection','charge_off','repossession','foreclosure','bankruptcy','judgment','tax_lien','inquiry','other')) THEN
    RAISE EXCEPTION 'negative_items.item_type has values outside negative_item_type; run scripts/billing-enum-precheck.ts';
  END IF;
  IF EXISTS (SELECT 1 FROM dispute_outcomes WHERE outcome NOT IN ('deleted','verified','updated','no_response','frivolous')) THEN
    RAISE EXCEPTION 'dispute_outcomes.outcome has values outside dispute_outcome; run scripts/billing-enum-precheck.ts';
  END IF;
  IF EXISTS (SELECT 1 FROM client_billing_profiles WHERE billing_status IS NOT NULL AND billing_status NOT IN ('active','paused','cancelled')) THEN
    RAISE EXCEPTION 'client_billing_profiles.billing_status has values outside billing_status; run scripts/billing-enum-precheck.ts';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "negative_items" ALTER COLUMN "item_type" SET DATA TYPE "public"."negative_item_type" USING "item_type"::"public"."negative_item_type";--> statement-breakpoint
ALTER TABLE "dispute_outcomes" ALTER COLUMN "outcome" SET DATA TYPE "public"."dispute_outcome" USING "outcome"::"public"."dispute_outcome";--> statement-breakpoint
ALTER TABLE "client_billing_profiles" ALTER COLUMN "billing_status" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "client_billing_profiles" ALTER COLUMN "billing_status" SET DATA TYPE "public"."billing_status" USING "billing_status"::"public"."billing_status";--> statement-breakpoint
ALTER TABLE "client_billing_profiles" ALTER COLUMN "billing_status" SET DEFAULT 'active';
