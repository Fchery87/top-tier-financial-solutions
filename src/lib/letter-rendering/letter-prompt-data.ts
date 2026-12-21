import { REASON_CODE_LETTER_DESCRIPTIONS, REASON_CODE_NON_BUREAU_DESCRIPTIONS } from '@/lib/dispute-reason-codes';

export const BUREAU_ADDRESSES: Record<string, string> = {
  transunion: `TransUnion Consumer Solutions
P.O. Box 2000
Chester, PA 19016-2000`,
  experian: `Experian
P.O. Box 4500
Allen, TX 75013`,
  equifax: `Equifax Information Services LLC
P.O. Box 740256
Atlanta, GA 30374-0256`,
  lexisnexis: `LexisNexis Risk Solutions Consumer Center
P.O. Box 105108
Atlanta, GA 30348-5108`,
  innovis: `Innovis Consumer Assistance
P.O. Box 530088
Atlanta, GA 30353-0088`,
  chexsystems: `Chex Systems, Inc.
Attn: Consumer Relations
P.O. Box 583399
Minneapolis, MN 55458`,
  ews: `Early Warning Services, LLC
Attn: Consumer Services
5801 N. Pima Road
Scottsdale, AZ 85250`,
};

export const REASON_CODE_DESCRIPTIONS: Record<string, string> = REASON_CODE_LETTER_DESCRIPTIONS;

/**
 * What a reason code says in a letter to a furnisher or collector: a plain statement of what is wrong with the
 * reporting. It never asks the recipient to reinvestigate, give a method of verification or act under a bureau
 * duty (ADR 0004), so a code that is only a bureau request has no entry here and adds nothing to such a letter.
 */
export const NON_BUREAU_REASON_DESCRIPTIONS: Record<string, string> = REASON_CODE_NON_BUREAU_DESCRIPTIONS;

/** The recipient-safe statement of each reason code that has one; empty when none does. */
export function getNonBureauReasonDescriptions(reasonCodes: string[]): string {
  return [...new Set(reasonCodes)]
    .map(code => NON_BUREAU_REASON_DESCRIPTIONS[code])
    .filter((text): text is string => Boolean(text))
    .join(' ');
}
