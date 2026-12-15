import { describe, expect, it } from 'vitest';
import { compareDisplayName, matchesClientSearch, phoneDigits } from '@/lib/client-workspace/client-search';

const ada = { firstName: 'Ada', lastName: 'Lovelace', email: 'Ada.L@Example.com', phone: '(555) 123-4567' };

describe('client search (decrypted values, server side)', () => {
  it('matches case-insensitive substrings of first name, last name, full name and email', () => {
    expect(matchesClientSearch(ada, 'ad')).toBe(true);
    expect(matchesClientSearch(ada, 'LOVE')).toBe(true);
    expect(matchesClientSearch(ada, 'a lov')).toBe(true);
    expect(matchesClientSearch(ada, 'example.COM')).toBe(true);
    expect(matchesClientSearch(ada, 'turing')).toBe(false);
  });

  it('matches normalized phone digits whatever the punctuation on either side', () => {
    expect(phoneDigits('(555) 123-4567')).toBe('5551234567');
    expect(matchesClientSearch(ada, '555-123')).toBe(true);
    expect(matchesClientSearch(ada, '1234567')).toBe(true);
    expect(matchesClientSearch(ada, '(555) 1234')).toBe(true);
    expect(matchesClientSearch(ada, '999')).toBe(false);
  });

  it('does not phone-match short digit runs or queries with letters', () => {
    expect(matchesClientSearch(ada, '55')).toBe(false);
    expect(matchesClientSearch({ ...ada, email: 'x@example.com' }, 'ada5')).toBe(false);
  });

  it('never matches a value that failed to decrypt, and treats a blank query as match-all', () => {
    expect(matchesClientSearch({ firstName: '[decryption-failed]', lastName: null, email: 'z@z.io', phone: null }, 'decryption')).toBe(false);
    expect(matchesClientSearch(ada, '   ')).toBe(true);
  });

  it('sorts by decrypted display name, case-insensitively, then by id', () => {
    const rows = [
      { id: '3', firstName: 'bob', lastName: 'Zed' },
      { id: '2', firstName: 'Ada', lastName: 'Young' },
      { id: '1', firstName: 'Ada', lastName: 'Young' },
      { id: '4', firstName: 'ada', lastName: 'Byron' },
    ];
    expect([...rows].sort(compareDisplayName).map((row) => row.id)).toEqual(['4', '1', '2', '3']);
  });
});
