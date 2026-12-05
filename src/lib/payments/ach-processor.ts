export interface AchProcessor {
  /** True only when a real processor adapter is connected (Phase 2b). */
  readonly configured: boolean;
}

/**
 * Phase 2a ships no processor. The core refuses ACH while `configured` is false, so nothing can show
 * as "in flight" that was never sent. Phase 2b replaces this with a real adapter.
 */
export const achProcessor: AchProcessor = { configured: false };
