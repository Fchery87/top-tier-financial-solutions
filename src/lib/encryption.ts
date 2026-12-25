import crypto from 'crypto';
import { logServerEvent } from '@/lib/server-logger';

const GCM_ALGORITHM = 'aes-256-gcm';
const LEGACY_CBC_ALGORITHM = 'aes-256-cbc';
const HEX_ENCODING = 'hex';
const TEXT_ENCODING = 'utf8';
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PATTERN = /^[a-f0-9]{64}$/i;
const HEX_PATTERN = /^[a-f0-9]+$/i;
const WHITESPACE_PATTERN = /\s/;
/** The fixed-length opening of an envelope (version, key ID and IV). Prose never has this shape, even with its spaces removed. */
const ENVELOPE_OPENING_PATTERN = /^(?:v3:[^:]*:[0-9a-f]{24}:|v2:[0-9a-f]{24}:|[0-9a-f]{32}:)/i;
const BLIND_INDEX_HKDF_INFO = Buffer.from('toptier:blind-index:v1', 'utf8');
const FINDING_TEXT_HASH_PURPOSE = 'finding_reviews.finding_text';

export type CiphertextClassification = 'plain' | 'ciphertext' | 'damaged';

type EncryptionKeyring = {
  activeKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
  legacyKey: Buffer | undefined;
};

type GcmCiphertext = {
  keyId: string | undefined;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
};

/**
 * Encrypts a value using the active AES-256-GCM key.
 *
 * New format: v3:<key-id>:<iv-hex>:<tag-hex>:<ciphertext-hex>
 */
export function encrypt(plaintext: string | null | undefined): string | null {
  if (!plaintext) return null;

  try {
    const keyring = getEncryptionKeyring();
    const activeKey = keyring.keys.get(keyring.activeKeyId);

    if (!activeKey) {
      throw new Error('Active encryption key is not available');
    }

    const iv = crypto.randomBytes(GCM_IV_BYTES);
    const cipher = crypto.createCipheriv(GCM_ALGORITHM, activeKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, TEXT_ENCODING), cipher.final()]);
    const tag = cipher.getAuthTag();

    return `v3:${keyring.activeKeyId}:${iv.toString(HEX_ENCODING)}:${tag.toString(HEX_ENCODING)}:${ciphertext.toString(HEX_ENCODING)}`;
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.encryption.error', error });
    throw error;
  }
}

/**
 * Decrypts active v3, historical v2 GCM, and legacy CBC ciphertext.
 * Callers handling database fields should first use `isCiphertextValue` so
 * true legacy plaintext is never treated as an encryption failure.
 */
export function decrypt(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;

  try {
    if (ciphertext.startsWith('v3:')) {
      const parsed = parseGcmCiphertext(ciphertext, true);
      const keyring = getEncryptionKeyring();

      if (!parsed.keyId || !keyring.keys.has(parsed.keyId)) {
        throw new Error('Encryption key ID is not available');
      }

      return decryptGcm(parsed, keyring.keys.get(parsed.keyId));
    }

    if (ciphertext.startsWith('v2:')) {
      const parsed = parseGcmCiphertext(ciphertext, false);
      return decryptGcm(parsed, getEncryptionKeyring().legacyKey);
    }

    return decryptLegacyCbc(ciphertext, getEncryptionKeyring().legacyKey);
  } catch (error) {
    logServerEvent({ level: 'error', event: 'server.lib.encryption.error', error });
    throw error;
  }
}

/** Returns true only for a strict recognized ciphertext shape. */
export function isCiphertextValue(value: unknown): value is string {
  return typeof value === 'string' && isStrictCiphertextString(value);
}

function isStrictCiphertextString(value: string): boolean {
  if (value.startsWith('v3:')) {
    return isValidGcmShape(value, true);
  }

  if (value.startsWith('v2:')) {
    return isValidGcmShape(value, false);
  }

  return isValidLegacyCbcShape(value);
}

/**
 * Classifies a stored value as valid ciphertext, a damaged encryption envelope, or plain text.
 * Ordinary prose (including text starting with "v2:" or "v3:" that contains spaces, line breaks,
 * or normal words) stays 'plain'.
 */
