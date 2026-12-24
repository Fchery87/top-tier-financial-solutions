import { vi } from 'vitest';
import type { PreparedBureauLetter } from '@/lib/disputes/bureau-letter-facts';

/** No recorded history: every letter is a first dispute. For route tests whose database mock answers queries in order. */
export const prepareBureauLetter = vi.fn(async (): Promise<PreparedBureauLetter> => ({
  facts: {}, templates: {}, warnings: [], followUp: false, enclosures: [], documentIds: [], evidencePacketIds: [],
}));

export const loadBureauLetterFacts = async () => ({ facts: {}, evidence: {} });
