import { PRESET_DISPUTE_INSTRUCTIONS } from '@/lib/dispute-wizard-utils';

export const CREATE_DISPUTE_RECIPIENT_OPTIONS = [
  { value: 'bureau', label: 'Credit Bureau' },
  { value: 'furnisher', label: 'Furnisher / Creditor' },
  { value: 'collector', label: 'Collection Agency' },
] as const;

export type CreateDisputeRecipient = (typeof CREATE_DISPUTE_RECIPIENT_OPTIONS)[number]['value'];

/**
 * What the quick form can create. The type decides who the letter may go to: a goodwill letter or a courtesy request
 * addressed to a bureau would come out as an ordinary bureau dispute. Method of Verification is not offered: it needs
 * the prior bureau dispute, which re-dispute and the wizard have.
 */
export const CREATE_DISPUTE_TYPE_OPTIONS: readonly {
  value: string;
  label: string;
  recipients: readonly [CreateDisputeRecipient, ...CreateDisputeRecipient[]];
  /** Sent only for a creditor or collector letter. A bureau letter from this form is an ordinary dispute. */
  methodology?: string;
  /** The letter states no reason, so none is asked for. */
  noReasonCode?: boolean;
  /** A courtesy adjustment is not asked of a collection account. */
  notForCollections?: boolean;
}[] = [
  { value: 'standard', label: 'Standard Dispute', recipients: ['bureau'] },
  { value: 'direct_creditor', label: 'Direct to Creditor (courtesy)', recipients: ['furnisher', 'collector'], methodology: 'direct_dispute' },
  { value: 'goodwill', label: 'Goodwill Letter', recipients: ['furnisher'], methodology: 'goodwill', noReasonCode: true, notForCollections: true },
];

const typeOption = (disputeType: string) =>
  CREATE_DISPUTE_TYPE_OPTIONS.find(option => option.value === disputeType) ?? CREATE_DISPUTE_TYPE_OPTIONS[0];

/** The types the form offers for one item. */
export const disputeTypesForItem = (itemType: string) =>
  CREATE_DISPUTE_TYPE_OPTIONS.filter(option => !(option.notForCollections && itemType === 'collection'));

export const disputeTypeNeedsReasonCode = (disputeType: string) => !typeOption(disputeType).noReasonCode;

/** Who a letter of this type may go to; the first is the default. */
export const recipientsForDisputeType = (disputeType: string) => typeOption(disputeType).recipients;

export interface CreateDisputeFormState {
  clientId: string;
  negativeItemId: string;
  bureau: string;
  disputeReason: string;
  disputeType: string;
  /** Who the letter goes to. One the type does not allow is replaced by the type's default (ADR 0004: a bureau). */
  targetRecipient?: CreateDisputeRecipient;
  /** Chosen by the staff member; never inferred from the free-text reason. */
  reasonCode: string;
}

/**
 * Reason codes a staff member can choose in the Disputes tab. Ownership claims
 * need evidence and client confirmation, which this quick form cannot attach,
 * so they stay in the Dispute Wizard.
 */
export const CREATE_DISPUTE_REASON_OPTIONS = PRESET_DISPUTE_INSTRUCTIONS
  .filter(preset => preset.category !== 'custom' && preset.category !== 'ownership_claim')
  .map(preset => ({ code: preset.code, label: preset.label }));

/** Builds the POST /api/workspace/disputes body sent by the client profile's Disputes tab. */
export function buildCreateDisputeRequestBody(form: CreateDisputeFormState) {
  const { recipients, methodology, noReasonCode } = typeOption(form.disputeType);
  return {
    clientId: form.clientId,
    negativeItemId: form.negativeItemId,
    bureau: form.bureau,
    disputeReason: form.disputeReason,
    disputeType: form.disputeType,
    targetRecipient: form.targetRecipient && recipients.includes(form.targetRecipient) ? form.targetRecipient : recipients[0],
    ...(methodology ? { methodology } : {}),
    reasonCodes: noReasonCode ? [] : [form.reasonCode],
  };
}