export function classifyCiphertextValue(value: unknown): CiphertextClassification {
  if (typeof value !== 'string') return 'plain';
  if (isStrictCiphertextString(value)) return 'ciphertext';

  // An envelope that picked up whitespace (a trailing newline, a wrapped line) is damaged, never prose.
  const trimmed = value.trim();
  if (WHITESPACE_PATTERN.test(value)) {
    const compact = value.replace(/\s+/g, '');
    if (isStrictCiphertextString(compact) || ENVELOPE_OPENING_PATTERN.test(compact) || endsAsV3Envelope(compact.split(':'))) return 'damaged';
  }
  if (trimmed.length === 0 || WHITESPACE_PATTERN.test(trimmed)) return 'plain';

  const parts = trimmed.split(':');
  if (parts[0] === 'v3') {
    return isDamagedV3Envelope(parts) ? 'damaged' : 'plain';
  }
  if (parts[0] === 'v2') {
    return isDamagedV2Envelope(parts) ? 'damaged' : 'plain';
  }
  if (parts.length >= 2 && isExactHex(parts[0], 16)) {
    return 'damaged';
  }
  return 'plain';
}

export function generateEncryptionKey(): string {
  return crypto.randomBytes(32).toString(HEX_ENCODING);
}

/** Returns the configured key ID used for newly encrypted values. */
export function getActiveEncryptionKeyId(): string {
  return getEncryptionKeyring().activeKeyId;
}

/**
 * Computes a domain-separated keyed HMAC for `finding_reviews.finding_text` under the active key.
 * The exact text is hashed, so two rows share a hash only when the old unique text index would also have
 * refused them; the backfill can therefore never collide on rows that index allowed.
 * Format: `h1:<key-id>:<hmac-sha256-hex>` (key derived via HKDF-SHA256 from the active keyring entry).
 */
export function computeFindingTextHash(findingText: string): string {
  const keyring = getEncryptionKeyring();
  const activeKey = keyring.keys.get(keyring.activeKeyId);
  if (!activeKey) {
    throw new Error('Active encryption key is not available');
  }
  return computeKeyedBlindIndex(keyring.activeKeyId, activeKey, FINDING_TEXT_HASH_PURPOSE, findingText);
}

/**
 * Computes candidate blind-index hashes for `finding_reviews.finding_text` across every configured key
 * (active key first, then retired keyring keys and legacy key), so lookups and upserts match rows written
 * before a key rotation finishes.
 */
export function computeFindingTextHashes(findingText: string): string[] {
  const keyring = getEncryptionKeyring();
  const hashes: string[] = [];
  const seen = new Set<string>();
  const add = (keyId: string, key: Buffer) => {
    const hash = computeKeyedBlindIndex(keyId, key, FINDING_TEXT_HASH_PURPOSE, findingText);
    if (!seen.has(hash)) {
      seen.add(hash);
      hashes.push(hash);
    }
  };
  const activeKey = keyring.keys.get(keyring.activeKeyId);
  if (activeKey) add(keyring.activeKeyId, activeKey);
  for (const [keyId, key] of keyring.keys.entries()) {
    if (keyId !== keyring.activeKeyId) add(keyId, key);
  }
  if (keyring.legacyKey && !keyring.keys.has('legacy')) {
    add('legacy', keyring.legacyKey);
  }
  return hashes;
}

function computeKeyedBlindIndex(keyId: string, masterKey: Buffer, purpose: string, value: string): string {
  const subkey = Buffer.from(crypto.hkdfSync('sha256', masterKey, Buffer.alloc(0), BLIND_INDEX_HKDF_INFO, 32));
  const mac = crypto
    .createHmac('sha256', subkey)
    .update(purpose, TEXT_ENCODING)
    .update('\0', TEXT_ENCODING)
    .update(value, TEXT_ENCODING)
    .digest(HEX_ENCODING);
  return `h1:${keyId}:${mac}`;
}

export function encryptObject(
  object: Record<string, unknown>,
  fieldsToEncrypt: readonly string[],
): Record<string, unknown> {
  const encrypted = { ...object };

  for (const field of fieldsToEncrypt) {
    const value = object[field];
    if (value !== null && value !== undefined) {
      encrypted[field] = encrypt(String(value));
    }
  }

  return encrypted;
}

