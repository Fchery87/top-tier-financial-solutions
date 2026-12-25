DROP INDEX "finding_reviews_item_text_idx";--> statement-breakpoint
ALTER TABLE "finding_reviews" ADD COLUMN "finding_text_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "finding_reviews_item_hash_idx" ON "finding_reviews" USING btree ("negative_item_id","finding_text_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "finding_reviews_item_text_idx" ON "finding_reviews" USING btree ("negative_item_id","finding_text") WHERE "finding_reviews"."finding_text_hash" IS NULL;