import { randomUUID } from 'crypto';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '@/db/client';
import { findingReviews, negativeItems } from '@/db/schema';
import { computeFindingTextHash, computeFindingTextHashes } from '@/lib/encryption';
import { encryptFindingText } from '@/lib/db-encryption';

export interface SaveFindingReviewInput {
  clientId: string;
  negativeItemId: string;
  findingText: string;
  decision: 'approved' | 'dropped';
  actorUserId: string;
  now: Date;
}

/**
 * Records or updates a staff decision on an Interpretive Finding without creating duplicates across
 * legacy plain rows (`finding_text_hash IS NULL`), rows hashed with a retired key, and active-key rows.
 * If several rows already hold the same finding, the new decision replaces them all.
 */
export async function saveFindingReview(input: SaveFindingReviewInput): Promise<void> {
  const activeHash = computeFindingTextHash(input.findingText);
  const candidateHashes = computeFindingTextHashes(input.findingText);
  const encryptedText = encryptFindingText(input.findingText);

  await db.transaction(async (tx) => {
    // Lock the parent negative item so concurrent saves for the same (item, finding) serialize,
    // including when an existing legacy row still has a NULL hash.
    await tx
      .select({ id: negativeItems.id })
      .from(negativeItems)
      .where(and(eq(negativeItems.id, input.negativeItemId), eq(negativeItems.clientId, input.clientId)))
      .for('update')
      .limit(1);

    const [existing, ...duplicates] = await tx
      .select({ id: findingReviews.id })
      .from(findingReviews)
      .where(and(
        eq(findingReviews.negativeItemId, input.negativeItemId),
        or(
          inArray(findingReviews.findingTextHash, candidateHashes),
          and(isNull(findingReviews.findingTextHash), eq(findingReviews.findingText, input.findingText)),
        ),
      ))
      .orderBy(desc(findingReviews.decidedAt));

    if (existing) {
      // Remove duplicates first: one of them may already hold the active hash the update is about to write.
      if (duplicates.length > 0) {
        await tx.delete(findingReviews).where(inArray(findingReviews.id, duplicates.map((row) => row.id)));
      }
      await tx
        .update(findingReviews)
        .set({
          findingText: encryptedText,
          findingTextHash: activeHash,
          decision: input.decision,
          decidedById: input.actorUserId,
          decidedAt: input.now,
        })
        .where(eq(findingReviews.id, existing.id));
      return;
    }

    await tx
      .insert(findingReviews)
      .values({
        id: randomUUID(),
        clientId: input.clientId,
        negativeItemId: input.negativeItemId,
        findingText: encryptedText,
        findingTextHash: activeHash,
        decision: input.decision,
        decidedById: input.actorUserId,
        decidedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [findingReviews.negativeItemId, findingReviews.findingTextHash],
        set: {
          findingText: encryptedText,
          decision: input.decision,
          decidedById: input.actorUserId,
          decidedAt: input.now,
        },
      });
  });
}
