import { REASON_CODE_LETTER_DESCRIPTIONS, REASON_CODE_NON_BUREAU_DESCRIPTIONS } from '@/lib/dispute-reason-codes';

export const REASON_CODE_DESCRIPTIONS: Record<string, string> = REASON_CODE_LETTER_DESCRIPTIONS;

/**
 * What a reason code says in a letter to a furnisher or collector: a plain statement of what is wrong with the
 * reporting. It never asks the recipient to reinvestigate, give a method of verification or act under a bureau
 * duty (ADR 0004), so a code that is only a bureau request has no entry here and adds nothing to such a letter.
 */
export const NON_BUREAU_REASON_DESCRIPTIONS: Record<string, string> = REASON_CODE_NON_BUREAU_DESCRIPTIONS;

/** The recipient-safe statement of each reason code that has one; empty when none does. */
export function getNonBureauReasonDescriptions(reasonCodes: string[], methodology?: string): string {
  // A goodwill letter asks for a courtesy; stating a reason code would also claim the reporting is inaccurate.
  if (methodology === 'goodwill') return '';
  return [...new Set(reasonCodes)]
    .map(code => Object.hasOwn(NON_BUREAU_REASON_DESCRIPTIONS, code) ? NON_BUREAU_REASON_DESCRIPTIONS[code] : '')
    .filter((text): text is string => Boolean(text))
    .join(' ');
}

/** What a provider prompt says about the reason codes. An unknown code is left out: it may be free text. */
export function getPromptReasonDescriptions(reasonCodes: string[]): string {
  return reasonCodes
    .filter(code => Object.hasOwn(REASON_CODE_DESCRIPTIONS, code))
    .map(code => REASON_CODE_DESCRIPTIONS[code])
    .join(' Additionally, ');
}
