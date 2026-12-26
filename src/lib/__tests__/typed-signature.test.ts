import { describe, expect, it } from 'vitest';
import { isTypedSignatureValid } from '@/lib/typed-signature';

describe('isTypedSignatureValid', () => {
  it.each(['Jo Client', 'Ana', 'Jo D', 'Zo\u00EB', 'Zoe\u0308', '\u0930\u0935\u093F', '\u738B\u5C0F\u660E', "O'Neil"])('accepts %j', (value) => {
    expect(isTypedSignatureValid(value)).toBe(true);
  });

  it.each(['', '   ', 'ab', '\u200B\u200B\u200B', '\u3164\u3164\u3164', '\u2800\u2800\u2800', '\u0301\u0301\u0301', 'a\u0302\u0302\u0302', '\u00E9a', 'e\u0301a'])('refuses %j', (value) => {
    expect(isTypedSignatureValid(value)).toBe(false);
  });
});