export function decryptObject(
  object: Record<string, unknown>,
  fieldsToDecrypt: readonly string[],
): Record<string, unknown> {
  const decrypted = { ...object };

  for (const field of fieldsToDecrypt) {
    const value = object[field];
    if (value !== null && value !== undefined) {
      decrypted[field] = decrypt(String(value));
    }
  }

  return decrypted;
}

function getEncryptionKeyring(): EncryptionKeyring {
  const configuredKeyring = process.env.ENCRYPTION_KEYRING;
  const legacyKey = readOptionalKey(process.env.ENCRYPTION_KEY, 'ENCRYPTION_KEY');

  if (!configuredKeyring) {
    if (legacyKey) {
      return {
        activeKeyId: 'legacy',
        keys: new Map([['legacy', legacyKey]]),
        legacyKey,
      };
    }

    if (process.env.NODE_ENV === 'test') {
      const testKey = Buffer.alloc(32);
      return {
        activeKeyId: 'test',
        keys: new Map([['test', testKey]]),
        legacyKey: testKey,
      };
    }

    throw new Error('Encryption keyring is required');
  }

  const parsedKeyring = parseKeyring(configuredKeyring);
  const activeKeyId = process.env.ENCRYPTION_ACTIVE_KEY_ID;

  if (!activeKeyId || !KEY_ID_PATTERN.test(activeKeyId)) {
    throw new Error('ENCRYPTION_ACTIVE_KEY_ID is required and must be a valid key ID');
  }

  if (!parsedKeyring.has(activeKeyId)) {
    throw new Error('ENCRYPTION_ACTIVE_KEY_ID is not present in ENCRYPTION_KEYRING');
  }

  return {
    activeKeyId,
    keys: parsedKeyring,
    legacyKey: legacyKey ?? parsedKeyring.get('legacy'),
  };
}

function parseKeyring(rawKeyring: string): ReadonlyMap<string, Buffer> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawKeyring);
  } catch {
    throw new Error('ENCRYPTION_KEYRING must be valid JSON');
  }

  if (!isRecord(parsed)) {
    throw new Error('ENCRYPTION_KEYRING must be a JSON object');
  }

  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.length > 100) {
    throw new Error('ENCRYPTION_KEYRING must contain between 1 and 100 keys');
  }

  const keys = new Map<string, Buffer>();

  for (const [keyId, keyValue] of entries) {
    if (!KEY_ID_PATTERN.test(keyId) || typeof keyValue !== 'string') {
      throw new Error('ENCRYPTION_KEYRING contains an invalid key entry');
    }

    keys.set(keyId, decodeKey(keyValue, 'ENCRYPTION_KEYRING'));
  }

  return keys;
}

function readOptionalKey(value: string | undefined, source: string): Buffer | undefined {
  return value === undefined || value === '' ? undefined : decodeKey(value, source);
}

function decodeKey(value: string, source: string): Buffer {
  if (!KEY_PATTERN.test(value)) {
    throw new Error(`${source} must be 64 hex characters (256-bit key)`);
  }

  return Buffer.from(value, HEX_ENCODING);
}

function decryptGcm(parsed: GcmCiphertext, key: Buffer | undefined): string {
  if (!key) {
    throw new Error('Legacy encryption key is not available');
  }

  const decipher = crypto.createDecipheriv(GCM_ALGORITHM, key, parsed.iv);
  decipher.setAuthTag(parsed.tag);
  return Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]).toString(TEXT_ENCODING);
}

function decryptLegacyCbc(ciphertext: string, key: Buffer | undefined): string {
  if (!key || !isValidLegacyCbcShape(ciphertext)) {
    throw new Error('Invalid legacy encryption ciphertext');
  }

  const [ivHex, encryptedHex] = ciphertext.split(':');
  const decipher = crypto.createDecipheriv(
    LEGACY_CBC_ALGORITHM,
    key,
    Buffer.from(ivHex, HEX_ENCODING),
  );
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, HEX_ENCODING)),
    decipher.final(),
  ]).toString(TEXT_ENCODING);
}

