import { describe, expect, it } from 'vitest';
import { DISCLOSURE_TEXTS, REQUIRED_DISCLOSURES_NY } from '@/lib/service-agreement-template';

describe('service agreement disclosures', () => {
  it('has a disclosure text for every default New York disclosure', () => {
    expect(REQUIRED_DISCLOSURES_NY).toHaveLength(7);
    for (const disclosure of REQUIRED_DISCLOSURES_NY) {
      expect(DISCLOSURE_TEXTS[disclosure]).toEqual(expect.any(String));
      expect(DISCLOSURE_TEXTS[disclosure]).not.toBe('');
    }
  });

  it('keeps the default disclosure list aligned with the database enum values', async () => {
    const { disclosureTypeEnum } = await import('@/db/schema');
    expect(REQUIRED_DISCLOSURES_NY).toEqual([
      'right_to_cancel',
      'no_guarantee',
      'credit_bureau_rights',
      'written_contract',
      'fee_disclosure',
      'ny_adverse_data',
      'information_statement',
    ]);
    expect(new Set(REQUIRED_DISCLOSURES_NY).size).toBe(REQUIRED_DISCLOSURES_NY.length);
    expect(disclosureTypeEnum.enumValues).toEqual([...REQUIRED_DISCLOSURES_NY]);
  });
});
