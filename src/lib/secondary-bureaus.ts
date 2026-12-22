import { getBureauConfig } from '@/lib/dispute-config-loader';
import { SECONDARY_BUREAU_IDS, type SecondaryBureauId } from '@/lib/typed-dispute-items';

export type SecondaryBureau = {
  id: SecondaryBureauId;
  name: string;
  address: string;
  phone: string;
  online_dispute: string;
  /** Whether the opt-out letter's wording is confirmed for this agency; the status can be recorded either way. */
  optOutLetter: boolean;
};

export function getSecondaryBureau(id: string): SecondaryBureau | null {
  if (!(SECONDARY_BUREAU_IDS as readonly string[]).includes(id)) return null;
  const config = getBureauConfig(id);
  if (!config) return null;
  return { id: id as SecondaryBureauId, name: config.name, address: config.address, phone: config.phone, online_dispute: config.online_dispute, optOutLetter: config.opt_out_letter === true };
}

export function getAllSecondaryBureaus(): SecondaryBureau[] {
  return SECONDARY_BUREAU_IDS.map((id) => getSecondaryBureau(id)).filter((bureau): bureau is SecondaryBureau => bureau !== null);
}
