// @vitest-environment node

import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyCiphertextValue, decrypt, encrypt, isCiphertextValue } from '@/lib/encryption';

const ACTIVE_KEY = 'a'.repeat(64);
const LEGACY_KEY = 'b'.repeat(64);
const originalEnvironment = {
  activeKeyId: process.env.ENCRYPTION_ACTIVE_KEY_ID,
  keyring: process.env.ENCRYPTION_KEYRING,
  legacyKey: process.env.ENCRYPTION_KEY,
};

describe('versioned encryption', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_ACTIVE_KEY_ID = 'current_2026';
    process.env.ENCRYPTION_KEYRING = JSON.stringify({ current_2026: ACTIVE_KEY });
    process.env.ENCRYPTION_KEY = LEGACY_KEY;
  });

  afterEach(() => {
    restoreEnvironmentVariable('ENCRYPTION_ACTIVE_KEY_ID', originalEnvironment.activeKeyId);
    restoreEnvironmentVariable('ENCRYPTION_KEYRING', originalEnvironment.keyring);
    restoreEnvironmentVariable('ENCRYPTION_KEY', originalEnvironment.legacyKey);
  });

  it('encrypts new values with the active keyed AES-GCM format', () => {
    const ciphertext = encrypt('sensitive client value');

    expect(ciphertext).toMatch(/^v3:current_2026:[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/);
    expect(decrypt(ciphertext)).toBe('sensitive client value');
  });

  it('decrypts a legacy CBC value while its legacy key remains configured', () => {
    const ciphertext = encryptLegacyCbc('legacy client value', LEGACY_KEY);

    expect(decrypt(ciphertext)).toBe('legacy client value');
  });

  it('decrypts the historical unkeyed v2 AES-GCM format while its legacy key remains configured', () => {
    const ciphertext = encryptLegacyGcm('legacy authenticated value', LEGACY_KEY);

    expect(decrypt(ciphertext)).toBe('legacy authenticated value');
  });

  // Literal ciphertexts produced by each writer this repo has shipped or staged:
  // CBC by a13d88a, unkeyed v2 GCM by b090e81, keyed v3 GCM by the current writer.
  // They must keep decrypting through the one decrypt path.
  it.each([
    ['legacy CBC (IV:CIPHER)', '92f1d32b685a355c121ea893286d4009:a0615ca2461ef5b129b283ffc1234c6cbd76d9d3798d4310dccddeaf01aa31b8', 'legacy cbc value 1990-01-01'],
    ['unkeyed v2 GCM', 'v2:3cfb5ae0466eea4f3f8b6c15:b909df2590dd47b16745124774196f33:80c823821c3cda0369f8bc0d94ec96a23a3d6fe5f401d078f92a9a8a6a66', 'dirty tree v2 value 1985-07-04'],
    ['keyed v3 GCM', 'v3:current_2026:25d1b714cb9dedcbc9c91409:536faa8986129c902f588cb6c90f3b18:ab918d1d762fae70880b72932a4175288ba42c8d2f9effdbcc', 'keyed v3 value 2001-12-31'],
  ])('decrypts a literal %s ciphertext', (_label, ciphertext, plaintext) => {
    expect(isCiphertextValue(ciphertext)).toBe(true);
    expect(decrypt(ciphertext)).toBe(plaintext);
  });

  it('re-encrypts every historical format into v3 under the active key', () => {
    const historical = [
      '92f1d32b685a355c121ea893286d4009:a0615ca2461ef5b129b283ffc1234c6cbd76d9d3798d4310dccddeaf01aa31b8',
      'v2:3cfb5ae0466eea4f3f8b6c15:b909df2590dd47b16745124774196f33:80c823821c3cda0369f8bc0d94ec96a23a3d6fe5f401d078f92a9a8a6a66',
    ];
    for (const ciphertext of historical) {
      const plaintext = decrypt(ciphertext);
      const rotated = encrypt(plaintext);
      expect(rotated).toMatch(/^v3:current_2026:/);
      expect(decrypt(rotated)).toBe(plaintext);
    }
  });

  it('rejects a tampered authenticated ciphertext', () => {
    const ciphertext = encrypt('sensitive client value');
    const finalCharacter = ciphertext?.endsWith('0') ? '1' : '0';
    const tampered = `${ciphertext?.slice(0, -1)}${finalCharacter}`;

    expect(() => decrypt(tampered)).toThrow();
  });

  it('rejects a v3 ciphertext with an unknown key ID', () => {
    expect(() => decrypt(`v3:retired_key:${'c'.repeat(24)}:${'d'.repeat(32)}:${'e'.repeat(32)}`)).toThrow(
      'Encryption key ID is not available',
    );
  });

  it('classifies valid ciphertext, damaged envelopes, and plain prose', () => {
    const validV3 = encrypt('sensitive client value')!;
    const validV2 = encryptLegacyGcm('legacy v2 value', LEGACY_KEY);
    const validCbc = encryptLegacyCbc('legacy cbc value', LEGACY_KEY);

    expect(classifyCiphertextValue(validV3)).toBe('ciphertext');
    expect(classifyCiphertextValue(validV2)).toBe('ciphertext');
    expect(classifyCiphertextValue(validCbc)).toBe('ciphertext');

    // Damaged envelopes: truncated by 1 char, empty payload, truncated tag/IV, extra colon, non-hex tail.
    expect(classifyCiphertextValue(validV3.slice(0, -1))).toBe('damaged');
    expect(classifyCiphertextValue(`v3:current_2026:${'a'.repeat(24)}:${'b'.repeat(32)}:`)).toBe('damaged');
    expect(classifyCiphertextValue(`v3:current_2026:${'a'.repeat(24)}:${'b'.repeat(16)}`)).toBe('damaged');
    expect(classifyCiphertextValue(`v3:current_2026:${'a'.repeat(23)}:${'b'.repeat(32)}:${'c'.repeat(16)}`)).toBe('damaged');
    expect(classifyCiphertextValue(`${validV3}:extra`)).toBe('damaged');
    expect(classifyCiphertextValue(`v3:current_2026:${'a'.repeat(24)}:not-valid-hex`)).toBe('damaged');
    expect(classifyCiphertextValue(validV2.slice(0, -1))).toBe('damaged');
    expect(classifyCiphertextValue(`v2:${'a'.repeat(24)}:${'b'.repeat(32)}:`)).toBe('damaged');
    expect(classifyCiphertextValue(validCbc.slice(0, -1))).toBe('damaged');
    expect(classifyCiphertextValue(`${'a'.repeat(32)}:not-valid-ciphertext`)).toBe('damaged');

    // A key id that is not a valid one does not turn an otherwise whole envelope into a readable letter.
    for (const keyId of ['current.2026', 'bad key', '', 'current:2026', 'a:b:c', 'ke: y', ' a:\nb']) {
      expect(classifyCiphertextValue(validV3.replace(/^v3:[^:]+:/, `v3:${keyId}:`))).toBe('damaged');
    }

    // Ordinary prose (even starting with v2:/v3:) stays plain.
    for (const envelope of [validV3, validV2, validCbc]) {
      const middle = Math.floor(envelope.length / 2);
      expect(classifyCiphertextValue(`${envelope}\n`)).toBe('damaged');
      expect(classifyCiphertextValue(` ${envelope}`)).toBe('damaged');
      expect(classifyCiphertextValue(`${envelope.slice(0, middle)}\r\n${envelope.slice(middle)}`)).toBe('damaged');
      expect(classifyCiphertextValue(`${envelope.slice(0, -1)}\n`)).toBe('damaged');
    }
    expect(classifyCiphertextValue('   ')).toBe('plain');
    expect(classifyCiphertextValue('v3:note:final\n')).toBe('plain');
    expect(classifyCiphertextValue('v3: see note')).toBe('plain');
    expect(classifyCiphertextValue('v3: Dear Experian,\r\nPlease verify this account.')).toBe('plain');
    expect(classifyCiphertextValue('v2: Follow-up letter\r\nLine 2.')).toBe('plain');
    expect(classifyCiphertextValue('v3:draft')).toBe('plain');
    expect(classifyCiphertextValue('v3:note:final')).toBe('plain');
    expect(classifyCiphertextValue('zzzz:ffff')).toBe('plain');
    expect(classifyCiphertextValue('Regular creditor name')).toBe('plain');
    expect(classifyCiphertextValue(null)).toBe('plain');
  });
});

function encryptLegacyCbc(plaintext: string, hexKey: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(hexKey, 'hex'), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${ciphertext.toString('hex')}`;
}

function encryptLegacyGcm(plaintext: string, hexKey: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(hexKey, 'hex'), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v2:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}
