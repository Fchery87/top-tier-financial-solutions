CREATE TYPE "public"."engagement_lifecycle_stage" AS ENUM('lead', 'consultation_scheduled', 'qualified', 'agreement_sent', 'agreement_signed', 'cancellation_window', 'onboarding_documents_required', 'ready_for_first_work', 'active_dispute_cycle', 'awaiting_response', 'results_review', 'next_round_or_completed', 'maintenance_monitoring', 'closed');--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM service_engagements WHERE lifecycle_stage NOT IN ('lead','consultation_scheduled','qualified','agreement_sent','agreement_signed','cancellation_window','onboarding_documents_required','ready_for_first_work','active_dispute_cycle','awaiting_response','results_review','next_round_or_completed','maintenance_monitoring','closed')) THEN
    RAISE EXCEPTION 'service_engagements.lifecycle_stage has values outside engagement_lifecycle_stage; run scripts/enum-precheck.ts';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "service_engagements" ALTER COLUMN "lifecycle_stage" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "service_engagements" ALTER COLUMN "lifecycle_stage" SET DATA TYPE "public"."engagement_lifecycle_stage" USING "lifecycle_stage"::"public"."engagement_lifecycle_stage";--> statement-breakpoint
ALTER TABLE "service_engagements" ALTER COLUMN "lifecycle_stage" SET DEFAULT 'lead';
