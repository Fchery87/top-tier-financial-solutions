export type LetterHistoryCheck = { ok: true; issue: string | null } | { ok: false };

/** Asks the server whether the dispute history a saved letter relies on has changed since it was written. */
export async function checkLetterHistory(disputeId: string): Promise<LetterHistoryCheck> {
  try {
    const response = await fetch(`/api/workspace/disputes/${disputeId}/letter`);
    const value: unknown = await response.json();
    if (!response.ok || typeof value !== 'object' || value === null) return { ok: false };
    const issue = 'history_issue' in value && typeof value.history_issue === 'string' ? value.history_issue : null;
    return { ok: true, issue };
  } catch {
    return { ok: false };
  }
}
