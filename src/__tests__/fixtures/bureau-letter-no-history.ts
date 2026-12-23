import type { PreparedBureauLetter } from '@/lib/disputes/bureau-letter-facts';

/** No recorded history: every letter is a first dispute. For route tests whose database mock answers queries in order. */
export const prepareBureauLetter = async (): Promise<PreparedBureauLetter> => ({
  facts: {}, templates: {}, warnings: [], enclosures: [], documentIds: [], evidencePacketIds: [],
});
