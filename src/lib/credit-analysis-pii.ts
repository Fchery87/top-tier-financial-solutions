import { randomUUID } from 'crypto';

import { DECRYPTION_FAILED, decryptConsumerProfileData } from '@/lib/db-encryption';

/** A consumer_profiles row as stored: PII fields are field-encrypted ciphertext. */
export type StoredConsumerProfile = {
  bureau: string | null;
  firstName: string | null;
  lastName: string | null;
  addressStreet: string | null;
  addressCity: string | null;
  addressState: string | null;
  addressZip: string | null;
  ssnLast4: string | null;
  dateOfBirth: string | null;
};

export type PiiDiscrepancyRow = {
  id: string;
  clientId: string;
  creditReportId: string;
  discrepancyType: 'pii_name' | 'pii_address';
  field: 'name' | 'address';
  valueTransunion: string | null;
  valueExperian: string | null;
  valueEquifax: string | null;
  severity: 'low';
  isDisputable: boolean;
  disputeRecommendation: string;
  createdAt: Date;
};

/** "Jane Doe" -> "J*** D***": enough for staff to tell variants apart without storing the name. */
export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => `${part[0].toUpperCase()}***`)
    .join(' ');
}

/** Drops the street line (number and name); city and state stay so staff can locate the record. */
export function maskAddress(parts: { city: string | null; state: string | null }): string {
  return ['[street redacted]', parts.city, parts.state].filter(Boolean).join(', ');
}

function usable(value: string | null): string | null {
  return value && value !== DECRYPTION_FAILED ? value : null;
}

/**
 * Compares consumer profile names and addresses across bureaus and returns the
 * bureau_discrepancies rows to write.
 *
 * Comparison runs on decrypted plaintext (each encryption has a random IV, so ciphertexts of
 * equal values never match). The rows carry masked values only: no raw name, street address,
 * SSN, or date of birth is written to `bureau_discrepancies`.
 */
export function buildPiiDiscrepancies(
  clientId: string,
  creditReportId: string,
  storedProfiles: StoredConsumerProfile[],
  now: Date = new Date(),
): PiiDiscrepancyRow[] {
  const profiles = storedProfiles.map((profile) => decryptConsumerProfileData(profile));

  const byBureau: Record<string, StoredConsumerProfile[]> = {};
  for (const profile of profiles) {
    const bureau = profile.bureau || 'unknown';
    (byBureau[bureau] ??= []).push(profile);
  }

  const bureaus = Object.keys(byBureau).filter((bureau) => bureau !== 'unknown');
  if (bureaus.length < 2) return [];

  const rows: PiiDiscrepancyRow[] = [];

  const namesByBureau: Record<string, Set<string>> = {};
  for (const bureau of bureaus) {
    namesByBureau[bureau] = new Set();
    for (const profile of byBureau[bureau]) {
      const first = usable(profile.firstName);
      const last = usable(profile.lastName);
      if (first && last) namesByBureau[bureau].add(`${first} ${last}`.toLowerCase());
    }
  }

  const allNames = new Set<string>();
  for (const names of Object.values(namesByBureau)) {
    for (const name of names) allNames.add(name);
  }

  for (const name of allNames) {
    const presentOn = bureaus.filter((bureau) => namesByBureau[bureau].has(name));
    const missingFrom = bureaus.filter((bureau) => !namesByBureau[bureau].has(name));

    if (presentOn.length > 0 && missingFrom.length > 0) {
      const masked = maskName(name);
      rows.push({
        id: randomUUID(),
        clientId,
        creditReportId,
        discrepancyType: 'pii_name',
        field: 'name',
        valueTransunion: namesByBureau['transunion']?.has(name) ? masked : null,
        valueExperian: namesByBureau['experian']?.has(name) ? masked : null,
        valueEquifax: namesByBureau['equifax']?.has(name) ? masked : null,
        severity: 'low',
        isDisputable: true,
        disputeRecommendation: `Name "${masked}" appears on ${presentOn.join(', ')} but not on ${missingFrom.join(', ')}. May indicate identity issue.`,
        createdAt: now,
      });
    }
  }

  const addressesByBureau: Record<string, Map<string, { masked: string; street: string }>> = {};
  // Streets whose full address cannot be read, per bureau; null stands for a street that cannot be read itself.
  // Such a bureau's address is unknown, so it is never reported as missing.
  const unknownStreets: Record<string, Set<string | null>> = {};
  for (const bureau of bureaus) {
    addressesByBureau[bureau] = new Map();
    unknownStreets[bureau] = new Set();
    for (const profile of byBureau[bureau]) {
      if (profile.addressStreet === DECRYPTION_FAILED) unknownStreets[bureau].add(null);
      const street = usable(profile.addressStreet);
      if (!street) continue;
      if (
        profile.addressCity === DECRYPTION_FAILED
        || profile.addressState === DECRYPTION_FAILED
        || profile.addressZip === DECRYPTION_FAILED
      ) {
        unknownStreets[bureau].add(street.toLowerCase());
        continue;
      }
      const city = usable(profile.addressCity);
      const state = usable(profile.addressState);
      const zip = usable(profile.addressZip);
      const key = `${street}, ${city}, ${state} ${zip}`.toLowerCase();
      addressesByBureau[bureau].set(key, { masked: maskAddress({ city, state }), street: street.toLowerCase() });
    }
  }

  const allAddresses = new Map<string, { masked: string; street: string }>();
  for (const addresses of Object.values(addressesByBureau)) {
    for (const [key, address] of addresses) allAddresses.set(key, address);
  }

  for (const [addressKey, { masked, street }] of allAddresses) {
    const presentOn = bureaus.filter((bureau) => addressesByBureau[bureau].has(addressKey));
    const missingFrom = bureaus.filter((bureau) => !addressesByBureau[bureau].has(addressKey)
      && !unknownStreets[bureau].has(street) && !unknownStreets[bureau].has(null));

    if (presentOn.length > 0 && missingFrom.length > 0 && missingFrom.length < bureaus.length) {
      rows.push({
        id: randomUUID(),
        clientId,
        creditReportId,
        discrepancyType: 'pii_address',
        field: 'address',
        valueTransunion: addressesByBureau['transunion']?.has(addressKey) ? masked : null,
        valueExperian: addressesByBureau['experian']?.has(addressKey) ? masked : null,
        valueEquifax: addressesByBureau['equifax']?.has(addressKey) ? masked : null,
        severity: 'low',
        isDisputable: false,
        disputeRecommendation: 'Address discrepancy found across bureaus. Review for accuracy.',
        createdAt: now,
      });
    }
  }

  return rows;
}
