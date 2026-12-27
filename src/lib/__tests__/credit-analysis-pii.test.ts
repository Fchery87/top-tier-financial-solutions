// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { buildPiiDiscrepancies, maskAddress, maskName, type StoredConsumerProfile } from '@/lib/credit-analysis-pii';
import {
  decryptConsumerProfileData,
  decryptPersonalInfoDisputeData,
  encryptConsumerProfileData,
  encryptPersonalInfoDisputeData,
} from '@/lib/db-encryption';

function stored(overrides: Partial<Record<keyof StoredConsumerProfile, string | Date | null>>): StoredConsumerProfile {
  return encryptConsumerProfileData({
    bureau: 'transunion',
    firstName: null,
    lastName: null,
    addressStreet: null,
    addressCity: null,
    addressState: null,
    addressZip: null,
    ssnLast4: '6789',
    dateOfBirth: new Date('1990-05-17T00:00:00.000Z'),
    ...overrides,
  }) as StoredConsumerProfile;
}

describe('consumer profile encryption', () => {
  it('encrypts the PII fields and stores the date of birth as ciphertext text', () => {
    const row = stored({ firstName: 'Jane', lastName: 'Doe', addressStreet: '12 Main St' });

    for (const field of ['firstName', 'lastName', 'addressStreet', 'ssnLast4', 'dateOfBirth'] as const) {
      expect(row[field]).toMatch(/^v3:test:/);
    }
    expect(JSON.stringify(row)).not.toContain('Jane');
    expect(decryptConsumerProfileData(row)).toMatchObject({ firstName: 'Jane', ssnLast4: '6789' });
    expect(decryptConsumerProfileData(row).dateOfBirth).toBe('1990-05-17T00:00:00.000Z');
  });

  it('encrypts personal_info_disputes.value and reads legacy plaintext back unchanged', () => {
    const encrypted = encryptPersonalInfoDisputeData({ id: '1', value: 'Jane Q Doe' });
    expect(encrypted.value).toMatch(/^v3:test:/);
    expect(decryptPersonalInfoDisputeData(encrypted).value).toBe('Jane Q Doe');
    expect(decryptPersonalInfoDisputeData({ id: '2', value: 'Legacy Plain' }).value).toBe('Legacy Plain');
  });
});

describe('buildPiiDiscrepancies', () => {
  it('compares decrypted names, so identical names under random IVs are not false positives', () => {
    const rows = buildPiiDiscrepancies('c1', 'r1', [
      stored({ bureau: 'transunion', firstName: 'Jane', lastName: 'Doe' }),
      stored({ bureau: 'experian', firstName: 'Jane', lastName: 'Doe' }),
    ]);

    expect(rows).toEqual([]);
  });

  it('flags a name missing on a bureau and writes only masked values', () => {
    const rows = buildPiiDiscrepancies('c1', 'r1', [
      stored({ bureau: 'transunion', firstName: 'Jane', lastName: 'Doe' }),
      stored({ bureau: 'transunion', firstName: 'Janet', lastName: 'Doe' }),
      stored({ bureau: 'experian', firstName: 'Jane', lastName: 'Doe' }),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      discrepancyType: 'pii_name',
      valueTransunion: 'J*** D***',
      valueExperian: null,
    });
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('Janet');
    expect(serialized).not.toContain('v3:');
  });

  it('flags an address on only some bureaus without writing the street, SSN, or date of birth', () => {
    const rows = buildPiiDiscrepancies('c1', 'r1', [
      stored({ bureau: 'transunion', addressStreet: '12 Main St', addressCity: 'Austin', addressState: 'TX', addressZip: '78701' }),
      stored({ bureau: 'experian', addressStreet: '12 Main St', addressCity: 'Austin', addressState: 'TX', addressZip: '78701' }),
      stored({ bureau: 'equifax', addressStreet: '99 Other Rd', addressCity: 'Dallas', addressState: 'TX', addressZip: '75001' }),
    ]);

    expect(rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toMatch(/Main St|Other Rd|6789|1990|v3:/);
    expect(rows[0].valueTransunion).toBe('[street redacted], Austin, TX');
  });

  it('treats an address it cannot fully read as unknown there, and still flags a bureau that lacks it', () => {
    const address = { addressStreet: '12 Main St', addressCity: 'Austin', addressState: 'TX', addressZip: '78701' };
    const unreadableZip = { ...stored({ bureau: 'experian', ...address }), addressZip: `v3:test:${'00'.repeat(12)}:${'00'.repeat(16)}:abcd` };
    const [tu, eq] = [stored({ bureau: 'transunion', ...address }), stored({ bureau: 'equifax' })];

    expect(buildPiiDiscrepancies('c1', 'r1', [tu, unreadableZip])).toEqual([]);
    expect(buildPiiDiscrepancies('c1', 'r1', [tu, unreadableZip, eq])).toEqual([
      expect.objectContaining({ field: 'address', valueTransunion: '[street redacted], Austin, TX', valueEquifax: null }),
    ]);
  });

  it('accepts legacy plaintext rows and skips fields that fail to decrypt', () => {
    const rows = buildPiiDiscrepancies('c1', 'r1', [
      { ...stored({}), bureau: 'transunion', firstName: 'Jane', lastName: 'Doe' },
      { ...stored({}), bureau: 'experian', firstName: `v3:test:${'00'.repeat(12)}:${'00'.repeat(16)}:abcd`, lastName: 'Doe' },
    ]);

    // The undecryptable name is never compared or echoed; the legacy plaintext name is masked.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ valueTransunion: 'J*** D***', valueExperian: null });
    expect(JSON.stringify(rows)).not.toContain('v3:');
  });
});

describe('masking helpers', () => {
  it('masks names and addresses', () => {
    expect(maskName('jane marie doe')).toBe('J*** M*** D***');
    expect(maskAddress({ city: 'Austin', state: null })).toBe('[street redacted], Austin');
  });
});
