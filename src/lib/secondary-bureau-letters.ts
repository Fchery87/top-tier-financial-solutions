import { formatDateOfBirth, formatLetterDate } from '@/lib/letter-rendering/letter-dates';
import type { LetterConsumerIdentity } from '@/lib/letter-rendering/types';
import type { SecondaryBureau } from '@/lib/secondary-bureaus';

export const SECONDARY_LETTER_KINDS = ['freeze', 'opt_out'] as const;
export type SecondaryLetterKind = (typeof SECONDARY_LETTER_KINDS)[number];

/** Fixed wording: a plain request with no AI call and no statute (the repo states none for these agencies). */
const WORDING: Record<SecondaryLetterKind, { subject: string; body: string }> = {
  freeze: {
    subject: 'Security freeze request',
    body: [
      'Please place a security freeze on my consumer file.',
      'Please send written confirmation to me at the address above once the freeze is in place, with any instructions or PIN I will need to lift or remove it.',
      'If you need further proof of my identity or address, please tell me what to send.',
    ].join('\n\n'),
  },
  opt_out: {
    subject: 'Opt-out request',
    body: [
      'Please opt me out of having information from my consumer file used or shared for prescreened offers and marketing.',
      'Please send written confirmation to me at the address above once this is done.',
      'If you need further proof of my identity or address, please tell me what to send.',
    ].join('\n\n'),
  },
};

export function buildSecondaryBureauLetter({ kind, bureau, identity, date }: {
  kind: SecondaryLetterKind;
  bureau: SecondaryBureau;
  identity: LetterConsumerIdentity;
  date: Date;
}): { sender: string; recipient: string; letter: string } {
  const { subject, body } = WORDING[kind];
  const identifiers = [
    identity.dateOfBirth ? `Date of birth: ${formatDateOfBirth(identity.dateOfBirth)}` : null,
    identity.ssnLast4 ? `Social Security number (last 4): ${identity.ssnLast4}` : null,
  ].filter(Boolean);
  return {
    sender: `${identity.fullName}\n${identity.streetAddress}\n${identity.city}, ${identity.state} ${identity.zip}`,
    recipient: bureau.address.trim(),
    letter: [
      formatLetterDate(date),
      `Subject: ${subject}`,
      ...(identifiers.length > 0 ? [identifiers.join('\n')] : []),
      'To whom it may concern,',
      body,
      `Sincerely,\n\n\n${identity.fullName}`,
    ].join('\n\n'),
  };
}