function parseGcmCiphertext(ciphertext: string, keyed: boolean): GcmCiphertext {
  if (!isValidGcmShape(ciphertext, keyed)) {
    throw new Error('Invalid authenticated encryption ciphertext');
  }

  const parts = ciphertext.split(':');
  const [keyId, ivHex, tagHex, encryptedHex] = keyed
    ? [parts[1], parts[2], parts[3], parts[4]]
    : [undefined, parts[1], parts[2], parts[3]];

  return {
    keyId,
    iv: Buffer.from(ivHex, HEX_ENCODING),
    tag: Buffer.from(tagHex, HEX_ENCODING),
    ciphertext: Buffer.from(encryptedHex, HEX_ENCODING),
  };
}

function isValidGcmShape(value: string, keyed: boolean): boolean {
  const parts = value.split(':');
  const expectedLength = keyed ? 5 : 4;

  if (parts.length !== expectedLength || parts[0] !== (keyed ? 'v3' : 'v2')) {
    return false;
  }

  const keyId = keyed ? parts[1] : undefined;
  const offset = keyed ? 2 : 1;
  const ivHex = parts[offset];
  const tagHex = parts[offset + 1];
  const encryptedHex = parts[offset + 2];

  return (keyId === undefined || KEY_ID_PATTERN.test(keyId))
    && isExactHex(ivHex, GCM_IV_BYTES)
    && isExactHex(tagHex, GCM_TAG_BYTES)
    && isNonEmptyHex(encryptedHex);
}

function isValidLegacyCbcShape(value: string): boolean {
  const [ivHex, encryptedHex, unexpectedPart] = value.split(':');
  return unexpectedPart === undefined && isExactHex(ivHex, 16) && isNonEmptyHex(encryptedHex);
}

function endsAsV3Envelope(parts: string[]): boolean {
  const [iv, tag, payload] = parts.slice(-3);
  return parts[0] === 'v3' && parts.length >= 5
    && isExactHex(iv, GCM_IV_BYTES) && isExactHex(tag, GCM_TAG_BYTES) && isHexOrEmpty(payload);
}

function isDamagedV3Envelope(parts: string[]): boolean {
  if (parts.length < 3) return false;
  const keyId = parts[1];
  // A key id that is missing, invalid or split by a stray colon: the last three fields still show a whole envelope.
  // Prose never does.
  if (endsAsV3Envelope(parts)) return true;
  if (!KEY_ID_PATTERN.test(keyId)) return false;
  if (parts.length >= 4 && isExactHex(parts[2], GCM_IV_BYTES)) {
    return true;
  }
  if (parts.length === 5 && isHex(parts[2]) && isHex(parts[3]) && isHexOrEmpty(parts[4]) && (parts[2].length >= 8 || parts[3].length >= 8)) {
    return true;
  }
  if (parts.length === 4 && isHex(parts[2]) && parts[2].length >= 8 && isHexOrEmpty(parts[3])) {
    return true;
  }
  if (parts.length === 3 && isHex(parts[2]) && parts[2].length >= 16) {
    return true;
  }
  return false;
}

function isDamagedV2Envelope(parts: string[]): boolean {
  if (parts.length < 2) return false;
  if (parts.length >= 3 && isExactHex(parts[1], GCM_IV_BYTES)) {
    return true;
  }
  if (parts.length === 4 && isHex(parts[1]) && isHex(parts[2]) && isHexOrEmpty(parts[3]) && (parts[1].length >= 8 || parts[2].length >= 8)) {
    return true;
  }
  if (parts.length === 3 && isHex(parts[1]) && parts[1].length >= 8 && isHexOrEmpty(parts[2])) {
    return true;
  }
  if (parts.length === 2 && isHex(parts[1]) && parts[1].length >= 16) {
    return true;
  }
  return false;
}

function isHex(value: string | undefined): boolean {
  return value !== undefined && value.length > 0 && HEX_PATTERN.test(value);
}

function isHexOrEmpty(value: string | undefined): boolean {
  return value !== undefined && (value.length === 0 || HEX_PATTERN.test(value));
}

function isExactHex(value: string | undefined, byteLength: number): boolean {
  return value !== undefined && value.length === byteLength * 2 && HEX_PATTERN.test(value);
}

function isNonEmptyHex(value: string | undefined): boolean {
  return value !== undefined && value.length > 0 && value.length % 2 === 0 && HEX_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
