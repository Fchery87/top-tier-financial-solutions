export type LetterHistoryCheck = { ok: true; issue: string | null } | { ok: false };

/** Asks the server whether the dispute history a saved letter relies on has changed since it was written. */
export async function checkLetterHistory(disputeId: string): Promise<LetterHistoryCheck> {
  try {
    const response = await fetch(`/api/workspace/disputes/${disputeId}/letter`);
    const value: unknown = await response.json();
    if (!response.ok || typeof value !== 'object' || value === null) return { ok: false };
    // Only an explicit answer clears the letter.
    const issue = 'history_issue' in value ? value.history_issue : undefined;
    return issue === null || typeof issue === 'string' ? { ok: true, issue } : { ok: false };
  } catch {
    return { ok: false };
  }
}
